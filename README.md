# ModelDock · 模型坞

ModelDock 0.5.1 将你自己的 API Key、接口地址和模型参数同步到本机 AI 客户端。同步后，客户端直接向所选供应商发起请求，可以退出 ModelDock。应用不再提供订阅账号转发、本地模型网关或全局网络代理。

## 从 0.4.x 升级

1. 如果旧版仍在接管网络，先在旧版断开连接。通过托盘菜单退出旧版，再启动新版。建议提前备份「打开数据目录」指向的目录及各客户端配置，尤其是需要回退版本时。
2. 首次启动只迁移 ModelDock 内的工具选择和模型参数。已有 API 供应商保留，停用的订阅数据仍保留在本机数据库中。新版不会在启动时重写客户端配置，也不会卸载旧版系统网络组件。
3. 逐个检查原来指向本地网关的工具。Codex 和 Claude Code 需确认单一来源。换成可用的 API 模型后点击「重新同步」，再重启对应客户端。已移除的工具需要在其自身设置中处理旧连接。
4. 已有数据目录不会自动补入新模板。从「供应商管理」点击「添加供应商」，即可选择 Gemini、OpenCode API 等新模板。

### VS Code 的 GPT-6.3 显示为 33K

旧版遇到未知上下文时可能写入 32,768 的回退预算。新版对使用 OpenAI 官方预设和地址、且参数符合旧版空白值的 `gpt-6.3-astra` Responses 记录补入模型规格。当前字典的总窗口为 1,050,000，输入上限 922,000，输出上限 128,000。参见 [OpenAI 模型说明](https://developers.openai.com/api/docs/models/gpt-6.3-astra)。

在「供应商管理」里核对该模型的协议和参数。已自定义参数或使用第三方地址时，请根据实际服务限制编辑。进入 VS Code 工具页点击「重新同步」，在 VS Code 执行 **Developer: Reload Window**，再开新聊天查看模型。默认只写入 `Code/User/chatLanguageModels.json`，其他配置文件需单独合并。Copilot 模式还需启用 `chat.agentHost.byokModels.enabled`，组织策略可能限制 BYOK。参见 [VS Code 模型供应商说明](https://code.visualstudio.com/docs/agent-customization/model-providers)。

## 添加 API 和模型

1. 选择或添加供应商，核对基址和鉴权方式，填入 API Key 并保存。第三方服务请选择「自定义 API」，只向可信地址提供密钥。
2. 点击「获取模型列表」，筛选并添加所需模型。供应商不提供目录时使用「手动添加」，填写真实模型 ID 和接口协议。可以在「补全模型参数」中检查建议值。
3. 可选的「测试连接」会对卡片所示模型发送一次短请求，可能产生费用。目录里有模型不代表当前密钥拥有推理权限。测试结果仅适用于本次请求。
4. 进入工具页，选择供应商、同步模型和首选模型。**更改选择约 400 毫秒后将自动备份并同步**。仅打开页面不会触发同步。修改 API Key、地址或模型参数后，请在各相关工具页点击「重新同步」。

| 供应商模板 | 接入方式 |
| --- | --- |
| OpenAI 官方 API | 使用平台 API Key，默认 Responses。 |
| Google Gemini API | 使用 Google AI Studio 的密钥，调用 [Google 的 OpenAI 兼容接口](https://ai.google.dev/gemini-api/docs/openai) 的 Chat Completions。 |
| OpenCode API / OpenCode Go API | 按工作区套餐选择模板，使用对应的 Console 密钥和模型目录。支持 Chat Completions、Responses 和 Messages，按目录中的协议分配模型。免费模型有客户端限制，详见 [OpenCode 推理接口](https://opencode.ai/docs/console/api/inference/)。 |
| DeepSeek | 使用开放平台 API Key。VS Code 对官方 DeepSeek 模型使用 Chat Completions，Claude Code 使用对应的 Messages 兼容地址。 |
| Anthropic / Claude 兼容 API | 使用 Messages，根据服务要求选择 `x-api-key` 或 Bearer 鉴权。 |
| 火山 Agent Plan、火山 Coding Plan、千问 Token Plan | 核对套餐、地域和密钥对应的专属地址。 |
| 自定义 API | 按模型设置 Chat Completions、Responses 或 Messages。Claude Code 可另填使用同一把密钥的 Messages 兼容基址。 |

## 客户端兼容范围

下表中的 Chat 指 OpenAI Chat Completions，Messages 指 Anthropic Messages。ModelDock 按客户端支持的协议筛选模型，不会在本地转换请求。

| 工具 | 来源和协议 | 使用要点 |
| --- | --- | --- |
| OpenCode TUI、OpenCode Desktop | 多来源，Chat、Responses | 按 OpenCode 2.x 的 `providers` 格式合并。两个入口分别记住选择，共用全局文件时最近一次同步会同时影响两端。预览目标路径，完全退出并重开客户端。远程或 WSL 服务需在对应环境配置。 |
| VS Code | 多来源，Chat、Responses、Messages | 通过 Copilot Chat 的 Custom Endpoint 注册。重新加载窗口后选择模型。 |
| Codex | 单来源，仅 Responses | 合并 `config.toml`，生成模型目录。重启使用该配置的 CLI 或桌面服务。 |
| GitHub Copilot app | 多来源，Chat、Responses | 先打开独立桌面应用，再同步原生供应商和模型。已打开聊天的模型不会自动切换。 |
| Copilot CLI / TUI | 多来源，Chat、Responses、Messages | 独立合并 `providers.json`，更新 `settings.json` 的 `model`。重启后用 `/model` 选择。命令行、环境变量或项目设置可能覆盖默认值。参见 [GitHub 配置目录说明](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference)。 |
| Claude Code TUI | 单来源，Messages | 需要兼容的 Messages 端点。重启后用 `/model` 切换。默认勾选「关闭遥测和非必要联网」，同时关闭自动更新。此项不限制 MCP 或插件联网。 |
| Junie | 多模型，Chat、Responses | 终端运行 `junie --model custom:modeldock` 或用 `/model` 切换。支持 ACP 的 IDE 可在 AI Chat 选择「Junie · ModelDock」。内置 Junie 独立管理账号。 |

## 同步、撤销和数据保护

- 默认只更新 ModelDock 管理的来源，按工具需要同步默认模型等相关字段。OpenCode 保留其他供应商。VS Code 和 Copilot app 在首次升级时恢复默认同步范围。
- **「仅保留所选供应商」会扩大清理范围。** 确认开启后，每次同步都会移除未选中的 VS Code Custom Endpoint 分组或 Copilot app 自定义来源，包括手动添加的来源。选择为空时会清空该范围。内置模型不受影响。
- VS Code 不再写入新的代理地址。同步或清理时，只有旧版记录为其管理、当前值仍与写入值一致的 `http.proxy` 才会恢复旧值。自行更改的地址会保留。
- 「撤销上次同步」在恢复记录可用时回退上次更改。工具页的清理或还原操作按确认框描述移除托管配置并清空该工具选择。删除全局供应商会影响所有关联工具，请先核对范围。
- ModelDock 将数据保存在本机 `modeldock.sqlite`。密钥优先使用系统加密。系统加密不可用时，使用数据目录中的私有 `vault.key` 加密。请保护整个数据目录。
- 预览隐藏密钥。**导出文件、客户端配置和备份可能含明文 API Key**，例如 VS Code 的 `requestHeaders`。避免提交到版本库、粘贴进公开问题或通过共享盘分发。若发生泄露，请立即撤销并轮换密钥。

## 构建与验证

使用 Node.js 24.13 或更新版本和 npm。在项目根目录执行以下命令。

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run smoke:electron -- work/electron-smoke --no-build
```

`npm run dev` 启动开发模式。`npm run build` 包含生产入口校验。桌面冒烟检查使用单独构建的 QA 入口和临时数据目录。验证范围见 [VALIDATION.md](VALIDATION.md)。

| 命令 | 用途 |
| --- | --- |
| `npm run pack:win` | 在 Windows 生成目录包。运行 `release/win-unpacked/ModelDock.exe`，分发时保留整个目录。检测到旧程序运行时，会在 `release` 下创建独立目录，以终端输出为准。 |
| `npm run dist:win` | 在 Windows 生成单文件便携版。 |
| `npm run dist:linux` | 在 Linux 生成 AppImage 和 deb。Copilot app 的凭据操作还依赖 Secret Service、Python 3 和 `python3-secretstorage`。 |
| `npm run source:archive` | 生成与源码对应的归档。发布前检查内容，随应用分发对应源码和许可文件。 |

## 许可和贡献

发行版采用 [GPL-3.0-or-later](LICENSE)。原 ModelDock 代码及原创应用标记保留 [MIT 授权](LICENSE-MIT)。第三方材料保留各自的版权、许可和署名。部分适配设计参考 [CC Switch](https://github.com/farion1231/cc-switch)，来源、版本、图标和依赖许可见 [第三方声明](THIRD_PARTY_NOTICES.md)。产品名称和标记仅用于说明兼容性，ModelDock 独立于各厂商。

欢迎按 [贡献指南](CONTRIBUTING.md) 提交修复。敏感问题请遵循 [安全报告流程](SECURITY.md)。
