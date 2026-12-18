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

**MCP Sync Hub** 让你在一个清爽统一的工作台里集中管理本机多个 AI 客户端的 **Model Context Protocol (MCP)** 配置：支持自动扫描 **24 个内置 AI 配置目标**、原生配置在线编辑与确认后跨 AI 同步、OAuth 2.1 多账户授权隔离、实时文件监听同步、VS Code 用户目录变量转换，以及连通探测、工具清单发现与自动备份恢复。

> **原生持久化**：所有变更直接写入各家 AI 自己的原生配置文件（`.toml` / `.json` / `.yml` / `.yaml`）。即使关闭或卸载 CodexHost，你的 MCP 配置依然完整生效。

> 本文描述当前源码的功能。市场安装和 GitHub 导入使用对应的 Release；尚未发布的改动可先通过本地打包安装体验。

![MCP Sync Hub — MCP 服务工作台](assets/preview.png)

## 🗂️ 四个主要模块

四个模块共享页头、导航和同步状态入口，按「管理服务 → 配置 AI → 设置自动同步 → 项目写入与备份恢复」组织操作：

| 模块 | 界面与操作 |
| --- | --- |
| **MCP 服务** | 紧凑表格集中展示传输方式、连接状态、已同步 AI、启用开关和操作；支持「全部 / 待处理」、搜索、类型筛选及未导入配置入口 |
| **AI 配置** | 从客户端列表选择 AI，在详情中管理该 AI 的 MCP、修改配置路径，并在下方查看、复制或编辑配置文件 |
| **自动同步** | 查看监听状态，设置同步方向、修改扩散范围、触发动作、参与的 AI 和 MCP，并查看最近同步记录 |
| **项目与备份** | 上方扫描项目目录、选择格式并写入，下方按 AI 筛选、分页查看配置备份并确认恢复 |

本文界面对应[最新 Figma 设计稿](https://www.figma.com/design/WhIEQuRLPSX9OZtPcsVY05/ai-use?node-id=53-4639)。预览图由当前源码在隔离环境中渲染，使用演示服务、路径和备份记录，不包含真实账户或凭据；记录数量与时间仅用于展示。

## ✨ 核心特性

- **🖥️ 全新工作台交互（浅色 / 深色双主题自适应）**
  - **统一顶栏与导航**：四个模块共享固定页头（快速配置 / 添加 MCP）与带图标导航栏，实时展示自动同步状态与上次同步时间；
  - **MCP 服务紧凑列表**：支持按「全部 / 待处理」状态筛选、按协议类型（HTTP / SSE / stdio）过滤与即时搜索；检测到本机未导入配置时显示「发现 N 份可导入配置」入口；
  - **右侧抽屉式详情**：编辑服务配置与查看连通测试/工具列表均采用右侧滑出抽屉，保持主列表上下文可见；
  - 自动跟随 CodexHost 浅色与深色模式，提供中英文 1:1 双语界面。
- **🔍 自动识别 24 个内置 AI 目标与原生配置预览**
  在 **AI 配置** 中分别识别本机程序入口与配置文件（兼容 TOML、DeepSeek Cordis YAML、Hermes YAML、VS Code JSONC、ZCode JSON、Standard JSON、Antigravity JSON、Copilot JSON、OpenCode JSON），区分「已发现程序 / 仅发现配置 / 手动指定 / 安装状态未确认 / 未检测到程序」。客户端列表提供 **检测** 与 **添加**，详情集中展示「参与 MCP 统一管理」开关、配置路径及紧凑 MCP 条目，下方保留带行号的原生配置只读预览，支持复制和 **编辑**；路径匹配规则收在修改路径时的信息提示中。
  - **操作范围清晰**：MCP 条目开关仅写入当前选中的 AI，不顺带应用其他 AI 的待处理变更；编辑原生配置后，可另行确认同步到所选 AI。外部修改配置文件时，仍遵循「自动同步」页的现有策略。
- **🧭 四模式「添加 MCP」与 MCP 目录入口**
  支持 **粘贴 JSON**（带行号代码编辑器与实时识别预览）、**stdio**、**HTTP / SSE** 与 **本机扫描** 四种录入方式；在「粘贴 JSON」中可直接打开官方 MCP Registry 或 MCP.so 社区目录（按插件语言自动打开中文或英文站），复制配置回来导入时保留已有输入与目标勾选。
- **🔐 内置 MCP OAuth 2.1 授权与多账户隔离**
  - 纯 Node 原生实现 RFC 9728 / RFC 8414 / RFC 7591 动态注册与 PKCE S256 浏览器授权；
  - 首次导入/加载时自动识别需要鉴权（HTTP 401）的远程 MCP 并持久化缓存，后续打开零重复网络请求；
  - 登录成功后弹窗选择要写入的 AI，或保留为「仅在本页使用」；支持**后台自动续期**并静默回写到已同步的 AI；
  - 支持同一 MCP 名称下的**多账户 / 多配置分组折叠**（例如 AI A 用工作账号、AI B 用个人账号），各账户令牌与续期完全隔离。
- **🧪 连通性探测、批量测试与工具清单抽屉**
  - **Streamable HTTP（JSON / SSE）**：握手探测并拉取 `tools/list`，在右侧**测试结果抽屉**中清晰展示 HTTP 状态与全部可用工具名称及说明；
  - **stdio**：校验绝对可执行路径和参数中引用的本地文件；`node`、`npx` 等短命令由实际客户端的 PATH 解析。此项检查不启动 MCP，也不验证远端 SSH 连接；
  - **批量测试**：勾选多个 MCP 后可在顶部批量操作栏并发测试，列表实时展示各项状态并在完成后汇总通过与失败数量；
  - **OAuth 托管配置**：测试优先使用插件保存的当前有效令牌，避免旧认证头遮蔽新令牌；手动配置的认证头保持优先。
- **⚡ 快速配置向导 & 列表快捷分发**
  - 顶部两步式「快速配置」支持按配置批量下发或移除（带写入预览与同名不同配置覆盖保护）；
  - 点击列表「已同步 AI」数量打开目标分配弹窗，勾选添加、取消勾选移除，确认应用后即时生效；同名多配置可在弹窗内切换管理；每行提供内联启用开关。
- **✏️ 带行号原生配置编辑器 & 确认后跨 AI 同步**
  在 **AI 配置** 详情下方的配置预览区点击 **编辑**，使用带行号编辑器直接修改 JSON / JSONC / TOML / YAML，可一次编辑多个 MCP。保存时校验语法、自动备份并更新当前 AI，再展示本次新增、修改、移除的 MCP 与可同步的其他 AI；可选择「暂不同步」或勾选目标后「确认同步」。同步按各 AI 原生格式写入，保留无关设置并跳过不同同名账户；自动同步不会绕过确认，外部文件变更会触发冲突保护。
- **🔄 实时文件监听自动同步（Bento 策略台）**
  监听本机 AI 配置文件保存事件（750ms 防抖 + 自写回环抑制），支持 **双向同步 / 主源单向**、**仅更新已有 MCP / 广播到全部已选**、按新增/修改/移除独立开关触发动作、按指定 MCP 过滤、语法损坏与整文件清空熔断保护，以及持久化最近同步记录。
- **🛡️ 安全增量写入 + 自动备份回滚**
  - Codex / Grok TOML、DeepSeek Cordis YAML 与 Hermes YAML 均采用块级局部更新，保留原文件注释、模型、无关插件块与单服务扩展字段；VS Code JSONC 自动保留 `inputs`、`sandbox`、`gallery`、`version` 等元数据；Copilot CLI 自动保留已有的 `tools` 白名单；
  - 自动排除并保护官方内置 MCP（如 Codex `node_repl`）与指向本机 CodexHost（`127.0.0.1:4398/mcp`）的回环 MCP；
  - 每次写入前自动保存带时间戳的原文件备份，每个 AI 配置文件独立保留最近 20 份；不同 AI、不同项目或配置路径不互相挤占额度。在「项目与备份」按 AI 筛选、每页查看 8 条记录，悬浮或聚焦路径查看完整位置，点击恢复后确认写回。
- **📁 项目级 MCP 同步 & 🏠 VS Code 路径可移植**
  - 一键扫描并写入项目目录内的 `.mcp.json`、`.cursor/mcp.json`、`.codex/config.toml`、`opencode.json`、`.vscode/mcp.json`；
  - 同步到 VS Code（包括项目级 `.vscode/mcp.json`）时，当前用户目录下的启动程序、文件参数和工作目录自动写为 `${userHome}/...`；同步到其他 AI 时按当前机器的用户目录展开，双向修改后仍保留 VS Code 的变量写法。各台机器需预先安装对应运行时与 MCP，并准备相同相对位置的脚本和配置文件。

## 📸 界面预览

### MCP 服务：紧凑表格与未导入配置入口

主界面见文首预览图。筛选与搜索位于表格上方；每行将连接状态、同步 AI 数量、启用开关与「测试 / 编辑 / 更多」分开呈现。发现本机未导入配置时，筛选区显示独立入口，不重复堆叠说明。

### 连通探测与可用工具清单抽屉
点击服务行的「测试」后，右侧抽屉展示连接状态与通过 `tools/list` 发现的全部工具名称和说明：

![连通探测与工具清单抽屉](assets/preview-tools.png)

### AI 配置：客户端列表与配置文件预览
从客户端列表选择 AI，在详情中查看管理开关、当前配置路径和紧凑 MCP 条目。MCP 开关仅对当前 AI 生效；下方的原生配置预览提供行号、复制和「编辑」入口，修改路径时可查看匹配规则：

![AI 配置：客户端列表、当前 AI 的 MCP 与原生配置预览](assets/preview-targets.png)

### 原生配置编辑器（深色模式）
内置带行号代码编辑器，支持直接编辑 JSON / JSONC / TOML / YAML，保留注释、VS Code `inputs` 与 `${userHome}` 变量，保存后可选同步至其他 AI：

![原生配置编辑器（深色模式）](assets/preview-editor.png)

### 实时自动同步工作台
Bento 布局集中呈现监听状态、同步方向与扩散范围、触发动作开关、参与同步的 AI 与 MCP 过滤，以及带「已同步 / 已保护 / 已熔断」标识的同步日志：

![实时自动同步工作台](assets/preview-autosync.png)

### 项目与备份：项目写入、AI 筛选与分页恢复

上方填写项目目录并点击「扫描」，按需勾选 5 种项目级配置格式，再点击「写入」；摘要同步显示待写入 MCP 数量与已选格式数量。下方按「AI / 配置文件、备份时间、大小、操作」展示备份，支持 AI 筛选、刷新、每页 8 条记录和分页导航。路径默认使用精简显示，悬浮或键盘聚焦可查看完整位置：

![项目与备份：项目配置写入与按 AI 筛选的分页备份表格](assets/preview-project.png)

<details>
<summary>查看深色模式</summary>

![项目级 MCP 同步与自动备份（深色模式）](assets/preview-project-dark.png)

</details>

**写入前自动备份，每个AI配置文件保留最近 20 份**。该额度按具体配置文件独立计算，不是所有 AI 合计 20 份；列表中的总记录数可以超过 20。点击「恢复」后还需确认，确认前可核对目标 AI 与完整文件路径。

## 🤖 支持的 AI 客户端

除以下 **24 个内置 AI 配置目标**外，还支持在 **AI 配置** 页客户端列表标题栏点击 **添加**，添加任意自定义 JSON 目标。一个客户端可以有多个独立目标，例如 DeepSeek Desktop 与 Web：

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
| **CodeBuddy CLI** | JSONC (`mcpServers`) | 优先 `~/.codebuddy/.mcp.json`；兼容已存在的 `mcp.json` / `~/.codebuddy.json` |
| **OpenCode** | `opencode-json` (`mcp`) | `~/.config/opencode/opencode.json` |
| **ZCode** | `zcode-json` (`mcp.servers`) | `~/.zcode/cli/config.json` |
| **Devin CLI** | `standard-json` (`mcpServers`) | Windows: `%APPDATA%\devin\mcp_config.json`<br/>macOS / Linux: `~/.config/devin/mcp_config.json` |
| **Qwen Code** | `standard-json` (`mcpServers`) | `~/.qwen/settings.json` |
| **Gemini CLI** | `standard-json` (`mcpServers`) | `~/.gemini/settings.json` |
| **Kiro CLI** | `standard-json` (`mcpServers`) | `~/.kiro/settings/mcp.json` |
| **Kimi Code** | `standard-json` (`mcpServers`) | `~/.kimi/mcp.json` |
| **WorkBuddy** | `standard-json` (`mcpServers`) | 明确配置优先；否则按兼容顺序查找候选并确认；全新默认 `~/.workbuddy/mcp.json` |
| **Qoder** | `standard-json` (`mcpServers`) | `~/.qoder/settings.json` |
| **Qoder CN** | `standard-json` (`mcpServers`) | `~/.qoder-cn/settings.json` |

### 本机识别与同步参与规则

- **支持列表 ≠ 已安装列表**。配置、认证文件存在只能证明有配置痕迹；卸载残留、从其他机器复制的配置及以前的同步写入都不会单独触发「已发现程序」。
- **已发现程序默认开启统一管理**：未手动关闭的已发现程序自动进入管理；手动关闭优先并持久保存。管理开关与写入就绪状态分开：路径未确认或发生变化时，管理开关仍开启，但实际写入继续暂停，不自动开启全部 MCP。只读检查 PATH、常见原生/桌面安装目录、npm 启动脚本实际引用文件、部分 Node 版本管理器目录和 CodexHost 自定义启动路径。WorkBuddy 检查桌面程序及其内置 CLI；排除 VS Code 的 `copilot-shim`。不启动任何 AI，不验证登录，也不把连接失败当成未安装。
- **仅发现配置**：不代表程序已安装，但默认参与 MCP 统一管理，以支持便携版、自定义安装和已有配置复用；可查看、原生编辑与扫描导入。残留配置若不再使用，可手动关闭「参与 MCP 统一管理」，关闭选择会持久保存。管理开关仍受路径确认、共享文件冲突及自动同步页目标选择约束，不会仅因发现配置就向所有 AI 广播。
- **手动指定**：新增自定义 JSON 目标、覆盖配置路径或手动开启同步，视为用户明确指定，而非宣称程序已安装。同步开关可随时关闭并持久化，优先于自动识别；仅编辑当前 AI 的原生配置仍是明确的本地保存操作。
- **安装状态未确认**：启动路径损坏、无效或读取受限时保守停用自动同步，既不回退到其他安装，也不宣称未安装。修复后点击 **检测**。探测结果缓存 30 秒，手动检测立即清除缓存。

**与 CodexHost 的关系**：当前 Host 扩展后端的 `harnesses.describe()` 仅提供展示元数据，未公开安装/连接检查接口；本插件不会读取 Host 私有令牌或启动额外 CLI 绕过接口。本次复用同一 Host 数据目录下的 `harness-launch-settings` 路径设置，并对齐部分程序发现规则，但不等同于 Host Adapter 的完整原生协议检查，因此状态使用「已发现程序」，而不是 `ready`。

**升级兼容**：旧版本 `enabledTargets` 与当前显式开关分开处理；保留所有 MCP 配置和账户归属，未显式指定时按程序或配置发现结果决定管理状态。显式开启 / 关闭选择单独保存，后续启动和重新检测不会重置；路径待确认或共享文件冲突时继续暂停实际写入。

### WorkBuddy 与 CodeBuddy CLI 的配置路径

不按国内版/国际版猜测目录。WorkBuddy 使用候选查找与确认机制，CodeBuddy CLI 保留独立的文件读取规则：

- **WorkBuddy 明确路径优先**：目标的手动文件路径 > 插件设置中的 `WorkBuddy 配置目录` > `WORKBUDDY_CONFIG_DIR` / `CODEBUDDY_CONFIG_DIR` > 单个已核实存活的本机运行目录 > 上次确认的完整文件路径。明确目录使用该目录下的 `mcp.json`，不因其他目录已有文件而改选。运行标记仅对常见目录做有界扫描；Windows 只对 WorkBuddy 本机生命周期管道做连通检查，立即关闭，不发送请求、命令或凭据。多个活跃目录要求明确选择。
- **WorkBuddy 候选顺序**：没有上述依据时，依次查找 `~/.workbuddy/mcp.json` → `~/.codebuddy/.mcp.json` → `~/.codebuddy/mcp.json` → `~/.codebuddy.json`，取首个存在的文件。这是插件的兼容候选规则，不代表 WorkBuddy 官方保证读取所有这些文件。包括首项在内，候选文件首次均暂停同步；在 WorkBuddy 中核对后，通过「修改路径」保存确认。全局扫描导入可读取候选但不代表路径确认，也不自动建立其同步绑定；其余文件不合并、不迁移。
- **首次创建与确认记忆**：全部候选不存在时使用 `~/.workbuddy/mcp.json`，不会因产品地区或包内默认目录而另建配置。确认后的完整文件路径会保存，重启、出现更高优先级候选或原文件暂时缺失时均不静默切换。兼容 CLI 文件支持 JSONC；路径不可读、不是普通文件或配置语法错误时显示错误，不跳到下一候选写入。
- **CodeBuddy CLI 目标**在其有效目录中选择首个存在的 `.mcp.json`、`mcp.json`，再兼容旧版文件；都不存在才选 `.mcp.json`。支持 JSONC，但不自动合并其他候选文件。`CodeBuddy CLI 配置目录` 设置优先于 `CODEBUDDY_CONFIG_DIR`。手动指定完整文件路径时不再改选其他文件。
- **Host 环境过滤**：扩展后端可能收不到这些环境变量，且没有公开的应用运行时配置接口。使用特殊目录且未运行 WorkBuddy 时，可在插件设置填写配置目录（不是程序安装目录），或在「AI 配置」直接修改文件路径。本插件不读取系统注册表或私有令牌来绕过接口。
- **精简路径展示**：AI 详情只展示当前配置文件，开关统一命名为「参与 MCP 统一管理」。匹配规则、路径来源和必要的确认说明收进「配置文件」旁的信息图标，悬浮、键盘聚焦或点击可查看，按 Esc 收起；不再列出旁路文件，程序发现说明收进状态标签提示。文件存在不代表当前会话真正加载或连接成功。
- **路径变更保护**：发现原有托管绑定属于另一文件时，先暂停目标同步。核对路径后通过「修改路径」保存确认，会解除旧文件的托管绑定但不删除或迁移任何配置文件；随后重新分配需要同步的 MCP。仅导入实际选中的新配置也会重新建立对应绑定。
- **共享文件保护**：两个已启用目标解析到同一文件时，显示共享提示并阻止同步；保留一个同步参与目标或指定不同路径后继续，避免不同目标的账户、移除或自动同步操作相互覆盖。

依据：[WorkBuddy 桌面 MCP 指南](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/MCP-Guide)、[CodeBuddy CLI 文件优先级](https://www.workbuddy.ai/docs/zh/cli/mcp#配置文件位置)、[自定义配置目录](https://www.workbuddy.ai/docs/zh/cli/installation#自定义配置目录)。跨产品候选回退是插件兼容策略，运行实例线索属于本机版本兼容处理，均不代表全部版本/发行布局已验证。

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

点击顶部 **+ 添加 MCP**，可在弹窗的四个标签页中按需操作：**粘贴 JSON**、**stdio**、**HTTP / SSE** 或 **本机扫描**。还没有配置时，可在「粘贴 JSON」页打开 **官方目录** 或 **MCP.so 社区**，查找服务并复制其配置，再回到插件选择目标 AI 后导入。

### 分配同步 AI 与批量操作

- **单个服务快速调整**：点击 **MCP 服务** 表格中「已同步 AI」列的数字，打开同步 AI 弹窗勾选添加或取消勾选移除，点击 **应用** 即刻写入；同名多配置可在弹窗顶部下拉框切换。
- **批量添加 / 移除 / 测试**：勾选多行后顶部出现批量操作栏，可一键批量下发到指定 AI、批量移除，或并发执行连通测试。
- **快速配置向导**：点击顶部 **快速配置**，按「选择 MCP → 选择 AI 并应用」两步完成批量分发，写入前可查看每个目标 AI 的新增、覆盖与跳过预览。

### 编辑原生配置与确认同步

1. 在 **AI 配置** 的客户端列表中选中目标，在详情下方的原生配置预览区点击 **编辑**。
2. 在带行号编辑器中修改原生 JSON / JSONC / TOML / YAML，可一次新增、修改或移除多个 MCP。
3. 点击 **保存**，插件先校验、备份并写入当前 AI，再弹出同步确认框展示本次 MCP 变更与各 AI 的可同步数量。
4. 选择 **暂不同步**（仅保存当前 AI），或勾选目标 AI 后点击 **确认同步**。后台自动同步会抑制本次写入的回环，等待这一步确认。

仅保存当前 AI 时，若原配置还被其他 AI 使用，会保留旧配置，并将当前 AI 从旧配置移到修改后的同名配置；已有相同配置则复用。若原配置仅供当前 AI 使用，就直接更新该配置。重复编辑不会持续生成重复配置。

确认同步只应用本次 MCP 变更，按各目标的原生格式写入；不同的同名账户或配置会跳过。语法有误时保留编辑内容并显示错误；配置文件、路径或账户归属被其他操作修改后，需要重新打开编辑器再保存或同步。

### 本地网关

本地网关默认关闭。启用时推荐「内置自动启动」与「分服务独立端点」：仅托管选中的本地 stdio MCP，在首次调用时启动子进程，闲置后休眠。需要在关闭 CodexHost 后继续使用时，选择「独立命令行进程」，复制页面中的命令在终端启动。独立进程使用同一份 Hub 配置；禁用网关或切回内置模式后，它会释放端口并进入待命。

本地网关页的设置直接应用：打开服务托管开关后，自动更新该服务已分配的 AI 配置；关闭则恢复直连，无需再点「同步」，也不会为服务新增 AI 分配或顺带同步其他 MCP 草稿。切换路由、修改端口和轮换令牌也会更新相关连接。独立进程尚未启动、端口冲突或配置写入失败时，页面会列出未完成项，处理原因后点「重试」。已打开的 AI 客户端可能需要重载其 MCP 配置。

多个 AI 会共用同一服务进程及其登录状态；休眠后的首次调用可能较慢。项目配置始终写入源服务，不写本机网关地址或令牌。AI 配置与其备份可能包含授权令牌，请勿分享。

### 项目配置写入与备份恢复

1. 打开 **项目与备份**，填写项目目录，点击 **扫描** 查看该项目已有的配置。
2. 在 **写入格式** 中勾选需要的配置文件格式，核对「待写入 N 个 MCP · 已选 N 种格式」后点击 **写入**。写入使用中心库中已启用的 MCP，仅作用于所填项目，不修改其他项目。
3. 在下方 **配置备份** 中选择 **全部 AI** 或指定 AI，按需翻页；记录按时间从新到旧排列，每页最多 8 条。点击 **刷新** 重新读取备份列表。
4. 悬浮或键盘聚焦精简路径查看完整位置，点击该记录的 **恢复**，核对确认框中的目标与路径后再确认覆盖。覆盖前会先备份当前文件；如备份失败则中止恢复。恢复完成后列表会显示新生成的备份，可用来恢复到操作前的内容。

每个 AI 配置文件保留最近 20 份；同一 AI 在不同项目或不同路径下的配置文件分别计算。历史超额记录会在对应文件下次生成备份时清理，不会为了凑总额度删除其他文件的备份。AI 筛选和分页只改变列表显示，不修改配置或备份内容。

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
- **令牌私有隔离**：OAuth 令牌记录按配置 ID 独立存储在插件私有目录 `oauth-tokens.json`（POSIX 权限 `0600`），授权状态接口只返回状态信息。写入 AI 配置的 `Authorization` 和用户填写的 API Key 属于配置内容，可在本地编辑器、原始配置和复制的数据中看到。
- **写入与全格式熔断保护**：文件写入优先采用临时文件原子替换（`atomicWriteText`），兼容 UTF-8 BOM；自动同步按目标 AI 合并为单次备份 + 单次写入，并内置「整文件清空熔断」与 TOML / YAML / JSON / JSONC「语法错误熔断」，防止误操作扩散。原生配置编辑另有保存前校验和外部变更冲突保护。

## ❓ 常见问题

**测试超时是否说明 MCP 服务不可用？**

超时表示本次探测未在时限内完成。若终端或其他客户端能用，应检查 Host 和插件后端的网络、代理是否一致；仅延长超时不能解决代理未生效的问题。

**显示 OAuth 已登录，为什么测试仍返回 401？**

已登录表示插件持有授权记录，服务是否接受当前凭据以实际响应为准。OAuth 托管测试会读取当前有效令牌；手动填写的认证头则按原配置使用。可检查令牌有效期、刷新授权或重新登录。

**换电脑后提示脚本不存在怎么办？**

检查配置是否仍写着旧电脑的用户目录。VS Code 可使用 `${userHome}`；其他 AI 由插件展开成本机路径。目标机器还需具备对应脚本、连接配置与运行时。stdio 路径检查通过后，再由实际客户端验证工具调用。

**为什么备份列表超过 20 份？**

20 份是每个具体配置文件的保留上限，不是全部 AI 共用的总数。不同 AI、不同项目或不同配置路径独立保留；可用「全部 AI」筛选器缩小查看范围，再按备份路径确认对应文件。

## 🛠️ 本地开发与测试

使用 Node.js 22+（无需 `npm install`，零外部依赖）。提交与 PR 的测试工作流覆盖 Windows / Linux、Node.js 22 / 24；只执行打包与测试，不发布。测试包含安装包校验，因此先打包、再运行测试：

```bash
# 打包为 CodexHost 可导入的 .zip（输出至 dist/mcp-sync-hub-<version>.zip）
node scripts/pack.mjs

# 运行全部自动化测试
node --test test/hub.test.mjs test/detection.test.mjs test/target-paths.test.mjs test/regressions.test.mjs test/project-backups.test.mjs
```

测试覆盖 ZIP 结构与 CRC、UI 交互与无障碍回归、程序/配置状态拆分、残留 npm/VS Code shim、WorkBuddy 自定义安装路径、同步参与开关持久化、TOML/YAML 局部更新、原生配置编辑与确认同步、账户归属迁移、VS Code 路径变量双向转换、自动同步熔断，以及 OAuth 登录、续期与认证头优先级。安装探测测试使用隔离目录，原有同步测试显式注入模拟安装状态，不依赖测试机器是否真的安装 AI。

`test/regressions.test.mjs` 另外覆盖未导入同名账户的同步隔离、自定义 AI 路径切换、非法 TOML 转义拦截、持久化修改的版本通知、不重绘页面的相对同步时间更新、特殊 MCP 键名与环境变量的跨格式保留、共享原型隔离，以及恢复前备份与失败保护。

`test/project-backups.test.mjs` 覆盖项目区操作布局、备份筛选与分页、恢复目标绑定、键盘操作、扫描竞态、目录切换与中文输入法保护、英文单复数、路径提示避让、样式入口一致性，以及不同 AI / 项目各自保留 20 份和高频备份顺序的策略。

<details>
<summary>📂 目录结构</summary>

```text
codexhost-mcp-hub/
├── manifest.json                 # CodexHost manifestVersion: 2 插件清单
├── CHANGELOG.md                  # 版本更新日志（GitHub Release 自动提取来源）
├── assets/
│   ├── icon.png                  # 插件图标 (256x256 PNG)
│   ├── preview.png               # 主工作台界面预览（MCP 服务）
│   ├── preview-tools.png         # 连通测试与可用工具清单抽屉预览
│   ├── preview-targets.png       # AI 客户端列表、MCP 条目与原生配置预览
│   ├── preview-editor.png        # 原生配置编辑器预览（深色模式）
│   ├── preview-autosync.png      # 实时自动同步工作台预览
│   ├── preview-project.png       # 项目与备份 V2：格式选择、筛选与分页
│   └── preview-project-dark.png  # 项目与备份 V2（深色模式）
├── shared/
│   ├── i18n.mjs                  # 中英文双语字典、变量与英文单复数插值
│   ├── models.mjs                # MCP 规范化、路径变量转换、内置/回环识别与指纹对比
│   └── backup-policy.mjs         # 前后端共用的每配置文件备份保留数量
├── page/
│   ├── index.mjs                 # Desktop + Web 页面入口 (mount) 与状态协调
│   ├── dom.mjs                   # 轻量 DOM/SVG 构建与带行号代码编辑器工具
│   ├── modals.mjs                # 抽屉（编辑/测试结果）、四标签添加、快速配置、原生编辑与 OAuth 弹窗
│   ├── tabs/
│   │   ├── servers.mjs           # MCP 服务（紧凑表格、筛选、多账号分组展开与批量操作）
│   │   ├── targets.mjs           # AI 配置（客户端列表、MCP 条目、路径与原生配置编辑）
│   │   ├── autosync.mjs          # 实时自动同步策略（Bento 布局）与持久化日志
│   │   └── project-backups.mjs   # 项目级配置同步与自动备份恢复
│   └── style.css                 # 统一工作台主题（浅色 / 深色与窄屏适配）
├── backend/
│   ├── index.mjs                 # 单实例 Node 后端入口 (activate) 与全部 RPC
│   ├── adapters.mjs              # 24 个内置 AI 目标 + 自定义目标 + 项目级格式适配器
│   ├── config-edit.mjs           # 配置版本指纹、MCP 变更识别与跨 AI 同步计划
│   ├── dsh-yaml.mjs              # DeepSeek Cordis YAML 注释与插件块保留型局部更新器
│   ├── hermes-yaml.mjs           # Hermes config.yaml `mcp_servers` 局部更新器
│   ├── oauth.mjs                 # 纯 Node MCP OAuth 2.1（PKCE + 自动续期 + 多账户隔离）
│   ├── probe.mjs                 # Streamable HTTP (JSON/SSE) 工具发现与 stdio 路径探测
│   ├── watcher.mjs               # 父目录级 fs.watch 防抖监听与自写抑制器
│   ├── detection.mjs             # 程序安装只读探测、Host 启动路径与短时缓存
│   ├── target-paths.mjs          # WorkBuddy 桌面 / CodeBuddy CLI 有效配置路径解析
│   ├── toml.mjs                  # Codex / Grok TOML 注释保留型局部更新器
│   └── store.mjs                 # 中心库持久化、authHints 缓存、日志与备份管理
├── scripts/
│   ├── generate-assets.mjs       # 纯 Node 初始资源生成器（非当前界面截图生成器）
│   └── pack.mjs                  # 纯 Node ZIP 打包器（CRC32 + Deflate）
└── test/
    ├── dom-fixture.mjs           # 轻量 DOM 测试夹具
    ├── hub.test.mjs              # 完整单元测试与端到端回归测试套件
    ├── detection.test.mjs        # 隔离安装探测与同步参与回归测试
    ├── target-paths.test.mjs     # 目录优先级、文件保护、路径确认与共享文件回归
    ├── regressions.test.mjs      # 账户隔离、路径切换、TOML 转义、版本通知与时间刷新回归
    └── project-backups.test.mjs  # 项目与备份 V2、分页筛选、恢复确认与独立保留策略回归
```

</details>

## 📝 更新日志

完整版本变更记录请查看 [CHANGELOG.md](CHANGELOG.md) 或 [GitHub Releases](https://github.com/ErkundenSie/codexhost-mcp-hub/releases)。

## 📄 License

[MIT](LICENSE)
