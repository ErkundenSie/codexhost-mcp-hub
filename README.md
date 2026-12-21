<div align="center">
  <img src="assets/icon.png" alt="MCP Sync Hub" width="80" height="80" />
  <h1>MCP Sync Hub（MCP 统一中心）</h1>
  <p>
    <strong>面向 CodexHost Desktop &amp; Web 的跨 AI MCP 统一管理、本地多协议网关、Code Mode、多账户 OAuth 授权与实时同步中心</strong>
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
  <p>
    <a href="#-核心特性">核心特性</a> ·
    <a href="#-界面预览">界面预览</a> ·
    <a href="#-安装方式">安装方式</a> ·
    <a href="#-快速上手">快速上手</a> ·
    <a href="#-支持的-ai-客户端">支持客户端</a> ·
    <a href="#-常见问题">常见问题</a>
  </p>
</div>

---

**MCP Sync Hub** 让你在一个统一工作台里集中管理本机所有 AI 客户端的 **Model Context Protocol (MCP)** 配置：自动识别 **24 个内置 AI 目标**，提供 **本地 MCP 网关托管**（多 AI 共用 stdio 进程与按需休眠）、原生配置在线编辑与确认后跨 AI 同步、OAuth 2.1 多账户隔离、实时文件监听同步、连通探测与自动备份恢复。

> **原生持久化**：所有变更直接写入各家 AI 自己的原生配置文件（`.toml` / `.json` / `.yml` / `.yaml`）。关闭或卸载 CodexHost 后，你的 MCP 配置依然完整生效。

![MCP Sync Hub — MCP 服务工作台](assets/preview.png)

## ✨ 核心特性

- **🌐 本地 MCP 网关（多 AI 共用本地 stdio 进程）** — 通过仅监听 `127.0.0.1` 且强制 Bearer 鉴权的 Streamable HTTP 网关托管本地 `stdio` MCP，多个 AI 复用同一服务进程，减少重复启动与内存占用；支持首次调用按需拉起、闲置自动休眠（默认 15 分钟，可调 5 分 / 15 分 / 30 分 / 1 小时 / 不休眠）、内置自动启动 / 独立命令行双模式、右侧配置抽屉（草稿态取消/保存）及缓存工具搜索抽屉。
- **🔍 自动扫描 24 个内置 AI 目标** — 原生兼容 TOML、DeepSeek Cordis YAML、Hermes YAML、VS Code JSONC、ZCode JSON、Copilot JSON、OpenCode JSON、Antigravity JSON 与标准 `mcpServers` JSON，并支持自定义路径与自定义 JSON 目标。
- **✏️ 原生配置编辑与确认同步** — 内置带行号代码编辑器直接编辑各 AI 原生配置；先校验、备份并保存当前 AI，再按需勾选其他 AI 确认同步，自动保留注释、无关设置与官方内置 MCP。
- **🔐 内置 OAuth 2.1 与多账户隔离** — 纯 Node 原生实现 RFC 9728 / 8414 / 7591 动态注册与 PKCE S256 浏览器授权，支持后台自动续期并静默回写，同一 MCP 名称下支持多账号独立隔离与折叠切换。
- **🔄 实时文件监听自动同步** — 监听本机 AI 配置文件保存（750ms 防抖 + 自写回环抑制），支持「双向同步 / 主源单向」、按新增/修改/移除独立开关、按 MCP 过滤、语法损坏与整文件清空熔断保护及持久化日志。
- **🧪 连通性探测与工具发现** — 支持 Streamable HTTP（JSON / SSE）握手与 `tools/list` 工具清单抽屉、本地 `stdio` 可执行路径校验，以及多选并发批量测试。
- **📁 项目级写入 & 🛡️ 自动备份恢复** — 一键扫描并写入 5 种项目级 MCP 配置（含 VS Code `${userHome}` 路径变量双向转换）；每次写入前自动备份，每个配置文件独立保留最近 20 份并支持一键确认恢复。

## 📸 界面预览

<table>
  <tr>
    <td width="50%">
      <img src="assets/preview-gateway.png" alt="本地 MCP 网关" />
      <br />
      <strong>本地网关</strong>：4 列实时遥测、4 态筛选（全部 / 运行中 / 休眠中 / 未托管）、缓存工具抽屉与右侧配置抽屉
    </td>
    <td width="50%">
      <img src="assets/preview-targets.png" alt="AI 配置与原生预览" />
      <br />
      <strong>AI 配置</strong>：24 个内置客户端状态识别、单 AI 开关隔离、路径配置与带行号原生配置预览/编辑
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/preview-autosync.png" alt="实时自动同步工作台" />
      <br />
      <strong>实时自动同步</strong>：Bento 策略台配置监听方向、扩散范围、触发动作、目标过滤与同步日志
    </td>
    <td width="50%">
      <img src="assets/preview-project.png" alt="项目与备份" />
      <br />
      <strong>项目与备份</strong>：项目目录扫描与 5 种格式批量写入，按 AI 筛选并分页查看/恢复历史备份
    </td>
  </tr>
</table>

> 界面自动跟随 CodexHost 浅色 / 深色双主题，提供中英文 1:1 双语支持（对应 [Figma 设计稿](https://www.figma.com/design/WhIEQuRLPSX9OZtPcsVY05/ai-use?node-id=53-4639)）。预览图使用演示数据在隔离环境渲染，不含真实账户或凭据。

## 🚀 安装方式

### 方式一：CodexHost 插件市场（推荐）

1. 打开 CodexHost Desktop 或 Web，进入 **插件中心 → 市场**；
2. 搜索 **`MCP 统一中心`** 或 **`MCP Sync Hub`**，点击安装并启用。

### 方式二：GitHub 仓库导入

1. 在 CodexHost **插件中心** 点击 **导入插件 → GitHub**；
2. 填入 `ErkundenSie/codexhost-mcp-hub`（其余留空自动拉取最新 Release），安装后启用。

### 方式三：本地 `.zip` 包导入

1. 从 [Releases](https://github.com/ErkundenSie/codexhost-mcp-hub/releases/latest) 下载 `mcp-sync-hub-*.zip`；
2. 在 CodexHost **插件中心** 点击 **导入插件 → 本地 .zip** 上传安装。

## 🧭 快速上手

| 场景 | 操作路径 |
| --- | --- |
| **添加 MCP** | 点击右上角 **+ 添加 MCP**，支持「粘贴 JSON」（内置官方 MCP Registry / MCP.so 目录入口）、「stdio」、「HTTP / SSE」与「本机扫描」四种方式 |
| **分配与批量同步** | 点击列表「已同步 AI」数字快速勾选/取消；或使用顶部 **快速配置** 向导两步批量分发，写入前预览新增、覆盖与跳过项 |
| **启用本地网关托管** | 切换到 **本地网关**，打开总开关与需要托管的 `stdio` 服务开关即可立即接管（关闭即恢复直连）；点「运行配置」调整启动方式、端口、自动休眠与令牌，点「N 个工具」搜索并复制工具名 |
| **编辑原生配置** | 在 **AI 配置** 选中目标后点击下方配置区 **编辑**，保存时先校验备份并写入当前 AI，再按需确认同步到其他 AI |
| **项目写入与备份恢复** | 在 **项目与备份** 扫描项目目录并勾选格式写入；下方按 AI 筛选历史备份（每配置文件独立保留 20 份），确认后一键恢复 |

## 🤖 支持的 AI 客户端

除以下 **24 个内置目标**外，还可在 **AI 配置** 点击 **添加** 注册任意自定义 JSON 目标：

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
| **CodeBuddy CLI** | JSONC (`mcpServers`) | 优先 `~/.codebuddy/.mcp.json`；兼容 `~/.codebuddy/mcp.json` 与 `~/.codebuddy.json` |
| **OpenCode** | `opencode-json` (`mcp`) | `~/.config/opencode/opencode.json` |
| **ZCode** | `zcode-json` (`mcp.servers`) | `~/.zcode/cli/config.json` |
| **Devin CLI** | `standard-json` (`mcpServers`) | Windows: `%APPDATA%\devin\mcp_config.json`<br/>macOS / Linux: `~/.config/devin/mcp_config.json` |
| **Qwen Code** | `standard-json` (`mcpServers`) | `~/.qwen/settings.json` |
| **Gemini CLI** | `standard-json` (`mcpServers`) | `~/.gemini/settings.json` |
| **Kiro CLI** | `standard-json` (`mcpServers`) | `~/.kiro/settings/mcp.json` |
| **Kimi Code** | `standard-json` (`mcpServers`) | `~/.kimi/mcp.json` |
| **WorkBuddy** | `standard-json` (`mcpServers`) | 明确配置优先；否则按候选顺序查找并确认；全新默认 `~/.workbuddy/mcp.json` |
| **Qoder** | `standard-json` (`mcpServers`) | `~/.qoder/settings.json` |
| **Qoder CN** | `standard-json` (`mcpServers`) | `~/.qoder-cn/settings.json` |

<details>
<summary>📌 进阶说明：本机识别规则、WorkBuddy / CodeBuddy 路径策略与 VS Code <code>${userHome}</code> 变量</summary>

### 本机识别与同步参与规则
- **已发现程序**：只读检测 PATH、常见原生/桌面安装目录、npm 入口、Node 版本管理器与 CodexHost 启动设置；默认开启「参与 MCP 统一管理」，手动关闭优先且持久保存。不启动任何 AI 程序，不排除便携版。
- **仅发现配置**：仅发现配置文件（无程序入口）默认参与管理以支持便携安装和历史配置复用，若为卸载残留可随时手动关闭。
- **路径与共享文件保护**：路径待确认或两个已启用目标指向同一文件时会暂停写入，避免相互覆盖；可在「AI 配置」中核对确认或分别指定路径。

### WorkBuddy 与 CodeBuddy CLI 路径策略
- **WorkBuddy**：优先级为「手动文件路径 > 插件设置目录 > `WORKBUDDY_CONFIG_DIR` / `CODEBUDDY_CONFIG_DIR` > 单个存活运行目录 > 上次确认路径」；否则依次查找 `~/.workbuddy/mcp.json` → `~/.codebuddy/.mcp.json` → `~/.codebuddy/mcp.json` → `~/.codebuddy.json`，首次命中候选先暂停写入，核对确认后锁定，不自动合并或迁移其余文件。
- **CodeBuddy CLI**：在其有效目录中依次选择首个存在的 `.mcp.json`、`mcp.json` 与旧版文件；支持 JSONC。

### VS Code `${userHome}` 路径变量转换
- **VS Code → 其他 AI**：自动将 `${userHome}` 展开为当前 Host 机器的用户目录；
- **其他 AI → VS Code**：将 `command`、`args`、`cwd` 中位于当前用户目录下的路径自动转换为 `${userHome}/...`，便于通过 VS Code Settings Sync 跨机复用；用户目录之外的绝对路径保持原样。

</details>

## ⚙️ 插件设置

在 CodexHost **插件中心 → MCP 统一中心 → 插件设置** 中可随时切换：

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| **启用实时自动同步** (`enableAutoSync`) | `开启` | 允许后台监听本机 AI 配置文件变化并按策略自动同步；关闭后暂停监听，保留页面与历史策略 |
| **启用内置 OAuth 登录按钮** (`enableBuiltinOAuth`) | `开启` | 为需要认证的 HTTP/SSE 远程 MCP 显示「登录」按钮，支持 PKCE 浏览器授权、自动续期与多账户隔离 |
| **启用内置本地 MCP 网关** (`enableLocalGateway`) | `开启` | 允许通过本机 `127.0.0.1` Streamable HTTP 网关托管本地 `stdio` MCP，支持多 AI 复用与闲置自动休眠 |

> 写入前自动备份、官方内置 MCP 保护、CodexHost 回环保护与探测超时保护默认开启。

## 🔒 安全与隐私

- **零外部依赖 & 本地网关进程**：全部基于 Node.js 原生内置模块。网关可共享本地 `stdio` 进程、代理 HTTP/SSE，并在启用 Code Mode 后启动临时 Node 执行进程；仅绑定 `127.0.0.1`，强制校验 Bearer 令牌与 `Host` / `Origin` 白名单。
- **令牌私有隔离**：OAuth 令牌独立存储在插件私有目录 `oauth-tokens.json`（POSIX `0600`）；多账户按配置 ID 严格隔离。
- **原子写入与熔断保护**：写入优先采用临时文件原子替换（`atomicWriteText`），内置整文件清空熔断与 TOML / YAML / JSON / JSONC 语法错误熔断，并保留官方内置 MCP 与非托管条目。

### Code Mode 的使用与边界

- **使用方式**：启用 Code Mode 或共存模式后，AI 通过 `code_search_tools` 按需查找工具，再用 `code_execute` 编排调用。用户仍可直接说“用 GitHub 查找问题”，无需手写 JavaScript。这是同类 Code Mode 架构的本地实现，不代表直接使用 Cloudflare SDK 或具有相同的隔离能力。
- **原始数据与结果**：`await mcp["server"]["tool"](args)` 返回 `{ isError, text, json, content, structuredContent, _meta }`（后两项按上游结果提供）。`json` 优先取 `structuredContent`，否则尝试解析文本 JSON。上游中间结果保持完整；网关输出压缩作用于最终返回给 AI 的结果。脚本应检查 `isError`、等待每次调用，并只返回需要的摘要。
- **执行诊断**：`code_execute` 的 `structuredContent.execution` 包含执行 ID、总耗时、调用数及各步骤状态；管理接口也返回最近一次执行诊断。`completed` 表示脚本正常结束，不保证每个工具都成功，需检查步骤中的 `tool_error`。`failed` / `timed_out` / `cancelled` / `incomplete` 分别表示脚本失败、超时、取消及遗漏等待调用。`outcome_unknown` 表示请求已经发出但最终结果未确认；诊断不保存工具参数或返回数据，工具名和错误信息仍可能包含业务信息。
- **取消与重试**：支持 HTTP 断连，以及同一 MCP 会话内的 `notifications/cancelled` 和会话删除；运行中重新检查已应用的服务范围，撤销范围后阻止后续派发，Token 轮换和关闭 Code Mode 会终止已有执行。stdio 会发送尽力而为的取消通知，HTTP/SSE 会结束本地等待；已经发出的写入仍可能生效，插件不自动重放未知结果的操作。
- **审批不是逐工具继承**：客户端批准 `code_execute`，相当于批准整段代码调用其范围内的工具。网关未接入各 AI 客户端的内部逐工具审批、工具白名单或拒绝列表；需保留这类细粒度审批的服务应继续直连。执行工具声明为可能写入、非幂等，但 MCP annotations 只是提示，不是权限强制机制。
- **Target 不是身份认证**：目前网关共享一个 Bearer Token，`?target=` 只限定当前请求的服务范围，不是每 AI 的独立身份凭证。已存在的应用成员快照具有优先权，缺失目标不回退到草稿；持有共享 Token 的客户端仍能请求其他 Target 或不带 Target 的入口。
- **不是强安全沙箱**：当前使用受限环境变量、Node 子进程与 `node:vm`，附带超时、调用配额和全局并发限制；`node:vm` 不是安全边界，子进程仍以当前用户身份运行。不要将此模式当作可承载不受信任租户代码的 OS 沙箱。参考 [Node.js VM 文档](https://nodejs.org/api/vm.html)。
- **硬截断与溢出文件**：执行器最终输出上限为 512 Ki 字符，控制台日志上限为 32 Ki 字符；达到上限会明确提示，并设置 `outputTruncated` / `logsTruncated`。执行器硬截断发生在网关压缩之前，已省略内容不会凭空出现在溢出文件中。大数据应在脚本内聚合后返回。

### 网关配置失败保护

内置网关更改端口时先绑定新监听器，成功后才关闭旧监听器；端口冲突保留原监听与配置。启用“立即应用”的配置变更和 Token 轮换若有 AI 写入失败，会尝试恢复已写入文件、Hub 配置和运行状态，并返回 `gatewayApply.rolledBack`。回滚前核对文件内容，遇到外部编辑则保留编辑并报告恢复失败，需对照备份处理；这属于进程内的失败恢复，不是跨文件的崩溃一致性事务。独立 daemon 的改端口预检也不是持有到实际启动时的端口锁，daemon 仍自行监听和加载配置。既有 MCP 副作用不属于配置回滚范围。

## ❓ 常见问题

**本地网关开启后，修改托管的 MCP 会自动生效吗？**
会。修改或删除已托管的 `stdio` MCP 后，网关会自动清理/重启对应的上游缓存进程，并将变更同步到相关 AI，无需手动重启插件。

**本地网关关闭 CodexHost 后还能继续使用吗？**
可以。在 **本地网关 → 运行配置** 中切换为「独立命令行进程」，复制终端启动命令在后台运行守护脚本即可脱离 CodexHost 持续服务。

**为什么备份列表总数超过 20 份？**
20 份是每个独立配置文件的保留上限（不同 AI、不同项目或路径分别计算），可在「项目与备份」通过 AI 筛选器快速定位。

**测试超时或 OAuth 已登录但仍返回 401 怎么办？**
超时通常是 Host 与终端代理环境不一致所致；401 可在服务行点击刷新授权或重新登录，手动填写的认证头优先级高于 OAuth 托管令牌。

## 🛠️ 本地开发与测试

需要 Node.js 22+（零外部依赖，无需 `npm install`）。测试包含压缩包结构与 CRC 校验，先打包再执行测试：

```bash
# 打包为 CodexHost 可导入的 .zip（输出至 dist/mcp-sync-hub-<version>.zip）
node scripts/pack.mjs

# 运行全部自动化测试
node --test test/*.test.mjs
```

<details>
<summary>📂 目录结构</summary>

```text
codexhost-mcp-hub/
├── manifest.json                # CodexHost manifestVersion: 2 插件清单
├── CHANGELOG.md                 # 版本更新日志
├── assets/
│   ├── icon.png                 # 插件图标 (256x256 PNG)
│   ├── preview.png              # 主工作台预览（MCP 服务）
│   ├── preview-gateway.png      # 本地 MCP 网关预览
│   ├── preview-targets.png      # AI 配置与原生预览
│   ├── preview-autosync.png     # 实时自动同步工作台预览
│   └── preview-project.png      # 项目写入与配置备份预览
├── shared/
│   ├── i18n.mjs                 # 中英文 1:1 双语字典
│   ├── models.mjs               # MCP 规范化、路径变量转换与指纹对比
│   ├── gateway-command.mjs      # 跨平台（PowerShell / POSIX）安全守护命令拼接
│   └── backup-policy.mjs        # 每配置文件备份保留策略常量
├── page/
│   ├── index.mjs                # Desktop + Web 统一入口 (mount)
│   ├── dom.mjs                  # 轻量 DOM/SVG 构建与带行号编辑器
│   ├── modals.mjs               # 抽屉、四标签添加、快速配置、原生编辑与 OAuth 弹窗
│   ├── tabs/                    # 5 个核心模块视图（servers / targets / gateway / autosync / project-backups）
│   └── style.css                # 统一主题样式（浅色 / 深色与窄屏适配）
├── backend/
│   ├── index.mjs                # 单实例 Node 后端入口 (activate) 与全部 RPC
│   ├── adapters.mjs             # 24 个内置 AI + 自定义目标 + 项目级格式适配器
│   ├── gateway-core.mjs         # 本地 Streamable HTTP 网关核心（进程共享与自动休眠）
│   ├── gateway-client.mjs       # 独立守护进程管理客户端
│   ├── oauth.mjs                # 纯 Node MCP OAuth 2.1（PKCE + 自动续期）
│   ├── probe.mjs                # Streamable HTTP 工具发现与 stdio 路径探测
│   ├── watcher.mjs              # 父目录级 fs.watch 防抖监听与自写抑制
│   ├── detection.mjs            # 本机安装只读探测与短时缓存
│   ├── target-paths.mjs         # WorkBuddy / CodeBuddy 配置路径解析
│   ├── config-edit.mjs          # 版本指纹与跨 AI 同步计划
│   ├── toml.mjs / dsh-yaml.mjs / hermes-yaml.mjs  # 注释保留型局部更新器
│   └── store.mjs                # 中心库持久化、日志与备份管理
├── scripts/
│   ├── gateway-daemon.mjs       # 独立命令行本地 MCP 网关守护进程入口
│   └── pack.mjs                 # 纯 Node ZIP 打包器（CRC32 + Deflate）
└── test/                        # 全量单元测试与端到端回归测试套件
```

</details>

## 📝 更新日志

完整版本变更记录请查看 [CHANGELOG.md](CHANGELOG.md) 或 [GitHub Releases](https://github.com/ErkundenSie/codexhost-mcp-hub/releases)。

## 📄 License

[MIT](LICENSE)
