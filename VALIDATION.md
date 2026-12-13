# ModelDock 0.5.1 验证说明

以下检查区分模型目录、配置解析、模拟服务和真实上游调用。执行客户端验证前请确认测试进程使用临时用户目录和合成密钥。

## 常规检查

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run smoke:electron -- work/byok-electron --no-build
```

- Vitest 使用独立进程。`tests/isolated-home.ts` 在加载应用模块前替换用户目录，清除各客户端路径覆盖项，并验证 `homedir()` 指向新建的临时目录。相关测试包括空参数升级、协议选择、密钥隔离、配置备份、外部改动、回滚和撤销。
- `tests/byok-upgrade.test.ts` 建立旧版 SQLite 数据，验证仅修补符合条件的官方 GPT-6.3 Astra 记录、保留手动预算和自定义端点、隐藏已停用来源、禁用存在歧义的单来源绑定。独立测试覆盖 Gemini 与 OpenCode 的目录、认证和模型过滤。
- Electron 使用独立入口、临时数据库、模拟启动项和测试专用客户端目录。检查八个工具页、供应商模板、预览前的选择状态和 preload 接口。输出 `electron-smoke.json` 及三个窗口截图。此测试不会将配置应用到实际客户端。
- 在有桌面的 Windows 上执行 `node node_modules/electron/cli.js scripts/verify-window.cjs "<已打包的目录>"`。脚本在临时资料目录内用本机 Electron 加载生产包的 app.asar，检查首次显示、切换到 VS Code、关闭后通过托盘事件恢复、最小化后恢复、再次启动事件。每一步检查原生窗口可见、页面控件存在且截图有明暗差异。托盘和再次启动事件由脚本触发，系统托盘图标的实际点击仍需单独验证。
- 在 Windows 使用 `npm run pack:win`。构建先检查生产入口与资源，随后核对 ASAR 内容、入口哈希、SQL.js、授权文件、图标及嵌入校验值。`scripts/byok-release.mjs` 拒绝已退役的网关、网络运行时和测试入口进入生产包。分发时保留完整目录并运行 `npm run source:archive` 生成对应源码。

## 客户端检查

| 目标 | 方式 | Windows 验证范围 |
| --- | --- | --- |
| VS Code 1.150.0 / Copilot Chat 0.78.0 | `node scripts/verify-vscode-deepseek-client.mjs --extension-dir <扩展目录>` | 离线调用本机扩展中提取的方法，检查 GPT-6.3 Responses、DeepSeek Chat 和 Claude Messages 端点、请求头、工具调用、思考及上下文参数。未激活真实编辑器。 |
| Codex CLI 0.167.0-alpha.4.1 | `node scripts/check-codex-catalog.mjs <可执行文件>` | 独立 app-server 读取生成的 Astra 模型目录，`model/list` 返回五档思考强度及默认 medium。未发起推理。 |
| OpenCode TUI 2.0.32 / Desktop 内置 CLI 2.5.1 | `node scripts/verify-opencode-client.mjs <可执行文件> opencode`，桌面版使用 `opencode-desktop` | 真实客户端连接本机合成服务。相同模型 ID 分属两个来源，分别验证 Chat、Responses、认证、流式输出及变体。未操作桌面应用的选择器。 |
| Copilot CLI 1.0.124-3 | `node scripts/verify-copilot-cli.mjs <可执行文件> [发行目录]` | 真实 CLI 读取隔离目录的配置，在本机合成服务完成 Chat、Responses、Messages 三种协议和工具往返。 |
| Copilot app、Claude Code、Junie | 原生配置适配器和模拟注册表测试 | 覆盖配置合并、清理、回滚和保留无关设置。未验证真实登录会话或远端推理。 |

本轮使用公开 OpenCode 目录快照验证协议过滤。能读取目录并不保证指定账号有调用权限。未用真实付费 API 密钥发起推理，未在 Linux 运行桌面验收。

## 规格参考

- [OpenAI GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) 和 [VS Code Custom Endpoint](https://code.visualstudio.com/docs/agent-customization/model-providers) 给出窗口与输出预算的口径。
- [Gemini OpenAI 兼容接口](https://aistudio.google.com/docs/openai) 以及 [Hydrogen](https://aistudio.google.com/docs/models/gemini-4-hydrogen)、[Neon](https://aistudio.google.com/docs/models/gemini-4-neon)、[Carbon](https://aistudio.google.com/docs/models/gemini-4-carbon) 说明兼容协议、共享上下文和默认同步输出预算。
- [OpenCode 推理 API](https://opencode.ai/docs/console/api/inference/) 和 [模型目录](https://opencode.ai/docs/console/api/models/) 说明各协议的独立路径。目录只用于筛选和读取参数，不能指定密钥发送地址。
- [GitHub Copilot CLI 配置目录](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference) 说明独立 CLI 的设置和模型来源。
