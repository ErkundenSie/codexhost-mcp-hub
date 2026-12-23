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
    <a href="#-本地网关使用">本地网关</a> ·
    <a href="#-oauth-登录与续期">授权续期</a> ·
    <a href="#-支持的-ai-客户端">支持客户端</a> ·
    <a href="#-常见问题">常见问题</a>
  </p>
</div>

---

**MCP Sync Hub** 让你在一个统一工作台里集中管理受支持 AI 客户端的 **Model Context Protocol (MCP)** 配置：自动识别 **24 个内置 AI 目标**，支持统一接入本地 `stdio` 与远程 HTTP/SSE 服务，支持多 AI 共用本地进程、三种网关路由、Code Mode 编排与结果压缩，并提供原生配置编辑、跨 AI 同步、OAuth 多账户登录、自动续期和备份恢复。

> **原生配置持久化，网关运行另有依赖**：配置写入各家 AI 自己的原生文件（`.toml` / `.json` / `.yml` / `.yaml`），升级或关闭 CodexHost 不会自动清除这些文件。直连配置可独立使用；指向本地网关的配置则要求网关在线。内置网关随 CodexHost 运行，独立命令行网关可单独运行。

> **“本机”指 Host 所在机器**：在 Web 面板中操作的配置文件和进程仍位于运行 CodexHost / 网关的机器，而非浏览器所在设备。

![MCP Sync Hub — MCP 服务工作台](assets/preview.png)

## ✨ 核心特性

- **🌐 本地多协议网关** — 通过仅监听 `127.0.0.1`、强制 Bearer 鉴权的 Streamable HTTP 入口托管本地 `stdio` 服务并代理远程 HTTP/SSE 服务。多个 AI 共用本地上游进程，支持按需唤醒、闲置休眠；远程服务不计为本地上游子进程。提供内置自动启动 / 独立命令行两种运行方式，以及分服务 / 统一入口 / Code Mode 三种路由。
- **🧩 Code Mode 与工具按需加载** — AI 先搜索工具，再通过短 JavaScript 编排多个 MCP、在本地筛选中间结果；也可保留分服务或统一入口，同时提供独立 Code 入口。统一入口另有可选的三元工具懒加载，和 Code Mode 是两项不同能力。
- **📦 大结果压缩与可追溯读取** — 支持关闭或选择 16K / 32K / 64K 字符档位，对最终返回结果压缩；完整结果在安全上限内保存在本地，通过 `hub_read_overflow` 搜索或分页读取。Code Mode 可使用 `readOverflow` 跨轮读取已保存结果。
- **🔍 自动扫描 24 个内置 AI 目标** — 原生兼容 TOML、DeepSeek Cordis YAML、Hermes YAML、VS Code JSONC、ZCode JSON、Copilot JSON、OpenCode JSON、Antigravity JSON 与标准 `mcpServers` JSON，并支持自定义路径与自定义 JSON 目标。
- **✏️ 原生配置编辑与确认同步** — 内置带行号代码编辑器直接编辑各 AI 原生配置；先校验、备份并保存当前 AI，再按需勾选其他 AI 确认同步，自动保留注释、无关设置与官方内置 MCP。
- **🔐 内置 OAuth 2.1 与多账户隔离** — 纯 Node 原生实现元数据发现、动态注册与 PKCE S256 浏览器授权；同名服务支持多账号隔离。插件后端运行时定期尝试续期，网关请求也会按需获取有效令牌；刷新依赖服务端签发有效的刷新令牌，不等同于永久免登录。
- **🔄 实时文件监听自动同步** — 监听本机 AI 配置文件保存（750ms 防抖 + 自写回环抑制），支持「双向同步 / 主源单向」、按新增/修改/移除独立开关、按 MCP 过滤、语法损坏与整文件清空熔断保护及持久化日志。
- **🧪 连通性探测与工具发现** — 支持 HTTP/SSE 握手与工具发现、本地 `stdio` 可执行路径校验，以及多选并发批量测试。网关提供工具缓存抽屉，支持按名称、描述搜索；缓存具有 24 小时 TTL、stdio 入口文件变更检测和指定调用错误后的刷新机制。
- **📁 项目级写入 & 🛡️ 自动备份恢复** — 一键扫描并写入 5 种项目级 MCP 配置（含 VS Code `${userHome}` 路径变量双向转换）；每次写入前自动备份，每个配置文件独立保留最近 20 份并支持一键确认恢复。

## 📸 界面预览

<table>
  <tr>
    <td width="50%">
      <img src="assets/preview-gateway.png" alt="本地 MCP 网关" />
      <br />
      <strong>本地网关</strong>：4 列实时遥测、状态筛选（全部 / 运行中 / 已就绪 / 未托管）、缓存工具抽屉与右侧配置抽屉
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

本文按当前源码说明功能；从 Releases 安装时请同时查看对应版本的更新日志。本地构建的新改动不会自动进入线上发行包。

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
| **启用本地网关托管** | 切换到 **本地网关**，启用网关并选择需要托管的 `stdio` / HTTP / SSE 服务；保存相关配置后同步已分配的 AI。点 **运行配置** 选择运行方式、路由、端口、休眠、结果压缩与 Code 超时，点工具数打开缓存抽屉 |
| **选择调用模式** | 希望保留普通 MCP 调用方式时使用 **分服务**；希望减少 AI 配置项时使用 **统一入口**；希望模型编排多个工具并过滤结果时使用 **Code Mode**，也可选择保留原路由并同时开放 Code 入口 |
| **授权登录与续期** | 在需要认证的远程服务上点击 **登录**，完成浏览器授权并按弹窗写入所选 AI；开启网关托管后，远程 OAuth 令牌由网关获取和使用 |
| **编辑原生配置** | 在 **AI 配置** 选中目标后点击下方配置区 **编辑**，保存时先校验备份并写入当前 AI，再按需确认同步到其他 AI |
| **项目写入与备份恢复** | 在 **项目与备份** 扫描项目目录并勾选格式写入；下方按 AI 筛选历史备份（每配置文件独立保留 20 份），确认后一键恢复 |

添加或导入服务时可选择网关托管；删除服务时可选择一并从已关联 AI 配置中移除。服务的全局启用状态、AI 分配和网关托管是不同设置，选中托管并不表示已写入每个 AI。

## 🌐 本地网关使用

### 运行方式

| 方式 | 适用场景 | 运行依赖 |
| --- | --- | --- |
| **内置自动启动** | 随 CodexHost 使用，无需单独开终端 | CodexHost 后端保持运行；退出后网关不再提供服务 |
| **独立命令行进程** | 希望关闭 CodexHost 后仍能连接网关 | 在配置抽屉复制生成的启动命令，单独启动并保持该进程运行；仅切换选项不会自动替你拉起守护进程 |

`stdio` 服务首次需要时启动本地进程，闲置后按策略休眠；远程 HTTP/SSE 服务由网关代理连接，不会因为托管就各自启动一个本地服务进程。工具发现、探测等操作也可能临时唤醒本地服务。

### 三种路由模式

下列地址以默认端口 `18766` 为例；AI 配置通常还会带上用于范围筛选的 `?target=...` 参数，请以界面生成的实际配置为准。

| 模式 | AI 侧入口与工具形式 | 用途 |
| --- | --- | --- |
| **分服务** | 每个 MCP 单独配置，地址为 `http://127.0.0.1:18766/mcp/<slug>`，保留原服务名和工具名 | 沿用普通 MCP 调用方式，兼容性优先 |
| **统一入口** | 合并为一个 AI 配置项，默认名 `mcp-sync-hub`，地址为 `http://127.0.0.1:18766/mcp`；普通工具名加 `<slug>__` 前缀 | 减少 AI 配置项并区分同名工具 |
| **Code Mode** | 默认配置项名 `mcp-code`，地址为 `http://127.0.0.1:18766/mcp/code`；主要提供 `code_search_tools` 与 `code_execute` | 按需发现工具，在网关内编排和过滤结果，减少上下文占用 |

- **分服务 Code 包装（Per-Server Code Mode）**：分服务模式可选开启 `perServerCodeMode`，保留独立服务名称与地址，通过 `tools.<tool>(args)`、`callTool("<tool>", args)` 和 `listTools(query?)` 调用当前服务；工具与溢出读取范围按服务隔离。`code_execute` 描述按可配置总字符预算（默认 `4,000` 字符，对齐 Claude Code 默认 `4,096` 截断线并留余量）四档自动降级：`签名+短描述 → 纯紧凑签名 → 全量工具名清单 → 前缀分组计数`（不截断单个工具名）；prompts/resources 保持透传。默认关闭，和 `/mcp/code` 共存入口互斥，开启包装会关闭共存入口。
- **字符预算设置入口**：本地网关 → 运行配置 → 分服务 → 开启「分服务启用 Code 包装」后，卡片内会展开「描述字符预算」预设下拉（`2K / 4K（推荐）/ 8K / 16K`），选择后点击保存。配置文件中的 `gateway.perServerDescBudgetChars` 也支持 `1,024–16,384` 的任意整数（下拉框会保留显示为自定义选项）。此预算限制工具描述（含固定说明与工具目录），与「大结果自动压缩」分别配置。
- **同时开放 Code 入口**：在分服务或统一入口下额外提供 `/mcp/code`，不替换当前主路由；可在简单任务中直调原 MCP，在批量任务中使用 Code Mode。
- **统一入口的工具按需懒加载**：默认关闭；开启后主要通过 `hub_search_tools`、`hub_describe_tool`、`hub_call_tool` 完成发现、描述和调用，不执行 JavaScript。这与 Code Mode 是不同选项。
- **兼容性要求**：AI 客户端需支持 Streamable HTTP 接入及 Bearer 令牌认证。Code Mode 还需要模型能够搜索工具、编写 JavaScript 调用脚本；脚本由网关执行，客户端无需另装 JavaScript 环境。调用不稳定时建议切换分服务。
- **工具数不一定固定为两项或三项**：启用大结果压缩后，入口还会提供 `hub_read_overflow` 读取工具。

### 直连 vs 网关各模式对比与选型

#### 1. 路由、进程与输入/输出上下文对比图

```mermaid
flowchart TD
    AI["AI 客户端 (Claude / Codex / Cursor 等)"]

    AI --> DIRECT["直连路径 (不经过网关)"]
    AI --> GW["本地网关 127.0.0.1:18766 (Bearer 鉴权)"]

    DIRECT --> M0["0. 不开网关\n直连原 MCP"]
    GW --> M1["1. Code Mode\n/mcp/code"]
    GW --> M2A["2A. 分服务 (直通)\n/mcp/dbx, /mcp/github"]
    GW --> M2B["2B. 分服务 + Code 包装\n/mcp/dbx, /mcp/github"]
    GW --> M3["3. 统一入口\n/mcp"]

    M0 --> IN0["输入：靠 AI 自身\n无懒加载=高\n有懒加载=单工具按需"]
    M1 --> IN1["输入：极省\n全局固定 2 元工具\n按需 search 查签名"]
    M2A --> IN2A["输入：靠 AI 懒加载\n单工具粒度按需载入\n只调 1-2 个工具最省"]
    M2B --> IN2B["输入：按预算封顶\n用该服务整块进 2K-16K\n调 1-2 略高 · 调多更省"]
    M3 --> IN3["输入：看懒加载开关\n关=全量最高\n开=固定 3 元工具极省"]

    IN0 --> EX0["输出 Layer 1：无\n原样返回"]
    IN1 --> EX1["输出 Layer 1：极省\nJS 跨服务过滤聚合"]
    IN2A --> EX2A["输出 Layer 1：无\n直转给出口层"]
    IN2B --> EX2B["输出 Layer 1：很省\nJS 单服务过滤聚合"]
    IN3 --> EX3["输出 Layer 1：无\n直转给出口层"]

    EX0 --> UP0["各自独立进程\n多 AI 重复启动 · 不自动休眠"]
    EX1 --> UP["共享上游服务池\nstdio 多AI共用1进程+闲置休眠 · HTTP/SSE 透明代理"]
    EX2A --> UP
    EX2B --> UP
    EX3 --> UP

    UP0 --> OUT0["输出 Layer 2：无保护\n大结果原样灌入 · 无落盘回读"]
    UP --> OUT["输出 Layer 2 (所有网关模式共用兜底)\n大结果自动压缩 (16K / 32K / 64K) + 原文落盘 hub_read_overflow 按需翻页搜索"]

    classDef inp fill:#eff6ff,stroke:#60a5fa,color:#0f172a
    classDef jsout fill:#ecfdf5,stroke:#34d399,color:#0f172a
    classDef rawout fill:#f8fafc,stroke:#cbd5e1,color:#334155
    classDef comp fill:#fffbeb,stroke:#f59e0b,color:#0f172a
    classDef warn fill:#fef2f2,stroke:#f87171,color:#7f1d1d
    class IN0,IN1,IN2A,IN2B,IN3 inp
    class EX1,EX2B jsout
    class EX0,EX2A,EX3 rawout
    class OUT comp
    class UP0,OUT0 warn
```

#### 2. 全维度对比表（含 AI 发现、优缺点与缓解技巧）

| 模式 | AI 工具发现 | 进程/内存 | 输入上下文 | 输出上下文 | 核心优势 | 主要不足 | 常见缓解 / 使用技巧 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **0. 不开网关（直连）** | **最好**（原生直见，0 轮搜索） | 高（多 AI 重复起 stdio，不休眠） | 靠 AI 自身（有懒加载单工具最省；无则最高） | 无保护（原文直灌） | 零中间层；关宿主机仍可用；原生逐工具审批 | 重复耗内存；大结果易撑爆上下文且无落盘回读；无 JS 过滤 | 只把极少数高危写入或需要原生直连的 MCP 留在直连，其余托管进网关 |
| **1. Code Mode** | **最弱**（黑盒 `mcp-code`，只列服务名，易忘搜/漏用，必多 1 轮 search） | 低（共享 + 休眠） | **极省**（固定 2 元工具） | **最省**（跨服务 JS 过滤 + 大结果压缩） | 输入与输出双省；支持跨多个 MCP 编排过滤 | AI 发现最差；依赖写 JS 能力；整段 JS 一次审批；依赖网关在线 | ① 在全局提示词 / `CLAUDE.md` / `AGENTS.md` 写明常用服务与触发场景（如“查库先用 `mcp-code` 搜 `dbx`”）；<br/>② 对话时手动点名“ 调 xxx mcp”；<br/>③ 高危写操作保留直连或开「只读保护」；<br/>④ 切「独立命令行进程」解决关 CodexHost 断连 |
| **2A. 分服务（直通）** | **最好**（同原生，0 轮额外搜索） | 低（共享 + 休眠） | 有懒加载**单工具最省**；无则偏高 | **较省**（大结果压缩 + 落盘回读） | 发现、稳定性、逐工具审批全与原生一致；零额外输入负担白赚共享进程与大结果压缩 | 默认无 JS 过滤，多步中间结果仍进上下文；无原生懒加载的 AI 输入偏高；依赖网关在线 | 勾选「**同时开放 Code 入口 (/mcp/code)**」：平时原生直调不漏用，批量/大数据任务时手动说“用 `mcp-code` 处理” |
| **2B. 分服务 + Code 包装** | **中～好**（独立服务名 + 预算内联目录；中小服务 0 轮直调，大服务需搜） | 低（共享 + 休眠） | 按预算封顶 2K–16K（调 1–2 略高于 2A，调多更省） | **很省**（单服务 JS 过滤 + 大结果压缩） | 补齐全局 Code Mode 难发现的短板；按服务隔离权限与回读；支持单服务 JS 过滤 | 不能跨服务编排且与 `/mcp/code` 互斥；精简了长描述/参数说明（偶需查全）；依赖网关在线 | Claude Code 保持 `4K（推荐）` 防截断，非 4K 截断客户端可调 `8K / 16K`；复杂工具报错时模型可通过 `code_search_tools(includeSchema: true)` 拉完整描述与 Schema |
| **3. 统一入口** | 关懒加载=**好**（带前缀全露出）；开懒加载=**弱**（黑盒，多 1–2 轮搜） | 低（共享 + 休眠） | 关=高；开=**极省**（3 元工具） | **较省**（大结果压缩 + 落盘回读） | 合成 1 个配置项；开懒加载专治无原生懒加载的 AI 且不要求模型写 JS | 工具名加 `<slug>__` 前缀；开懒加载有发现损耗；默认无 JS 过滤；不便单服务开关 | 开懒加载时同样可在提示词里写清服务映射，或勾选「同时开放 Code 入口 (/mcp/code)」处理大数据任务 |

### 本地网关实现架构

```mermaid
flowchart TD
    AI["AI 客户端 (Claude / Codex / Cursor 等)"]
    CTRL["插件控制面 (backend/index.mjs)\n内置直调或经 gateway-client 管理独立 daemon"]

    AI -->|"Streamable HTTP + Bearer + ?target"| ENTRY
    CTRL -->|"热更新 reconcile / 探测 / 休眠 / 轮换令牌"| ENTRY

    subgraph GW["本地网关核心 (127.0.0.1:port · 内置或 scripts/gateway-daemon.mjs)"]
        ENTRY["1. 接入、安全与目录缓存 (gateway-core.mjs)\nBearer 鉴权 · ?target 权限裁剪 · 签名 Session (mshs1.*) 重启自愈\n工具目录缓存 (24h SWR 后台刷新 · stdio mtime 检测 · 报错自愈)"]

        ENTRY --> R_DIRECT["2A. 直通与统一入口路由\n/mcp/slug (原工具名透传)\n/mcp (前缀合并 / 3元工具懒加载)"]
        ENTRY --> R_CODE["2B. Code Mode 路由\n/mcp/code (跨服务编排)\n/mcp/slug (分服务包装 · 2K-16K 四档降级)"]

        R_DIRECT --> DISP["3A. 直接分发器\n按路由映射上游 server + tool\nprompts / resources 原样透传"]
        R_CODE --> RUNNER["3B. Code 执行器 (code-mode-runner.mjs)\n预热单次复用受限 Node 子进程 + VM 隔离\n注入 mcp.*/tools.*/mapLimit/readOverflow\n只读保护 · 超时/取消/断连/换令牌即时中止"]

        DISP --> POOL_STDIO
        DISP --> POOL_HTTP
        RUNNER --> POOL_STDIO
        RUNNER --> POOL_HTTP

        subgraph POOL["4. 上游多协议连接池 (多 AI 共享)"]
            POOL_STDIO["stdio 子进程池\n首次调用冷启动 · 并发共用 1 进程\n闲置计时 (默认15m) 自动休眠释放内存"]
            POOL_HTTP["HTTP / SSE 代理池\n0 本地子进程 · 透传流式响应\n请求时按需调用 oauth.mjs 自动续期"]
        end
    end

    POOL_STDIO --> UP_STDIO["本地 stdio MCP 进程"]
    POOL_HTTP --> UP_HTTP["远程 HTTP / SSE MCP 服务"]

    UP_STDIO --> COMP
    UP_HTTP --> COMP

    COMP["5. 统一出口：大结果自动压缩 (gateway-output.mjs)\nCode Mode 经 JS 过滤后的最终结果 / 直通返回均走此层\n超 16K/32K/64K 保合法 JSON 或首尾摘要 · 统计节省 Token"]

    COMP --> SPILL["本地溢出目录 (overflow)\n保留最新 20 份 / 24h 清理 · 按 target/单服务严格隔离\n经 hub_read_overflow 按需翻页与关键词搜索"]

    classDef in fill:#eff6ff,stroke:#60a5fa,color:#0f172a
    classDef route fill:#f5f3ff,stroke:#a78bfa,color:#1e1b4b
    classDef exec fill:#ecfdf5,stroke:#34d399,color:#0f172a
    classDef pool fill:#f8fafc,stroke:#94a3b8,color:#0f172a
    classDef out fill:#fffbeb,stroke:#f59e0b,color:#0f172a
    class AI,CTRL,ENTRY in
    class R_DIRECT,R_CODE route
    class DISP,RUNNER exec
    class POOL_STDIO,POOL_HTTP,UP_STDIO,UP_HTTP pool
    class COMP,SPILL out
```

### 默认值与保存行为

| 配置 | 新配置默认值 | 说明 |
| --- | --- | --- |
| 启用网关 | 关闭 | 插件设置中的“允许网关功能”默认开启，与网关运行总开关不同 |
| 运行方式 | 内置自动启动 | 独立命令行方式需另行启动进程 |
| 路由模式 | 分服务 | Code Mode 在界面标为推荐，不代表覆盖已保存的选择 |
| 监听地址 | `127.0.0.1:18766` | 端口可配置；只监听本机回环地址 |
| 闲置自动休眠 | 15 分钟 | 常规选项为 5 分 / 15 分 / 30 分 / 1 小时 / 不自动休眠 |
| 分服务 Code 包装 | 关闭 | 仅适用于分服务，与共享 Code 共存入口互斥 |
| 分服务描述字符预算 | 4,000 字符（4K 推荐） | 仅开启分服务 Code 包装时生效；预设 2K / 4K / 8K / 16K，配置文件支持 1,024–16,384 |
| 同时开放 Code 入口 | 关闭 | 适用于未包装分服务或统一入口 |
| 工具按需懒加载 | 关闭 | 适用于统一入口 |
| Code Mode 只读保护 | 关闭 | 开启后的能力与边界见安全说明 |
| 大结果自动压缩 | 关闭 | 可选 16K / 32K / 64K 字符档位；32K 对应 32,000 字符，不是 32K Token |
| Code 执行超时 | 30 秒 | 界面提供 15 / 30 / 60 / 120 秒选项 |

运行配置抽屉采用草稿：点**保存**后应用，点**取消**放弃本次修改。网关在令牌、入口及目标范围不变时，可在重启后恢复已签发会话；旧版随机会话需重新初始化。令牌轮换后旧会话失效，运行期 DELETE 撤销不跨重启持久化。

升级会读取已有持久配置，保留已保存的 Code Mode / 分服务 / 统一入口选择；缺失或无效的路由字段才回落到分服务。

### 结果压缩、缓存与节省统计

- **先过滤，再压缩**：Code Mode 脚本可先处理上游完整中间结果；大结果压缩作用于最终返回给 AI 的内容。上下文节省取决于工具返回量和脚本实际筛选效果，不承诺固定比例。
- **读取省略内容**：启用压缩并成功保存结果后，返回提示包含溢出 ID。可调用 `hub_read_overflow({ id, query })` 搜索，或用 `{ id, offset, limit }` 分页读取；Code Mode 中也可 `await readOverflow(id, { query, offset, limit })`。
- **保留策略**：溢出文件位于插件数据目录的 `gateway-overflow/`，保留上限为最近 20 份结果、TTL 为 24 小时，写入时清理；元数据索引不占结果名额。同一进程内的并发写入与清理按目录串行，索引原子保存。
- **安全上限**：单份溢出原文最多保留 `10 × 1024 × 1024` 个字符串字符，超过后附带截断标记。执行器自身的输出 / 日志硬上限是另一层限制，详见 Code Mode 边界。
- **失败处理**：若结果文件或索引保存失败，仍返回压缩结果，但不附带无效的溢出读取提示。缓存到期或被清理后，旧 ID 不再有效。
- **统计口径**：界面的节省 Token 是按约 4 字符折合 1 Token 的估算，包含 Code Mode 过滤和结果压缩的贡献，不是模型服务商账单中的精确计费值。

## 🔐 OAuth 登录与续期

1. 保持插件设置中的 **启用内置 OAuth 登录按钮** 开启，在需要认证的 HTTP/SSE 服务上点击 **登录**。
2. 在浏览器完成授权，随后按界面提示把服务配置写入所选 AI。服务支持多账号时，各卡片按配置 ID 保存和使用对应令牌。
3. 远程服务经网关托管后，AI 侧使用的是**本地网关 Bearer 接入令牌**；网关访问上游时再使用该服务的 **OAuth 访问令牌**，二者不是同一套令牌。

### 自动续期何时发生

- **插件后端保持运行时**：默认每 60 秒检查一次，对已进入到期前 5 分钟窗口的记录尝试刷新；启动时也会检查。
- **网关请求上游时**：会获取当前有效令牌；距离过期不足 60 秒或已过期且具备刷新条件时，尝试刷新后再使用。
- **独立命令行网关且 CodexHost 已退出时**：仍有请求时按需刷新，但守护脚本本身没有同样的每分钟后台续期定时器。
- **刷新后的传播**：更新对应服务的托管凭据和网关运行状态；已同步的直连 AI 配置按归属规则更新认证头。指向本地网关的 AI 配置继续使用网关接入令牌，不会被替换成上游 OAuth 令牌。

自动续期依赖服务端提供有效的 `refresh_token` 与刷新端点，且授权仍有效；服务未签发刷新令牌、刷新令牌过期或授权被撤销时，需要重新登录。手动粘贴的普通 Token / Authorization 头不自动变成 OAuth 托管记录，插件也不会任意覆盖用户自行管理的认证头。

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
| **启用内置本地 MCP 网关** (`enableLocalGateway`) | `开启` | 允许使用本机多协议网关；可共享本地 `stdio` 进程、代理 HTTP/SSE，支持路由、结果压缩与 Code Mode；具体运行状态由网关总开关控制 |

> 写入前自动备份、官方内置 MCP 保护、CodexHost 回环保护与探测超时保护默认开启。

## 🔒 安全与隐私

- **零外部依赖 & 本地网关进程**：全部基于 Node.js 原生内置模块。网关可共享本地 `stdio` 进程、代理 HTTP/SSE；Code Mode 使用临时 Node 执行进程，也可能预热一个等待使用的执行器并在闲置后回收。网关仅绑定 `127.0.0.1`，强制校验 Bearer 令牌与 `Host` / `Origin` 白名单。
- **令牌私有隔离**：OAuth 令牌独立存储在插件私有目录 `oauth-tokens.json`（POSIX `0600`）；多账户按配置 ID 严格隔离。
- **原子写入与熔断保护**：配置、持久状态和溢出索引复用 `backend/file-io.mjs` 的临时文件原子替换，保留权限处理、写入失败清理与重命名重试。自动同步还具有整文件清空、语法错误等熔断保护，并保留官方内置 MCP 与非托管条目。
- **缓存也可能含敏感数据**：溢出结果默认按 POSIX `0600` 写入，不是额外加密存储；本机账户、文件系统权限和磁盘保护仍是其边界。

### Code Mode 的使用与边界

- **使用方式**：启用 Code Mode 或共存模式后，AI 通过 `code_search_tools` 按需查找工具，再用 `code_execute` 编排调用。搜索结果包含 JavaScript 调用路径和紧凑参数签名，也可请求完整 `inputSchema`。用户仍可直接描述任务，由支持该方式的模型选工具和生成脚本；是否采用 Code 入口取决于模型的工具选择，不要求用户手写 JavaScript。
- **原始数据与结果**：`await mcp["server"]["tool"](args)` 返回 `{ isError, text, json, content, structuredContent, _meta }`（后两项按上游结果提供）。`json` 优先取 `structuredContent`，否则尝试解析文本 JSON。上游中间结果保持完整；网关输出压缩作用于最终返回给 AI 的结果。脚本应检查 `isError`、等待每次调用，并只返回需要的摘要。
- **执行诊断**：`code_execute` 的 `structuredContent.execution` 包含执行 ID、总耗时、调用数及各步骤状态；管理接口也返回最近一次执行诊断。`completed` 表示脚本正常结束，不保证每个工具都成功，需检查步骤中的 `tool_error`。`failed` / `timed_out` / `cancelled` / `incomplete` 分别表示脚本失败、超时、取消及遗漏等待调用。`outcome_unknown` 表示请求已经发出但最终结果未确认；诊断不保存工具参数或返回数据，工具名和错误信息仍可能包含业务信息。
- **取消与重试**：支持 HTTP 断连，以及同一 MCP 会话内的 `notifications/cancelled` 和会话删除；运行中重新检查已应用的服务范围，撤销范围后阻止后续派发，Token 轮换和关闭 Code Mode 会终止已有执行。stdio 会发送尽力而为的取消通知，HTTP/SSE 会结束本地等待；已经发出的写入仍可能生效，插件不自动重放未知结果的操作。
- **审批不是逐工具继承**：客户端批准 `code_execute`，相当于批准整段代码调用其范围内的工具。网关未接入各 AI 客户端的内部逐工具审批、工具白名单或拒绝列表；需保留这类细粒度审批的服务应继续直连。执行工具声明为可能写入、非幂等，但 MCP annotations 只是提示，不是权限强制机制。
- **可选只读保护**：默认关闭；开启后先按工具 annotations 判断（拒绝 `destructiveHint=true` 或 `readOnlyHint=false`），无明确标记时按名称中的写入类动词作尽力判断，并在搜索中隐藏被拦截工具。这不解析通用工具参数中的 SQL 或脚本内容，也不替代客户端逐工具审批。
- **Target 不是身份认证**：目前网关共享一个 Bearer Token，`?target=` 只限定当前请求的服务范围，不是每 AI 的独立身份凭证。已存在的应用成员快照具有优先权，缺失目标不回退到草稿；持有共享 Token 的客户端仍能请求其他 Target 或不带 Target 的入口。
- **执行限制与安全边界**：当前使用受限环境变量、Node 子进程与 `node:vm`；运行时支持时启用 Node Permission Model，并仅允许执行器读取自身入口文件。每次执行的桥接调用上限为 50 次，全局最多同时运行 4 个 Code 执行器，另有墙钟超时与堆内存限制。`node:vm` 不是安全边界，进程仍以宿主用户身份运行，不应将其等同于 OS 级或多租户隔离。参考 [Node.js VM 文档](https://nodejs.org/api/vm.html)。
- **硬截断与溢出文件**：执行器最终输出上限为 512 Ki 字符，控制台日志上限为 32 Ki 字符；达到上限会明确提示，并设置 `outputTruncated` / `logsTruncated`。执行器硬截断发生在网关压缩之前，已省略内容不会凭空出现在溢出文件中。大数据应在脚本内聚合后返回。

### 网关配置失败保护

内置网关更改端口时先绑定新监听器，成功后才关闭旧监听器；端口冲突保留原监听与配置。启用“立即应用”的配置变更和 Token 轮换若有 AI 写入失败，会尝试恢复已写入文件、Hub 配置和运行状态，并返回 `gatewayApply.rolledBack`。回滚前核对文件内容，遇到外部编辑则保留编辑并报告恢复失败，需对照备份处理；这属于进程内的失败恢复，不是跨文件的崩溃一致性事务。独立 daemon 的改端口预检也不是持有到实际启动时的端口锁，daemon 仍自行监听和加载配置。既有 MCP 副作用不属于配置回滚范围。

## ❓ 常见问题

**本地网关开启后，修改托管的 MCP 会自动生效吗？**
网关会根据已保存的服务配置更新对应上游；本地传输变化按需重建进程，远程服务更新连接与认证信息。AI 原生文件的变更仍以该操作的同步结果为准，单独编辑服务草稿不等于已分发到所有 AI。工具目录过期或检测到入口变化时会刷新，也可手动点“探测”；刷新目录不等于自动重放失败的业务调用。

**本地网关关闭 CodexHost 后还能继续使用吗？**
内置自动启动方式随 CodexHost 后端退出而停止。在 **本地网关 → 运行配置** 中切换并保存为“独立命令行进程”，再使用生成的命令单独启动守护脚本，可在关闭 CodexHost 后继续提供服务；该进程仍需保持运行。

**从旧版升级后会默认切回分服务吗？**
正常覆盖升级会读取已有数据目录，保留已保存的路由模式和授权记录。原来使用 Code Mode 或统一入口，升级不会主动改成分服务；只有缺失或无效的路由字段才回落到分服务。界面中的“推荐”标识也不会覆盖已保存的选择。

**网关托管后，授权登录的服务还会自动续期吗？**
会继续按上述 OAuth 续期链路处理，前提是存在对应的 OAuth 授权记录、插件或独立网关处于相应运行状态，且服务端提供有效的刷新令牌；插件后台定时续期受内置 OAuth 开关控制。AI 与本地网关之间的 Bearer 接入令牌和上游 OAuth 令牌是两套凭据，通常无需把刷新后的上游令牌手动粘贴给每个 AI。

**为什么新版本的 ZIP 可能比旧版本小？**
ZIP 大小同时受预览图片、文档和代码压缩率影响，不代表功能数量。当前包只包含插件运行文件、资源和说明文档，不包含测试、开发依赖或用户私有数据。判断完整性应以打包清单、导入结果和测试为准，而不是仅看 KB 数。

**为什么备份列表总数超过 20 份？**
20 份是每个独立配置文件的保留上限（不同 AI、不同项目或路径分别计算），可在「项目与备份」通过 AI 筛选器快速定位。

**测试超时或 OAuth 已登录但仍返回 401 怎么办？**
先核对服务地址、网络 / 代理、超时设置以及当前使用的账号。普通列表的 stdio 测试主要校验入口路径，网关“探测”会实际发现工具。401 需检查令牌有效性，可尝试刷新授权或重新登录；用户自行填写的认证头不会被无条件覆盖，OAuth 托管头则由对应卡片的令牌更新。上游账号撤销授权、未提供刷新令牌等情况需要重新登录。

**Web 面板能打开，远程机器上的 AI 就能直接连接网关吗？**
不是同一回事。网关仅监听 Host 机器的 `127.0.0.1`；另一台机器中的 `127.0.0.1` 指向它自己。Web 面板可远程访问，并不改变本地网关的监听地址与接入要求。

## 🛠️ 本地开发与测试

需要 Node.js 22+（零外部依赖，无需 `npm install`）。测试包含压缩包结构与 CRC 校验，先打包再执行测试：

```bash
# 打包为 CodexHost 可导入的 .zip（输出至 dist/mcp-sync-hub-<version>.zip）
node scripts/pack.mjs

# 运行全部自动化测试
node --test test/*.test.mjs

# 检查补丁的空白与冲突标记问题
git diff --check
```

常规 CI 配置包含 Windows / Linux、Node 22 / 24 矩阵；实际通过情况以工作流结果为准。测试使用临时目录与模拟 MCP，覆盖配置格式、路径确认、备份、自动同步、OAuth、网关路由、Code Mode、结果压缩以及并发缓存读写。`test/gateway-output.test.mjs` 专门覆盖索引丢失、清理数量、目标范围与保存失败回退。

`pack.mjs` 会同步 `page/style.css` 与 `web/style.css`，生成 ZIP；打包不等于安装、启动网关或发布 Release。发布工作流由版本标签或手动触发，不在本地打包时自动执行。用户状态、OAuth 令牌、备份与结果缓存位于插件数据目录，不进入安装包。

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
│   ├── dom.mjs                  # 轻量 DOM/SVG 构建、带行号编辑器与自定义下拉框
│   ├── modals.mjs               # 抽屉、四标签添加、快速配置、原生编辑与 OAuth 弹窗
│   ├── tabs/                    # 5 个核心模块视图（servers / targets / gateway / autosync / project-backups）
│   └── style.css                # 统一主题样式（浅色 / 深色与窄屏适配）
├── backend/
│   ├── index.mjs                # 单实例 Node 后端入口 (activate) 与全部 RPC
│   ├── adapters.mjs             # 24 个内置 AI + 自定义目标 + 项目级格式适配器
│   ├── gateway-core.mjs         # 多协议网关、三种路由、目录缓存与 Code 调用调度
│   ├── gateway-client.mjs       # 独立守护进程管理客户端
│   ├── code-mode-runner.mjs     # 受限 Node/VM 执行器与桥接 RPC
│   ├── gateway-output.mjs       # 结果压缩、溢出读取与串行索引清理
│   ├── file-io.mjs              # 配置、状态与缓存共用的原子文件写入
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
