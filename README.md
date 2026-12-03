<div align="center">
  <img src="assets/icon.png" alt="MCP Sync Hub" width="80" height="80" />
  <h1>MCP Sync Hub（MCP 统一中心）</h1>
  <p>
    <strong>为 CodexHost Desktop &amp; Web 打造的跨 AI 统一 MCP 管理、多账户 OAuth 授权与实时配置同步中心</strong>
  </p>
  <p>
    <a href="https://github.com/ErkundenSie/codexhost-mcp-hub/releases/latest">
      <img src="https://img.shields.io/github/v/release/ErkundenSie/codexhost-mcp-hub?style=flat-square&color=2563eb&label=release" alt="Latest Release" />
    </a>
    <img src="https://img.shields.io/badge/CodexHost-Extension%20v2-0f172a?style=flat-square" alt="CodexHost Extension v2" />
    <img src="https://img.shields.io/badge/Dependencies-Zero-15803d?style=flat-square" alt="Zero Dependencies" />
    <a href="LICENSE">
      <img src="https://img.shields.io/github/license/ErkundenSie/codexhost-mcp-hub?style=flat-square" alt="License" />
    </a>
  </p>
</div>

---

**MCP Sync Hub** 让你在一个界面里集中管理本机多个 AI 客户端的 **Model Context Protocol (MCP)** 配置：支持自动扫描 **24 个内置 AI 配置目标**、编辑原生配置并确认跨 AI 同步、OAuth 2.1 多账户授权、实时文件监听、VS Code 用户目录变量转换，以及连通探测和自动备份。

> **原生持久化**：所有变更直接写入各家 AI 自己的原生配置文件（`.toml` / `.json` / `.yml` / `.yaml`）。即使关闭或卸载 CodexHost，你的 MCP 配置依然完整生效。

> 本文描述当前源码的功能。市场安装和 GitHub 导入使用对应的 Release；尚未发布的改动可先通过本地打包安装体验。

![MCP Sync Hub 界面预览](assets/preview.png)

## ✨ 核心特性

- **🔍 自动扫描 24 个内置 AI 配置目标**
  自动识别已安装的 AI 客户端配置文件（兼容 TOML、DeepSeek Cordis YAML、Hermes YAML、VS Code JSONC、ZCode JSON、Standard JSON、Antigravity JSON、Copilot JSON、OpenCode JSON），支持编辑原始配置、自定义路径与添加自定义 JSON 目标。
- **🧭 MCP 目录入口与配置导入**
  在「添加 MCP → 粘贴 JSON」中打开官方目录或 MCP.so 社区目录，复制配置后回来导入。社区目录按插件语言打开中文或英文站点，已有输入与目标勾选保留。
- **🔐 内置 MCP OAuth 2.1 授权与多账户隔离**
  - 纯 Node 原生实现 RFC 9728 / RFC 8414 / RFC 7591 动态注册与 PKCE S256 浏览器授权；
  - 首次导入/加载时自动识别需要鉴权（HTTP 401）的远程 MCP 并持久化缓存，后续打开零重复网络请求；
  - 登录成功后弹窗选择要写入的 AI，或保留为「仅在本页使用」；支持**后台自动续期**并静默回写到已同步的 AI；
  - 支持同一 MCP URL 下的**同名多账户聚合单卡**（例如 AI A 用账号 A、AI B/C 用账号 B、AI D 走原生登录），各账户令牌与续期完全隔离。
- **🔄 实时文件监听自动同步**
  监听本机 AI 配置文件保存事件（750ms 防抖 + 自写回环抑制），支持 **双向同步 / 主源单向**、**仅更新已有该 MCP / 广播到全部已选 AI**、按指定 MCP 过滤、语法损坏与整文件清空熔断保护，以及持久化同步日志。
- **🧪 连通性探测与工具列表发现**
  - **Streamable HTTP（JSON / SSE）**：握手探测并拉取 `tools/list`，在卡片内可折叠查看全部工具名与说明；
  - **stdio**：校验绝对可执行路径和参数中引用的本地文件；`node`、`npx` 等短命令由实际客户端的 PATH 解析。此项检查不启动 MCP，也不验证远端 SSH 连接；
  - **OAuth 托管配置**：测试优先使用插件保存的当前有效令牌，避免旧认证头遮蔽新令牌；手动配置的认证头保持优先。
- **⚡ 快速配置向导 & 卡片即时应用**
  支持顶部两步式「快速配置」批量下发/移除（带同名不同配置覆盖保护），也支持单卡片内即时勾选、撤销与一键应用。
- **🛡️ 安全增量写入 + 自动备份回滚**
  - Codex / Grok TOML、DeepSeek Cordis YAML 与 Hermes YAML 均采用块级局部更新，保留原文件注释、模型、无关插件块与单服务扩展字段；VS Code JSONC 自动保留 `inputs`、`sandbox`、`gallery`、`version` 等元数据；Copilot CLI 自动保留已有的 `tools` 白名单；
  - 自动排除并保护官方内置 MCP（如 Codex `node_repl`）与指向本机 CodexHost（`127.0.0.1:4398/mcp`）的回环 MCP；
  - 每次写入前自动保存带时间戳的原文件备份（最多保留 40 份），支持随时一键恢复。
- **📁 项目级 MCP 同步**
  一键扫描并写入项目目录内的 `.mcp.json`、`.cursor/mcp.json`、`.codex/config.toml`、`opencode.json`、`.vscode/mcp.json`。
- **🏠 VS Code 用户目录路径可移植**
  同步到 VS Code（包括项目级 `.vscode/mcp.json`）时，当前用户目录下的启动程序、文件参数和工作目录自动写为 `${userHome}/...`；同步到其他 AI 时按当前机器的用户目录展开，双向修改后仍保留 VS Code 的变量写法。各台机器需预先安装对应运行时与 MCP，并准备相同相对位置的脚本和配置文件。
- **✏️ 编辑原生配置，确认后跨 AI 同步**
  在 **AI 配置 → 编辑配置** 中直接修改 JSON / JSONC / TOML / YAML，可一次编辑多个 MCP。保存时校验配置、备份并更新当前 AI，再显示本次新增、修改、移除的 MCP 与可同步的其他 AI；选择「仅保存当前 AI」或勾选目标后确认同步。同步按各 AI 的原生格式写入，保留无关设置并跳过不同的同名账户；自动同步不会绕过确认，外部文件变更会触发冲突保护。

## 🤖 支持的 AI 客户端

除以下 **24 个内置 AI 配置目标**外，还支持在 **AI 配置** 页添加自定义 JSON 目标。一个客户端可以有多个独立目标，例如 DeepSeek Desktop 与 Web：

| AI 客户端 | 配置格式 | 默认配置文件路径 |
| --- | --- | --- |
| **Codex** | `codex-toml` (`mcp_servers`) | `~/.codex/config.toml` |
| **Grok** | `codex-toml` (`mcp_servers`) | `~/.grok/config.toml` |
| **DeepSeek Desktop** | `dsh-cordis-yaml` (`mcp-manager` / `dsh-mcp-client`) | `~/.dsh/profiles/desktop/cordis.patch.yml` |
| **DeepSeek Web** | `dsh-cordis-yaml` (`mcp-manager` / `dsh-mcp-client`) | `~/.dsh/profiles/web/cordis.patch.yml` |
| **Hermes** | `hermes-yaml` (`mcp_servers`) | `~/.hermes/config.yaml` |
| **Pi** | `standard-json` (`mcpServers`) | `~/.pi/agent/mcp.json` |
| **Oh My Pi (`omp`)** | `standard-json` (`mcpServers`) | `~/.omp/agent/mcp.json` |
| **Claude Code** | `standard-json` (`mcpServers`) | `~/.claude.json` |
| **Claude Desktop** | `standard-json` (`mcpServers`) | Windows: `%APPDATA%\Claude\claude_desktop_config.json`<br/>macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`<br/>Linux: `~/.config/Claude/claude_desktop_config.json` |
| **Antigravity (`agy`)** | `antigravity-json` (`mcpServers`) | `~/.gemini/config/mcp_config.json` |
| **Cursor / Cursor CLI** | `standard-json` (`mcpServers`) | `~/.cursor/mcp.json` |
| **GitHub Copilot CLI** | `copilot-json` (`mcpServers`) | `~/.copilot/mcp-config.json` |
| **VS Code** | `vscode-json` (`servers`, JSONC) | Windows: `%APPDATA%\Code\User\mcp.json`<br/>macOS: `~/Library/Application Support/Code/User/mcp.json`<br/>Linux: `~/.config/Code/User/mcp.json` |
| **CodeBuddy** | `standard-json` (`mcpServers`) | `~/.codebuddy/mcp.json` |
| **OpenCode** | `opencode-json` (`mcp`) | `~/.config/opencode/opencode.json` |
| **ZCode** | `zcode-json` (`mcp.servers`) | `~/.zcode/cli/config.json` |
| **Devin CLI** | `standard-json` (`mcpServers`) | Windows: `%APPDATA%\devin\mcp_config.json`<br/>macOS / Linux: `~/.config/devin/mcp_config.json` |
| **Qwen Code** | `standard-json` (`mcpServers`) | `~/.qwen/settings.json` |
| **Gemini CLI** | `standard-json` (`mcpServers`) | `~/.gemini/settings.json` |
| **Kiro CLI** | `standard-json` (`mcpServers`) | `~/.kiro/settings/mcp.json` |
| **Kimi Code** | `standard-json` (`mcpServers`) | `~/.kimi/mcp.json` |
| **WorkBuddy** | `standard-json` (`mcpServers`) | `~/.workbuddy/mcp.json` |
| **Qoder** | `standard-json` (`mcpServers`) | `~/.qoder/settings.json` |
| **Qoder CN** | `standard-json` (`mcpServers`) | `~/.qoder-cn/settings.json` |

## 🚀 安装方式

### 方式一：CodexHost 插件市场一键安装（推荐）

本插件已上架 CodexHost 官方扩展市场：
1. 打开 CodexHost Desktop 或 Web，进入 **插件中心 → 市场**；
2. 搜索 **`MCP 统一中心`** 或 **`MCP Sync Hub`**，点击安装并启用。

### 方式二：通过 GitHub 仓库导入

1. 在 CodexHost **插件中心** 点击右上角 **导入插件 → GitHub**；
2. 填入仓库地址：`ErkundenSie/codexhost-mcp-hub`（其余可选项留空，自动拉取最新 Release）；
3. 安装完成后启用即可使用。

### 方式三：本地 `.zip` 包导入

1. 从 [Releases](https://github.com/ErkundenSie/codexhost-mcp-hub/releases/latest) 下载最新的 `mcp-sync-hub-*.zip`；
2. 在 CodexHost **插件中心** 点击 **导入插件 → 本地 .zip** 上传安装。

## 🧭 使用方式

### 添加 MCP

点击 **添加 MCP**，可粘贴 JSON、手动填写，或从本机 AI 配置汇总导入。还没有配置时，可在「粘贴 JSON」页打开 **官方目录** 或 **社区目录 · MCP.so**，查找服务并复制其配置，再回到插件选择目标 AI 后保存。

### 编辑配置与确认同步

1. 在 **AI 配置** 中找到目标 AI，点击 **编辑配置**。
2. 修改原生 JSON / JSONC / TOML / YAML，可一次新增、修改或移除多个 MCP。
3. 点击 **保存**，插件先校验、备份并写入当前 AI，再显示本次 MCP 变更和其他 AI 的可同步数量。
4. 选择 **仅保存当前 AI**，或勾选目标 AI 后点击 **确认同步**。后台自动同步会抑制本次写入的回环，等待这一步确认。

仅保存当前 AI 时，若原配置还被其他 AI 使用，会保留旧配置，并将当前 AI 从旧配置移到修改后的同名配置；已有相同配置则复用。若原配置仅供当前 AI 使用，就直接更新该配置。重复编辑不会持续生成重复配置。

确认同步只应用本次 MCP 变更，按各目标的原生格式写入；不同的同名账户或配置会跳过。语法有误时保留编辑内容并显示错误；配置文件、路径或账户归属被其他操作修改后，需要重新打开编辑器再保存或同步。

### VS Code 路径变量与跨电脑配置

VS Code 的用户级 `mcp.json` 和项目级 `.vscode/mcp.json` 使用 `servers` 结构。用户目录下的脚本与配置可以这样填写；示例中的文件需事先准备：

```json
{
  "servers": {
    "my-mcp": {
      "type": "stdio",
      "command": "node",
      "args": [
        "${userHome}/.my-mcp/server.mjs",
        "--config-file",
        "${userHome}/.my-mcp/config.json"
      ]
    }
  }
}
```

| 同步方向 | 路径处理 |
| --- | --- |
| VS Code → 其他 AI | 将 `${userHome}` 展开为当前 Host 所在机器的用户目录 |
| 其他 AI → VS Code | `command`、`args` 和 `cwd` 中以当前用户目录开头的文件路径转换为 `${userHome}/...` |
| 用户目录之外的路径 | 保留原写法，例如 `D:/tools/server.exe` |

插件同步的是当前 Host 所在机器的 AI 配置。跨电脑可通过 VS Code Settings Sync 等方式传递配置；每台机器仍需安装运行时与 MCP，并准备相同相对位置的脚本和配置。`command: "node"` 等短命令还要求目标客户端的 PATH 中存在该运行时。

## ⚙️ 插件设置

在 CodexHost **插件中心 → MCP 统一中心 → 插件设置** 中可随时调整：

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| **启用实时自动同步** (`enableAutoSync`) | `开启` | 允许后台监听本机 AI 配置文件变化并按策略自动同步；关闭时暂停后台监听，「自动同步」标签页与历史配置仍保留显示。 |
| **启用内置 OAuth 登录按钮** (`enableBuiltinOAuth`) | `开启` | 为需要认证的 HTTP/SSE 远程 MCP 显示「登录」按钮，支持浏览器 PKCE 统一授权、后台自动续期、工具探测与多账户隔离。 |

> 自动备份（写入前备份）、官方内置 MCP 保护、CodexHost 回环防套娃保护以及 4000ms 探测超时均已在后台默认启用，无需繁琐配置。

## 🔒 安全与隐私设计

- **零外部依赖 & 零子进程**：全部使用 Node.js 原生内置模块，不调用 `child_process`、`eval` 或 `new Function`，完整通过插件市场静态安全扫描。
- **令牌私有隔离**：OAuth 令牌记录按卡片 ID 独立存储在插件私有目录 `oauth-tokens.json`（POSIX 权限 `0600`），授权状态接口只返回状态信息。写入 AI 配置的 `Authorization` 和用户填写的 API Key 属于配置内容，可在本地编辑器、原始配置和复制的数据中看到。
- **写入与全格式熔断保护**：文件写入优先采用临时文件原子替换（`atomicWriteText`），兼容 UTF-8 BOM；自动同步按目标 AI 合并为单次备份 + 单次写入，并内置「整文件清空熔断」与 TOML / YAML / JSON / JSONC「语法错误熔断」，防止误操作扩散。原生配置编辑另有保存前校验和外部变更冲突保护。

## ❓ 常见问题

**测试超时是否说明 MCP 服务不可用？**

超时表示本次探测未在时限内完成。若终端或其他客户端能用，应检查 Host 和插件后端的网络、代理是否一致；仅延长超时不能解决代理未生效的问题。

**显示 OAuth 已登录，为什么测试仍返回 401？**

已登录表示插件持有授权记录，服务是否接受当前凭据以实际响应为准。OAuth 托管测试会读取当前有效令牌；手动填写的认证头则按原配置使用。可检查令牌有效期、刷新授权或重新登录。

**换电脑后提示脚本不存在怎么办？**

检查配置是否仍写着旧电脑的用户目录。VS Code 可使用 `${userHome}`；其他 AI 由插件展开成本机路径。目标机器还需具备对应脚本、连接配置与运行时。stdio 路径检查通过后，再由实际客户端验证工具调用。

## 🛠️ 本地开发与测试

使用 Node.js 22+（CI 使用 Node.js 22，无需 `npm install`，零外部依赖）。测试包含安装包校验，因此先打包、再运行测试：

```bash
# 打包为 CodexHost 可导入的 .zip（输出至 dist/mcp-sync-hub-<version>.zip）
node scripts/pack.mjs

# 运行全部自动化测试
node --test test/hub.test.mjs
```

测试覆盖 ZIP 结构与 CRC、TOML/YAML 局部更新、原生配置编辑与确认同步、账户归属迁移、VS Code 路径变量双向转换、自动同步熔断，以及 OAuth 登录、续期与认证头优先级。

<details>
<summary>📂 目录结构</summary>

```text
codexhost-mcp-hub/
├── manifest.json                 # CodexHost manifestVersion: 2 插件清单
├── CHANGELOG.md                  # 版本更新日志（GitHub Release 自动提取来源）
├── assets/
│   ├── icon.png                  # 插件图标 (256x256 PNG)
│   └── preview.png               # 界面预览图
├── shared/
│   ├── i18n.mjs                  # 中英文 1:1 双语字典
│   └── models.mjs                # MCP 规范化、路径变量转换、内置/回环识别与指纹对比
├── page/
│   ├── index.mjs                 # Desktop + Web 页面入口 (mount) 与状态协调
│   ├── dom.mjs                   # 轻量 DOM/SVG 构建工具
│   ├── modals.mjs                # 快速配置、原生配置编辑、同步确认、多账户与 OAuth 弹窗
│   ├── tabs/
│   │   ├── servers.mjs           # MCP 列表（同名多账户聚合单卡 + 折叠工具面板）
│   │   ├── targets.mjs           # AI 配置（自动检测 + 编辑配置 + 自定义路径/目标）
│   │   ├── autosync.mjs          # 实时自动同步策略与持久化日志
│   │   └── project-backups.mjs   # 项目级配置同步与自动备份恢复
│   └── style.css                 # 主题适配样式（自动跟随浅色 / 深色模式）
├── backend/
│   ├── index.mjs                 # 单实例 Node 后端入口 (activate) 与全部 RPC
│   ├── adapters.mjs              # 24 个内置 AI 目标 + 自定义目标 + 项目级格式适配器
│   ├── config-edit.mjs           # 配置版本指纹、MCP 变更识别与跨 AI 同步计划
│   ├── dsh-yaml.mjs              # DeepSeek Cordis YAML 注释与插件块保留型局部更新器
│   ├── hermes-yaml.mjs           # Hermes config.yaml `mcp_servers` 局部更新器
│   ├── oauth.mjs                 # 纯 Node MCP OAuth 2.1（PKCE + 自动续期 + 多账户隔离）
│   ├── probe.mjs                 # Streamable HTTP (JSON/SSE) 工具发现与 stdio 路径探测
│   ├── watcher.mjs               # 父目录级 fs.watch 防抖监听与自写抑制器
│   ├── toml.mjs                  # Codex / Grok TOML 注释保留型局部更新器
│   └── store.mjs                 # 中心库持久化、authHints 缓存、日志与备份管理
├── scripts/
│   ├── generate-assets.mjs       # 纯 Node PNG 资源生成脚本
│   └── pack.mjs                  # 纯 Node ZIP 打包器（CRC32 + Deflate）
└── test/
    └── hub.test.mjs              # 完整单元测试与端到端回归测试套件
```

</details>

## 📝 更新日志

完整版本变更记录请查看 [CHANGELOG.md](CHANGELOG.md) 或 [GitHub Releases](https://github.com/ErkundenSie/codexhost-mcp-hub/releases)。

## 📄 License

[MIT](LICENSE)
