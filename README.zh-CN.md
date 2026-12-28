<div align="center">
  <img src="assets/icon.png" alt="MCP Sync Hub" width="84" height="84" />
  <h1>MCP Sync Hub（MCP 统一中心）</h1>
  <p>
    <strong>零依赖的跨 AI MCP 统一工作台：24 个客户端原生同步 · 本地多协议共享网关 · Code Mode 编排 · 大结果压缩回读 · 多账户 OAuth 2.1</strong>
  </p>
  <p>
    <a href="README.md">English</a> · <strong>简体中文</strong>
  </p>
  <p>
    <a href="https://github.com/ErkundenSie/codexhost-mcp-hub/releases/latest">
      <img src="https://img.shields.io/github/v/release/ErkundenSie/codexhost-mcp-hub?style=flat-square&color=2563eb&label=Release" alt="Latest Release" />
    </a>
    <img src="https://img.shields.io/badge/CodexHost-Extension%20v2-0f172a?style=flat-square" alt="CodexHost Extension v2" />
    <img src="https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square" alt="Node.js 22+" />
    <img src="https://img.shields.io/badge/Dependencies-Zero-15803d?style=flat-square" alt="Zero Dependencies" />
    <a href="LICENSE">
      <img src="https://img.shields.io/github/license/ErkundenSie/codexhost-mcp-hub?style=flat-square" alt="License" />
    </a>
  </p>
  <p>
    <a href="#-为什么选择-mcp-sync-hub">核心价值</a> ·
    <a href="#-界面预览">界面预览</a> ·
    <a href="#-安装与快速上手">安装上手</a> ·
    <a href="#-本地网关与-code-mode">本地网关 &amp; Code Mode</a> ·
    <a href="#-支持的-ai-客户端">24 个 AI 客户端</a> ·
    <a href="#-安全模型与边界">安全与边界</a> ·
    <a href="#-开发与测试">开发测试</a>
  </p>
</div>

---

**MCP Sync Hub** 是面向 **CodexHost Desktop & Web** 的全能型 **Model Context Protocol (MCP)** 管理与本地网关扩展。它在零外部依赖的纯 Node.js 架构下，帮你在一个面板中统一管理本机所有 AI 客户端的 MCP 服务、共享本地 `stdio` 进程、用 Code Mode 压缩上下文 Token，并安全同步各家原生配置文件。

![MCP Sync Hub — MCP 服务工作台](docs/images/zh-CN/preview.png)

> [!NOTE]
> - **原生配置持久化**：所有配置均写入各 AI 自己的原生文件（`.toml` / `.json` / `.yml` / `.yaml`），升级或关闭 CodexHost 不会清除这些文件。直连配置可独立运行；网关托管配置需保持网关在线（内置模式随 CodexHost 运行，独立命令行守护进程可脱离 CodexHost 单独运行）。
> - **“本机”指 Host 所在机器**：通过 Web 面板管理的配置文件、进程与 `127.0.0.1` 回环网关均位于运行 CodexHost 的机器，而非浏览器所在设备。

---

## 🎯 为什么选择 MCP Sync Hub？

| 常见痛点 | MCP Sync Hub 的解法 |
| --- | --- |
| **多 AI 配置碎片化**（TOML / YAML / JSONC 格式各异） | 自动识别 **24 个内置 AI 目标** + 自定义 JSON 目标；支持带行号原生编辑、确认同步、实时文件监听与 20 份独立备份恢复 |
| **重复启动 `stdio` 吃爆内存** | 本地 `127.0.0.1` Streamable HTTP 网关让多个 AI **共用同一上游进程**，按需冷启动、闲置自动休眠；远程 HTTP/SSE 透明代理零子进程 |
| **海量工具 Schema 与大返回撑爆上下文** | **全局 / 分服务 Code Mode**（含 4 档预算降级、`outputSchema` 返回签名、单服务豁免）+ **大结果智能压缩**（16K/32K/64K）+ 本地溢出检索回读 |
| **远程 MCP 登录繁琐、Token 过期、多账号冲突** | 纯 Node 原生 **OAuth 2.1（PKCE S256）** 浏览器统一登录，按配置 ID 严格隔离多账户，后端与网关按需自动续期 |

---

## ✨ 核心特性

### 🌐 本地多协议网关与 Code Mode
- **共享进程池 & 透明代理**：本地 `stdio` 服务按需拉起、闲置自动休眠（默认 15 分钟）；远程 Streamable HTTP / Legacy SSE 服务透明代理且按需续期 OAuth 令牌。支持**内置自动启动**与**独立命令行守护进程**双运行模式。
- **灵活的路由与单服务粒度控制**：支持 **分服务**（`/mcp/<slug>`）、**统一入口**（`/mcp`，可选 3 元工具懒加载）与 **Code Mode**（`/mcp/code` 或共存入口）。分服务模式支持 **Per-Server Code Mode**（默认 `4,000` 字符预算对齐 Claude Code 4,096 截断线，四档自动降级且保留 `prompts`/`resources` 透传），并可在「缓存工具列表」抽屉中按单服务随时覆盖为 Code 包装或豁免直通（`perServerCodeOverrides`）。
- **面向真实 LLM 的代码执行体验**：`code_execute` 自动剥离 Markdown 代码围栏与 `export default`、自动调用独立 `async () => {}` 箭头函数与裸表达式，并在 Node 22.13+/24+ 下零依赖自动剥离 TypeScript 类型注解；内置 `mapLimit`、`sleep(ms)`、`readOverflow`、`structuredClone` 及 `returnContent(r.content)` 原生多模态（图片/音频/资源块）透传。
- **高召回工具发现与协议引导**：`code_search_tools` / `hub_search_tools` 支持驼峰拆分、中英文分词、英文词干/IDF 排序、`tools: [...]` 批量精确查名、3 档详细度（`brief` / `detailed` / `full`）、命中 ≤ 3 自动展开 4,000 字符说明与 `outputSchema` 紧凑返回类型；`initialize` 声明 `tools.listChanged: true` 并即时返回分模式 `instructions`（含冷启动透传上游 `instructions`）。

### 📦 双层输出保护与溢出回读
- **Layer 1（脚本内过滤）**：Code Mode 先在本地执行器内完成多步编排、聚合与筛选，仅把精简摘要返回给模型。
- **Layer 2（出口智能压缩 + 落盘回读）**：可选 16K / 32K / 64K 字符预算；超限时对 JSON 渐进式裁剪并**保持合法 JSON 结构**，对纯文本保留首尾摘要，对非文本块（图片/音频/资源）原样保留；完整原文按作用域隔离落盘（POSIX `0600`，保留最近 20 份 / 24h TTL），可通过 `hub_read_overflow` 或脚本内 `readOverflow` 按关键词搜索与分页读取。

### 🔄 24 个 AI 原生同步、OAuth 2.1 与备份保护
- **安全局部写入**：保留 TOML / YAML 注释、模型设置、DeepSeek Cordis 插件行、Hermes 扩展参数、VS Code `inputs`/`${userHome}` 变量、Copilot 白名单与官方内置 MCP；每次写入前自动备份，按配置文件独立保留 20 份并支持一键恢复。
- **实时自动同步**：父目录级防抖监听（750ms + 内容哈希自写抑制），支持双向 / 主源单向、按动作与按 MCP 过滤、整文件清空与语法损坏熔断。
- **项目级导出**：一键扫描并写入 5 种主流项目级 MCP 配置文件。

---

## 📸 界面预览

<table>
  <tr>
    <td width="50%">
      <img src="docs/images/zh-CN/preview-gateway.png" alt="本地 MCP 网关" />
      <br />
      <strong>本地网关</strong>：4 列实时遥测（模式、节省 Token、复用度、资源）、多协议托管与单服务 Code 覆盖开关
    </td>
    <td width="50%">
      <img src="docs/images/zh-CN/preview-targets.png" alt="AI 配置与原生预览" />
      <br />
      <strong>AI 配置</strong>：24 个内置客户端状态识别、单 AI 实时开关、路径策略与带行号原生配置编辑器
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/zh-CN/preview-autosync.png" alt="实时自动同步" />
      <br />
      <strong>实时自动同步</strong>：监听方向、扩散范围、触发动作、按 MCP 过滤与持久化同步日志
    </td>
    <td width="50%">
      <img src="docs/images/zh-CN/preview-project.png" alt="项目与备份" />
      <br />
      <strong>项目与备份</strong>：项目目录扫描与 5 种格式批量写入，历史备份按 AI 筛选与一键恢复
    </td>
  </tr>
</table>

> 界面自动适配浅色 / 深色主题与中英文 1:1 双语（对应 [Figma 设计稿](https://www.figma.com/design/WhIEQuRLPSX9OZtPcsVY05/ai-use?node-id=53-4639)）；截图使用隔离演示数据渲染。

---

## 🚀 安装与快速上手

> [!TIP]
> 本 README 对应当前仓库源码；从 Releases 安装时请同时参考对应版本的 [CHANGELOG.md](CHANGELOG.md)。

### 安装方式

1. **CodexHost 插件市场（推荐）**：打开 CodexHost → **插件中心 → 市场** → 搜索 **`MCP 统一中心`** 或 **`MCP Sync Hub`** 安装启用。
2. **GitHub 导入**：**插件中心 → 导入插件 → GitHub**，填入 `ErkundenSie/codexhost-mcp-hub`。
3. **本地 `.zip` 导入**：从 [Releases](https://github.com/ErkundenSie/codexhost-mcp-hub/releases/latest) 下载 `mcp-sync-hub-*.zip`，在 **插件中心 → 导入插件 → 本地 .zip** 上传安装。

### 30 秒上手路径

| 步骤 | 操作 |
| --- | --- |
| **1. 添加 / 导入 MCP** | 点击 **+ 添加 MCP**，支持「本机扫描」「粘贴 JSON（内置官方 MCP Registry / MCP.so 入口）」「stdio」「HTTP / SSE」 |
| **2. 分配并同步 AI** | 点击列表「已同步 AI」快速勾选，或用顶部 **快速配置** 向导两步批量分发（写入前自动预览差异与备份） |
| **3. 开启本地网关（可选）** | 切到 **本地网关**，开启总开关并托管需要的服务；点 **运行配置** 选择路由、休眠、Code Mode 与大结果压缩 |
| **4. 远程 OAuth 登录（可选）** | 对需要鉴权的 HTTP/SSE 服务点 **登录** 完成浏览器 PKCE 授权；托管后由网关统一维护与按需续期 |

---

## 🌐 本地网关与 Code Mode

### 路由模式选型

默认端口为 `18766`，AI 配置会自动附带 `?target=<ai>` 用于作用域裁剪：

| 模式 | 入口示例 | 适用场景 | 优缺点与建议 |
| --- | --- | --- | --- |
| **分服务（直通）** | `http://127.0.0.1:18766/mcp/<slug>` | 追求原生兼容性与逐工具审批 | 工具发现最好、0 额外搜索轮次，同时享受进程共享与大结果压缩；可勾选**同时开放 `/mcp/code`** 处理批量任务 |
| **分服务 + Code 包装** | `http://127.0.0.1:18766/mcp/<slug>` | 兼顾独立服务识别与单服务 JS 编排过滤 | 默认 4,000 字符预算四档降级（可配 2K/4K/8K/16K），透传 `prompts`/`resources`；可在工具抽屉按单服务豁免直通（与 `/mcp/code` 共存互斥） |
| **全局 Code Mode** | `http://127.0.0.1:18766/mcp/code` | 跨多个 MCP 编排、极致节省输入/输出 Token | 仅暴露 `code_search_tools` + `code_execute`（开启压缩时另含 `hub_read_overflow`）；`initialize.instructions` 自动列出托管服务清单 |
| **统一入口** | `http://127.0.0.1:18766/mcp` | 合并为单个 AI 配置项，可选 3 元工具懒加载 | 普通模式工具名加 `<slug>__` 前缀；开启懒加载后通过 `hub_search_tools` / `hub_describe_tool` / `hub_call_tool` 按需调用（不执行 JS） |

### Code Mode 示例

**1. 跨 MCP 并发聚合与本地过滤（支持 TypeScript 与 `mapLimit`）**
```ts
// 在 /mcp/code 的 code_execute 中运行（自动剥离 TS 类型与 Markdown 围栏）
interface IssueSummary { id: number; title: string }

const res = await mcp.github.list_issues({ repo: "org/app", state: "open" });
if (res.isError) throw new Error(res.text);

const top = (res.json as IssueSummary[]).slice(0, 5);
return await mapLimit(top, 3, async (item) => {
  const detail = await mcp.notion.search({ query: item.title });
  return { id: item.id, title: item.title, hasDoc: !detail.isError && Boolean(detail.json?.results?.length) };
});
```

**2. 单服务包装中透传原生多模态结果（如 Playwright / Figma 截图）**
```js
// 在 /mcp/playwright 的 code_execute 中运行
await tools.browser_navigate({ url: "https://example.com" });
await sleep(500);
const shot = await tools.browser_take_screenshot({});
// 原生返回 MCP image content block，不被转成字符串，且免受 Layer 2 文本压缩破坏
return returnContent(shot);
```

### 架构总览

```mermaid
flowchart TD
    AI["AI 客户端 (Claude / Codex / Cursor / Antigravity 等)"]
    CTRL["插件控制面 (backend/index.mjs)\n内置直调或通过 gateway-client 管理独立守护进程"]

    AI -->|"Streamable HTTP + Bearer + ?target"| ENTRY
    CTRL -->|"reconcile 热更新 · 探测 · 休眠 · 轮换令牌"| ENTRY

    subgraph GW["本地网关核心 (127.0.0.1:port · 内置或 scripts/gateway-daemon.mjs)"]
        ENTRY["1. 接入、鉴权与目录缓存 (gateway-core.mjs)\nBearer 鉴权 · ?target 裁剪 · 签名会话 (mshs1.*) 重启自愈\ninitialize instructions 引导 · 24h SWR 刷新 · mtime 检测 · 报错自愈"]

        ENTRY --> R_DIRECT["2A. 直通与统一入口\n/mcp/slug (原名透传 · 可按服务豁免)\n/mcp (前缀合并 / 3元工具懒加载)"]
        ENTRY --> R_CODE["2B. Code Mode 路由\n/mcp/code (跨服务编排)\n/mcp/slug (分服务包装 · 2K-16K 四档降级 · outputSchema)"]

        R_DIRECT --> DISP["3A. 直接分发器\nprompts / resources 原样透传"]
        R_CODE --> RUNNER["3B. Code 执行器 (code-mode-runner.mjs)\n预热单次 Node 子进程 + VM 隔离 + Node Permission Model\n规范化/TS 剥离 · mcp.*/tools.*/mapLimit/sleep/returnContent/readOverflow\n只读保护 · 超时/取消/断连/换令牌即时中止"]

        DISP --> POOL_STDIO
        DISP --> POOL_HTTP
        RUNNER --> POOL_STDIO
        RUNNER --> POOL_HTTP

        subgraph POOL["4. 多协议共享连接池"]
            POOL_STDIO["stdio 子进程池\n按需冷启动 · 多 AI 共享 1 进程 · 闲置自动休眠"]
            POOL_HTTP["HTTP / SSE 代理池\n0 本地子进程 · 请求时按需调用 oauth.mjs 自动续期"]
        end
    end

    POOL_STDIO --> UP_STDIO["本地 stdio MCP"]
    POOL_HTTP --> UP_HTTP["远程 HTTP / SSE MCP"]

    UP_STDIO --> COMP
    UP_HTTP --> COMP

    COMP["5. 统一出口压缩 (gateway-output.mjs)\n超 16K/32K/64K 保合法 JSON 或首尾摘要 · 非文本多模态块原样保留"]
    COMP --> SPILL["本地溢出目录 (gateway-overflow · 0600)\n保留 20 份 / 24h TTL · 按作用域隔离 · hub_read_overflow 检索分页"]
```

<details>
<summary>📊 展开查看：直连 vs 网关各模式对比与默认配置表</summary>

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| 启用网关 | 关闭 | 插件设置中的「允许网关功能」默认开启，与网关运行总开关相互独立 |
| 运行方式 | 内置自动启动 | 独立命令行模式需复制启动命令在终端单独运行（`scripts/gateway-daemon.mjs`） |
| 路由模式 | 分服务 | 升级保留已有路由选择，不覆盖已保存配置 |
| 监听地址 | `127.0.0.1:18766` | 仅绑定本机回环地址，端口可配 |
| 闲置自动休眠 | 15 分钟 | 可选 5 分 / 15 分 / 30 分 / 1 小时 / 不休眠 |
| 分服务 Code 包装 | 关闭 | 仅分服务下可用，与 `/mcp/code` 共存互斥；支持 `perServerCodeOverrides` 单服务覆盖 |
| 分服务描述字符预算 | 4,000 字符（4K） | 预设 2K / 4K / 8K / 16K，配置文件支持 `1,024–16,384` |
| Code Mode 只读保护 | 关闭 | 基于 MCP annotations + 写动词启发式拦截，同时在搜索结果中隐藏写入工具 |
| 大结果自动压缩 | 关闭 | 可选 16K / 32K / 64K 字符档位（按字符计，非 Token）；溢出上限单份 10 MiB、保留 20 份 / 24h |
| Code 执行超时 | 30 秒 | 可选 15 / 30 / 60 / 120 / 300 秒 |

</details>

---

## 🤖 支持的 AI 客户端

内置支持 **24 个本机 AI 客户端**，并可在 **AI 配置** 页添加任意自定义 JSON 目标（及 5 种项目级配置文件导出）：

| 类别 | 内置支持客户端 | 配置格式 |
| --- | --- | --- |
| **CLI & Agent** | **Codex**、**Grok** | `codex-toml` (`mcp_servers`) |
| | **Claude Code**、**Pi**、**Oh My Pi (`omp`)**、**Devin CLI**、**Qwen Code**、**Gemini CLI**、**Kiro CLI**、**Kimi Code**、**Qoder**、**Qoder CN** | `standard-json` (`mcpServers`) |
| | **GitHub Copilot CLI**、**OpenCode**、**ZCode**、**CodeBuddy CLI**、**Hermes** | `copilot-json` / `opencode-json` / `zcode-json` / JSONC / `hermes-yaml` |
| **桌面与 IDE** | **Claude Desktop**、**Cursor / Cursor CLI**、**WorkBuddy** | `standard-json` (`mcpServers`) |
| | **VS Code**（含 `${userHome}` 双向转换）、**Antigravity (`agy`)** | `vscode-json` (JSONC) / `antigravity-json` |
| | **DeepSeek Desktop**、**DeepSeek Web**（支持默认 `toolLoading: on-demand`） | `dsh-cordis-yaml` |

<details>
<summary>📌 展开查看：24 个客户端默认路径、本机识别规则与 WorkBuddy / VS Code 路径策略</summary>

| AI 客户端 | 默认配置文件路径 |
| --- | --- |
| **Codex** / **Grok** | `~/.codex/config.toml` / `~/.grok/config.toml` |
| **DeepSeek Desktop / Web** | `~/.dsh/profiles/{desktop,web}/cordis.patch.yml` |
| **Hermes** | `~/.hermes/config.yaml` |
| **Claude Code** / **Claude Desktop** | `~/.claude.json` / `%APPDATA%\Claude\claude_desktop_config.json`（macOS/Linux 见系统标准路径） |
| **Antigravity (`agy`)** | `~/.gemini/config/mcp_config.json` |
| **Cursor / Cursor CLI** | `~/.cursor/mcp.json` |
| **VS Code** | `%APPDATA%\Code\User\mcp.json`（macOS: `~/Library/Application Support/Code/User/mcp.json`，Linux: `~/.config/Code/User/mcp.json`） |
| **GitHub Copilot CLI** | `~/.copilot/mcp-config.json` |
| **OpenCode** / **ZCode** | `~/.config/opencode/opencode.json` / `~/.zcode/cli/config.json` |
| **Pi** / **Oh My Pi (`omp`)** | `~/.pi/agent/mcp.json` / `~/.omp/agent/mcp.json` |
| **CodeBuddy CLI** | 优先 `~/.codebuddy/.mcp.json`，兼容 `~/.codebuddy/mcp.json` 与 `~/.codebuddy.json` |
| **WorkBuddy** | 明确路径 / 环境变量 / 运行目录优先；否则按候选顺序查找并先暂停写入等待核对，全新默认 `~/.workbuddy/mcp.json` |
| **Devin** / **Qwen** / **Gemini** / **Kiro** / **Kimi** / **Qoder** / **Qoder CN** | 对应官方用户目录配置（`devin/mcp_config.json`、`~/.qwen/settings.json`、`~/.gemini/settings.json`、`~/.kiro/settings/mcp.json`、`~/.kimi/mcp.json`、`~/.qoder*/settings.json`） |

- **识别规则**：只读探测安装入口与配置文件（不启动任何 AI 程序）；已发现程序或仅发现配置均默认参与管理，手动关闭持久生效。两个启用目标指向同一文件或候选路径待确认时会暂停写入防覆盖。
- **VS Code `${userHome}`**：同步到 VS Code 时自动将本机用户目录前缀转为 `${userHome}/...`，同步到其他 AI 时展开为本机路径。

</details>

---

## 🔐 OAuth 2.1 与插件设置

- **多账户 OAuth 2.1**：纯 Node 实现元数据发现、动态注册与 PKCE S256 授权；令牌以 POSIX `0600` 存在 `oauth-tokens.json` 中并按配置 ID 隔离。插件运行时每 60 秒检查即将过期令牌，网关托管请求时亦按需续期（依赖服务端提供有效 `refresh_token`，不覆盖用户手动填写的认证头）。
- **插件设置**（CodexHost **插件中心 → MCP 统一中心 → 插件设置**）：
  - `enableAutoSync`（默认开启）：允许实时自动同步后台监听。
  - `enableBuiltinOAuth`（默认开启）：启用内置 OAuth 2.1 登录与自动续期。
  - `enableLocalGateway`（默认开启）：允许使用本地多协议网关（运行状态仍由网关总开关控制）。

---

## 🔒 安全模型与边界

> [!WARNING]
> **Code Mode 执行边界说明**：`code-mode-runner.mjs` 使用独立受限 Node 子进程 + `node:vm`（禁止字符串动态代码生成与 WASM、VM-realm Web API 包装与 no-throw 宿主桥接边界）+ Node.js Permission Model（`--permission`，仅允许读取执行器入口文件，禁用任意文件读写与子进程），并限制单次 50 次调用、全局 4 并发、64 MiB 堆上限与墙钟超时。但 **`node:vm` 与 Node Permission Model 均不等同于 OS 级或多租户安全沙箱**，进程仍以当前宿主用户身份运行。

- **回环鉴权与防重绑**：网关仅绑定 `127.0.0.1`，强制校验 Bearer 令牌与 `Host` / `Origin` 白名单；所有配置与状态经 `backend/file-io.mjs` 原子写盘，改端口或换令牌失败时自动尝试回滚（遇并发外部编辑时保留外部编辑并报警）。
- **审批与作用域边界**：
  - AI 客户端批准一次 `code_execute` 即覆盖整段脚本范围，不继承客户端内部的逐工具细粒度审批；需保留逐工具审批的高危服务可通过单服务覆盖设为直通或移出网关。
  - 当前网关共享单个 Bearer 令牌，`?target=` 仅作为服务范围路由参数，不是跨 AI 的独立身份凭证。
- **执行诊断与取消**：支持 HTTP 断连、`notifications/cancelled`、会话删除、范围撤销、Token 轮换与只读切换即时中止；`structuredContent.execution` 明确汇报 `completed` / `failed` / `timed_out` / `cancelled` / `incomplete` / `outcome_unknown`，绝不自动重放结果未知的写入。
- **输出上限**：执行器文本输出硬上限 512 KiB、控制台日志 32 KiB、多模态块总计 6 MiB（并按 MCP `2025-06-18` 严格校验内容块结构）；超限时明确标记 `outputTruncated` / `logsTruncated`。

---

## ❓ 常见问题

<details>
<summary>关闭 CodexHost 后，网关托管的 MCP 还能用吗？</summary>

内置自动启动模式会随 CodexHost 后端退出而停止。若希望关闭 CodexHost 后继续使用，请在 **本地网关 → 运行配置** 中切换为 **独立命令行进程**，复制生成的命令单独启动并保持运行。
</details>

<details>
<summary>从旧版升级后，路由模式或授权记录会被重置吗？</summary>

不会。升级保留已有数据目录中的所有路由选择、单服务覆盖、OAuth 令牌与同步策略；仅当配置字段缺失或无效时回退默认值。
</details>

<details>
<summary>为什么启用大结果压缩后，工具列表会多出一个 <code>hub_read_overflow</code>？</summary>

开启 16K/32K/64K 输出压缩后，网关会自动暴露 `hub_read_overflow`（以及 Code Mode 脚本内的 `readOverflow`），让任意沙箱内的 AI 客户端都能按关键词或分页回读被省略的完整内容，无需本地文件读取权限。
</details>

<details>
<summary>Web 面板可远程打开，那另一台机器上的 AI 能直连本地网关吗？</summary>

不能。网关仅绑定运行 Host 的机器上的 `127.0.0.1`；另一台机器访问自己的 `127.0.0.1` 并不会连接到宿主机网关。
</details>

<details>
<summary>为什么备份列表超过 20 份？</summary>

20 份是**每个独立配置文件**的保留配额（不同 AI 客户端、不同项目目录或修改后的新路径各自独立计算），避免高频写入的客户端挤掉其他 AI 的历史备份。
</details>

---

## 🛠️ 开发与测试

要求 **Node.js 22+**（零外部依赖，无需 `npm install`）：

```bash
# 1. 同步样式并打包为 CodexHost 可导入的 .zip（输出至 dist/mcp-sync-hub-<version>.zip）
node scripts/pack.mjs

# 2. 运行全部自动化测试（含打包结构校验、网关/Code Mode/多模态/差分测试与 UI 回归）
node --test test/*.test.mjs

# 3. 检查空白与冲突标记
git diff --check
```

<details>
<summary>📂 展开查看：项目目录结构</summary>

```text
codexhost-mcp-hub/
├── manifest.json                # CodexHost manifestVersion: 2 插件清单
├── CHANGELOG.md                 # 版本更新日志
├── assets/                      # 图标与英文界面预览图（随 .zip 打包）
├── docs/images/zh-CN/           # 简体中文界面预览图（供 README.zh-CN.md 使用）
├── shared/
│   ├── i18n.mjs                 # 中英文 1:1 双语字典
│   ├── models.mjs               # MCP 规范化、路径变量转换与传输指纹
│   ├── gateway-command.mjs      # 跨平台（PowerShell / POSIX）安全守护命令拼接
│   └── backup-policy.mjs        # 每配置文件备份保留策略常量
├── page/
│   ├── index.mjs                # Desktop + Web 统一入口 (mount)
│   ├── dom.mjs                  # 轻量 DOM/SVG 构建、带行号编辑器与自定义下拉框
│   ├── modals.mjs               # 抽屉、四标签添加、快速配置、原生编辑与 OAuth 弹窗
│   ├── tabs/                    # 5 个核心模块（servers / targets / gateway / autosync / project-backups）
│   └── style.css                # 统一样式（pack.mjs 自动同步至 web/style.css）
├── backend/
│   ├── index.mjs                # 单实例 Node 后端入口 (activate) 与全部 RPC
│   ├── adapters.mjs             # 24 个内置 AI + 自定义目标 + 项目级格式适配器
│   ├── gateway-core.mjs         # 多协议网关、路由/覆盖、目录缓存、搜索与 Code 调度
│   ├── gateway-client.mjs       # 独立守护进程管理客户端
│   ├── code-mode-runner.mjs     # 受限 Node/VM 执行器、代码规范化/TS 剥离与桥接 RPC
│   ├── gateway-output.mjs       # 合法 JSON 压缩、溢出落盘与作用域隔离回读
│   ├── file-io.mjs              # 原子文件写入与锁退避重试
│   ├── oauth.mjs                # 纯 Node MCP OAuth 2.1（PKCE + 自动续期）
│   ├── probe.mjs                # Streamable HTTP 工具发现与 stdio 路径探测
│   ├── watcher.mjs              # 父目录级 fs.watch 防抖监听与自写抑制
│   ├── detection.mjs            # 本机安装只读探测与缓存
│   ├── target-paths.mjs         # WorkBuddy / CodeBuddy 配置路径解析
│   ├── config-edit.mjs          # 版本指纹与跨 AI 同步计划
│   ├── toml.mjs / dsh-yaml.mjs / hermes-yaml.mjs  # 注释保留型局部更新器
│   └── store.mjs                # 中心库持久化、日志与备份管理
├── scripts/
│   ├── gateway-daemon.mjs       # 独立命令行本地 MCP 网关守护进程入口
│   └── pack.mjs                 # 纯 Node ZIP 打包器（CRC32 + Deflate）
└── test/                        # 全量单元测试、差分测试与端到端回归套件
```

</details>

---

## 📝 更新日志与开源协议

- 详细版本历史见 [CHANGELOG.md](CHANGELOG.md) 或 [GitHub Releases](https://github.com/ErkundenSie/codexhost-mcp-hub/releases)。
- 本项目基于 [MIT License](LICENSE) 开源。
