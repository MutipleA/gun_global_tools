# Gun Global Tools

基于 GNU Global (gtags) 的 VS Code 插件，提供符号定义/引用跳转。

## 功能与快捷键
- F10：查找定义。弹窗确认，输入可为普通文本（自动忽略大小写、字面匹配）或正则。
- Ctrl+F10：查找所有引用。结果显示在 VS Code 默认的 References 视图/Peek。
  - 输入中包含正则元字符（如 `.*+?[]()|\\`）会自动按正则处理；也可用 `/regex/` 包裹。
  - 普通文本按 `--literal -i` 传给 global。

## 使用前准备
1) 安装 GNU Global；在项目根运行 `gtags` 生成标签。
2) 保证 `global --help` 正常可用。

## 配置项（settings.json）
- `gunGlobal.executablePath`：`global` 可执行路径，默认 `global`。
- `gunGlobal.rootDirectory`：运行命令的根目录，默认为包含当前文件的 workspace。
- `gunGlobal.useGitRoot`：优先使用 `git rev-parse --show-toplevel` 作为根目录，默认 true。
- `gunGlobal.additionalDefinitionArgs`：定义查询附加参数数组。
- `gunGlobal.additionalReferenceArgs`：引用查询附加参数数组。

## 开发/构建
1) `npm install`
2) `npm run compile`（Node 14+ 以支持可选链）
3) VS Code “运行扩展”调试，或 `vsce package` 打包。

## 行为细节
- 定义查询：正则使用 `-e`；非正则使用 `--literal -i`，输出 `--result=ctags-x`。
- 引用查询：`global -r`，同样支持正则/字面匹配策略。
- 多结果弹出 Quick Pick（定义），引用用 VS Code 引用视图展示。
