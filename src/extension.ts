import * as path from 'path';
import { spawn } from 'child_process';
import * as vscode from 'vscode';

type QueryKind = 'definition' | 'reference';

interface GlobalHit {
  file: string;
  line: number;
  symbol: string;
  preview: string;
}

export function activate(context: vscode.ExtensionContext) {
  const channel = vscode.window.createOutputChannel('Gun Global');
  outputChannel = channel;
  context.subscriptions.push(
    vscode.commands.registerCommand('gunGlobalTools.findDefinition', () => handleDefinitionUnified()),
    vscode.commands.registerCommand('gunGlobalTools.findReferences', handleReferences),
    channel
  );
}

export function deactivate() {
  // No-op
}

let outputChannel: vscode.OutputChannel | undefined;
const debugPrefix = '[Gun Global]';

function logDebug(message: string) {
  const line = `${debugPrefix} ${message}`;
  outputChannel?.appendLine(line);
  // console.log 可在扩展调试时输出到 Debug Console
  console.log(line);
}

async function handleDefinitionUnified() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    logDebug('handleDefinition: no active editor');
    vscode.window.showInformationMessage('No active editor.');
    return;
  }

  logDebug('handleDefinition: invoked unified');
  const currentSymbol = getSymbolUnderCursor(editor) ?? '';
  const patternInput = await vscode.window.showInputBox({
    prompt: '输入要查找的符号（支持 /regex/，默认忽略大小写精确匹配；留空取消）',
    value: currentSymbol
  });

  if (!patternInput) {
    logDebug('handleDefinition: empty pattern, abort');
    vscode.window.showInformationMessage('没有可用的符号或模式。');
    return;
  }

  const parsed = parsePattern(patternInput);
  logDebug(`handleDefinition: parsed regex=${parsed.isRegex} pattern="${parsed.pattern}"`);

  const cwd = await resolveRoot(editor.document.uri);
  if (!cwd) {
    logDebug('handleDefinition: failed to resolve root');
    vscode.window.showErrorMessage('无法确定项目根目录。');
    return;
  }

  const hits = await runGlobal(
    'definition',
    parsed.isRegex ? parsed.pattern : patternInput,
    {
      regex: parsed.isRegex,
      ignoreCase: !parsed.isRegex,
      cwd
    }
  );
  logDebug(`handleDefinition: results=${hits.length}`);
  await presentResults(hits, `定义: ${patternInput}`);
}

async function handleReferences() {
  logDebug('handleReferences: invoked');
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    logDebug('handleReferences: no active editor');
    vscode.window.showInformationMessage('No active editor.');
    return;
  }

  const symbol = getSymbolUnderCursor(editor);
  if (!symbol) {
    logDebug('handleReferences: no symbol under cursor');
    vscode.window.showInformationMessage('光标处未找到符号。');
    return;
  }

  const cwd = await resolveRoot(editor.document.uri);
  if (!cwd) {
    logDebug('handleReferences: failed to resolve root');
    vscode.window.showErrorMessage('无法确定项目根目录。');
    return;
  }

  const hits = await runGlobal('reference', symbol, {
    regex: false,
    ignoreCase: false,
    cwd
  });
  logDebug(`handleReferences: results=${hits.length}`);
  await presentReferencesPeek(hits, symbol);
}

async function presentResults(hits: GlobalHit[], label: string) {
  if (!hits.length) {
    vscode.window.showInformationMessage(`未找到结果：${label}`);
    return;
  }

  if (hits.length === 1) {
    await openLocation(hits[0]);
    return;
  }

  const picked = await vscode.window.showQuickPick(
    hits.map((hit) => {
      const rel = vscode.workspace.asRelativePath(hit.file, false);
      const symbol = hit.symbol || path.basename(hit.file);
      const labelText = `$(symbol-function) ${symbol}`;
      const description = `${rel}:${hit.line}`;
      const detail = hit.preview.trim();
      return {
        label: labelText,
        description,
        detail,
        hit
      };
    }),
    { placeHolder: label }
  );

  if (picked?.hit) {
    await openLocation(picked.hit);
  }
}

async function runGlobal(
  kind: QueryKind,
  query: string,
  opts: { regex: boolean; ignoreCase: boolean; cwd: string }
): Promise<GlobalHit[]> {
  const config = vscode.workspace.getConfiguration('gunGlobal');
  const executable = config.get<string>('executablePath', 'global') || 'global';
  const baseArgs = [kind === 'definition' ? '-d' : '-r', '--result=ctags-x', '-a'];
  const extraArgs =
    config.get<string[]>(kind === 'definition' ? 'additionalDefinitionArgs' : 'additionalReferenceArgs') ?? [];
  const args: string[] = [...baseArgs, ...extraArgs];

  if (!opts.regex && opts.ignoreCase) {
    args.push('-i');
  }

  if (opts.regex) {
    args.push('-e', query);
  } else {
    args.push('--literal', query);
  }

  logDebug(`${args.join(' ')}`);
  const { stdout, stderr, code } = await execCommand(executable, args, opts.cwd);

  if (code !== 0 && code !== 1) {
    vscode.window.showErrorMessage(`GNU Global 执行失败: ${stderr || `exit code ${code}`}`);
    return [];
  }

  if (!stdout.trim()) {
    return [];
  }

  return parseGlobalOutput(stdout);
}

async function presentReferencesPeek(hits: GlobalHit[], symbol: string) {
  if (!hits.length) {
    vscode.window.showInformationMessage(`未找到引用：${symbol}`);
    return;
  }

  const locations = hits.map((hit) => {
    const pos = new vscode.Position(Math.max(0, hit.line - 1), 0);
    return new vscode.Location(vscode.Uri.file(hit.file), pos);
  });

  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return;
  }
  const position = editor.selection.active;
  try {
    // 尝试使用 VS Code 内置 References 面板（侧栏），与默认查找引用效果一致
    await vscode.commands.executeCommand('references-view.find', editor.document.uri, position, locations);
    return;
  } catch (err) {
    logDebug(`references-view.find failed, fallback to peek: ${String(err)}`);
  }
  // 回退到 Peek References
  await vscode.commands.executeCommand('editor.action.showReferences', editor.document.uri, position, locations);
}

function parseGlobalOutput(stdout: string): GlobalHit[] {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim().length);
  const hits: GlobalHit[] = [];
  for (const line of lines) {
    // ctags-x format: symbol <spaces> line <spaces> file <spaces> content
    const ctagsMatch = line.match(/^(.+?)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (ctagsMatch) {
      hits.push({
        symbol: ctagsMatch[1].trim(),
        line: Number(ctagsMatch[2]),
        file: ctagsMatch[3],
        preview: ctagsMatch[4]
      });
      continue;
    }

    // Fallback for path:line:content
    const colonMatch = line.match(/^(.+?):(\d+):(.*)$/);
    if (colonMatch) {
      hits.push({
        symbol: '',
        file: colonMatch[1],
        line: Number(colonMatch[2]),
        preview: colonMatch[3]
      });
    }
  }
  return hits;
}

async function openLocation(hit: GlobalHit) {
  const doc = await vscode.workspace.openTextDocument(hit.file);
  const editor = await vscode.window.showTextDocument(doc, { preview: true });
  const line = Math.max(0, hit.line - 1);
  const position = new vscode.Position(line, 0);
  const range = new vscode.Range(position, position);
  editor.selection = new vscode.Selection(position, position);
  editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

async function resolveRoot(uri: vscode.Uri | undefined): Promise<string | undefined> {
  const config = vscode.workspace.getConfiguration('gunGlobal');
  const explicit = config.get<string>('rootDirectory');
  const baseFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : vscode.workspace.workspaceFolders?.[0];
  if (explicit) {
    if (path.isAbsolute(explicit)) {
      return explicit;
    }
    if (baseFolder) {
      return path.join(baseFolder.uri.fsPath, explicit);
    }
  }

  const fallback = baseFolder?.uri.fsPath;
  if (!fallback) {
    return undefined;
  }

  if (config.get<boolean>('useGitRoot', true)) {
    const gitRoot = await tryGitRoot(fallback);
    if (gitRoot) {
      return gitRoot;
    }
  }

  return fallback;
}

function getSymbolUnderCursor(editor: vscode.TextEditor): string | undefined {
  const range =
    editor.document.getWordRangeAtPosition(editor.selection.active) ??
    editor.document.getWordRangeAtPosition(editor.selection.active, /[A-Za-z0-9_]+/);
  if (!range) {
    return undefined;
  }
  return editor.document.getText(range);
}

async function tryGitRoot(cwd: string): Promise<string | undefined> {
  const { stdout, code } = await execCommand('git', ['rev-parse', '--show-toplevel'], cwd);
  if (code === 0 && stdout.trim()) {
    return stdout.trim();
  }
  return undefined;
}

function execCommand(executable: string, args: string[], cwd: string): Promise<{ stdout: string; stderr: string; code: number }> {
  logDebug(`exec: ${executable} ${args.join(' ')} (cwd: ${cwd})`);
  return new Promise((resolve) => {
    const child = spawn(executable, args, { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => (stdout += data.toString()));
    child.stderr.on('data', (data) => (stderr += data.toString()));
    child.on('close', (code) => resolve({ stdout, stderr, code: code ?? -1 }));
  });
}

function parsePattern(input: string): { isRegex: boolean; pattern: string } {
  if (input.startsWith('/') && input.endsWith('/') && input.length > 2) {
    return { isRegex: true, pattern: input.slice(1, -1) };
  }
  const hasRegexMeta = /[.*+?^${}()|[\]\\]/.test(input);
  if (hasRegexMeta) {
    return { isRegex: true, pattern: input };
  }
  return { isRegex: false, pattern: input };
}
