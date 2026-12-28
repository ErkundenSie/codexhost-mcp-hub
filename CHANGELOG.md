# 更新日志 (Changelog)

本项目记录每个正式版本的主要新增功能、优化与问题修复。

## [Unreleased]

## [v2.10.3] - 2026-12-28

### ✨ Code Mode 超时、签名与结果压缩优化
- **Code Mode 执行超时扩展至 300 秒档位**：在保持默认 `30s` 不变的前提下，将允许范围扩展为 `5–300s`，网关配置抽屉新增 `300s` 预设并同步更新双语 README；`code_execute` 工具 Schema 暴露实时超时上限，并在 `sleep()` 触发截断时给出清晰的上限提示。
- **紧凑参数签名、返回类型与错误提示增强**：在字符预算紧张时优先保留必填参数与必填输出字段，采用 O(N log N) 降级策略先将冗长类型退化为 `unknown` 而不丢弃字段名，避免在全部紧凑字段可容纳时误留省略标记；修复 `invalid parameter` / `missing` / ``Pass `field` `` 错误提示匹配，改用有界 O(N) 词元提取并支持单字符参数名；按服务过滤 `code_search_tools` / `hub_search_tools` 时精简冗余字段，并在 `code_execute` 说明中强化 `return r.json ?? r.text` 指引。
- **按预算比例保留 JSON 压缩与全预算合法 JSON 兜底**：大结果压缩按字符预算比例动态保留长字符串字段；收紧所有预算档位（含 22 字符以下极小预算及多文本块空间回收）的 JSON 兜底逻辑，确保输出严格不超过预算且始终可被 `JSON.parse()` 合法解析。

### 🛡️ HTTP 上游会话与断连恢复加固
- **严格收口 HTTP 400 会话识别**：仅对去除标准包装后完整锚定的 MCP 传输层 `mcp-session-id` / `No valid session ID provided` 拒绝响应执行自动恢复，先拦截应用层/参数/配置类 400 错误并禁止对写操作在歧义 400 下重放，同时保留标准 HTTP 404 会话过期恢复。
- **并发会话代际对齐与安全重放校验**：为 `HttpUpstreamWorker` 引入单调会话代际（`sessionGeneration`），在异步 `resolveAuthHeaders` / 构建请求头前后校验已初始化状态与代际一致性，防止并发延迟失败清空新会话或发出未初始化请求；自动断连重试严格要求缓存目录未过期且满足 `readOnlyHint: true` 且 `destructiveHint !== true`，并显式排除 JSON-RPC 应用错误、HTTP 状态错误与取消错误。
- **回归测试扩展**：自动化回归测试扩展至 **351 项全部通过**。

## [v2.10.2] - 2026-12-23

### ✨ Code Mode、搜索与协议体验升级
- **分服务描述字符预算与四档自适应降级**：`perServerCodeMode` 新增可配置描述字符预算（默认 `4,000` 字符，对齐 Claude Code `4,096` 截断线；UI 预设 `2K / 4K / 8K / 16K`，配置支持 `1,024–16,384`），按 `签名+短描述 → 纯紧凑签名 → 全量工具名 → 前缀分组计数` 四档降级，并优先附带 `outputSchema` 紧凑返回类型而不挤占输入签名。
- **按服务粒度 Code 覆盖 / 豁免**：支持在「缓存工具列表」抽屉按单个托管服务随时切换 Code 包装或豁免直通（`gateway.perServerCodeOverrides`），同步联动服务列表路由提示与删除清理。
- **代码规范化、零依赖 TS 剥离与原生多模态透传**：`code_execute` 自动剥离 Markdown 围栏与 `export default`、自动调用独立 `async () => {}` 函数与裸单表达式，并在 Node 22.13+/24+ 下零依赖自动剥离 TypeScript 类型注解；新增 `await sleep(ms)`、`returnContent(r.content)` 原生多模态（`image`/`audio`/`resource`/`resource_link`）透传与 MCP `2025-06-18` 严格内容块校验（VM / runner / gateway 三层同源）。
- **高召回搜索与 `initialize` 协议引导**：`code_search_tools` / `hub_search_tools` 默认上限调整为 20，新增 `brief` / `detailed` / `full` 三档详细度、命中 ≤ 3 自动展开 4,000 字符完整描述、`tools: [...]` 批量精确查名、英文词干与 IDF 权重排序、`outputSchema` 返回签名与截断提示；`initialize` 声明 `tools.listChanged: true` 并返回分模式 `instructions`（冷启动分服务在受限超时内透传上游 `instructions`，已有缓存继续保持 0 spawn）；`code_execute` 报错附带拼写建议或紧凑签名提示。

### 🛡️ 沙箱隔离加固、文档重构与测试
- **VM-realm 隔离与 Web API 兼容加固**：将 `URL`、`URLSearchParams`、`TextEncoder`、`TextDecoder`、`structuredClone` 全部收口至 VM-realm 包装与 no-throw 宿主桥接边界，封堵宿主构造函数与宿主异常泄露，并补齐流式 UTF-8 解码、自有 `__proto__` 数据保留、共享引用、USVString、Symbol 校验与实时迭代等原生一致行为。
- **双语 README 与全套最新预览图**：按主流开源规范重构中英文双语文档（`README.md` 英文 + `README.zh-CN.md` 简体中文互跳），刷新全部 10 张 1280×984 真实界面预览图并同步更新 `manifest.json` 双语介绍。
- **稳定性与回归覆盖**：稳定文件监听 CI 时序测试，自动化测试扩展至 **334 项**（含多模态、沙箱对抗与原生差分测试）。

## [v2.10.1] - 2026-12-23

### 问题修复
- 修复网关托管模式下 `servers/probe` 与 `gateway/probe-upstream` 未限制探测超时，导致单个慢服务触发 CodexHost 10 秒 IPC 硬超时并强杀后端进程（`Backend exited (1)`）的问题。
- `probeUpstreamTools` 支持显式 `timeoutMs` 预算（含并发复用 `probeInFlight` 场景、启动初始化与目录持久化等待）及 `deferSleep` 异步回收；后端 IPC 探测默认限制为 6.5 秒（最大 7 秒），避免 `sleepAfterProbe` 同步等待 `taskkill` 拖超宿主超时线。
- `gatewayClient.probeUpstream` 与 `/admin/probe` 透传超时与 `deferSleep` 参数，守护进程模式保持一致。
- 为 `servers/probe` 与 `gateway/probe-upstream` IPC 入口补充结构化错误返回，并在网关页同步检查 `res.ok === false`，避免真实错误被宿主屏蔽为 `Extension backend could not complete the call`。

## [v2.10.0] - 2026-12-23

### 新功能与会话可靠性
- 新增可选 Per-Server Code Mode：保留服务入口与名称，单服务 `tools.*` 编排、小目录内联签名、大目录搜索，保留 prompts/resources。
- 分服务 Code 包装与共享 `/mcp/code` 共存入口互斥，统一 UI、持久配置及后端行为。
- 令牌与入口/目标范围不变时，已签发会话支持跨重启自愈；稳定文件监听回归测试。

### 审查修复与质量保障
- 修复结果压缩丢失 JSON 自有 `__proto__` 字段，保留原始数据语义。
- 修复极小文本预算及多文本块省略提示导致的字符预算超限，补充不变性、非文本保留及节省统计回归测试。
- 同步 manifest 中英文介绍、README 与双语界面，明确分服务包装的签名预算、互斥规则、会话恢复条件及非 OS 安全沙箱边界。
- Release workflow 使用全量 `test/*.test.mjs` 自动发现测试，并在打包前校验 tag 与 manifest 版本一致。

## [v2.9.0] - 2026-12-22

相较于 v2.8.3，本次主要扩展本地网关能力，减少重复进程与工具调用的上下文占用。

### ✨ 网关与工具调用
- **HTTP / SSE 服务也可托管**：在共享本地 `stdio` 进程之外，新增远程 Streamable HTTP 与 Legacy SSE 代理，统一使用本地网关入口接入 AI；远程服务不占用本地上游子进程。
- **新增 Code Mode 与双入口共存**：AI 通过 `code_search_tools` 查找工具，再用 `code_execute` 执行短 JavaScript，编排多个 MCP 并在本地过滤结果；支持单独使用 Code Mode，或保留分服务 / 统一入口并同时开放 Code 入口。
- **统一入口可选工具按需加载**：通过搜索、描述和调用三个元工具按需发现工具，减少一次性加载全部工具定义；该选项与 Code Mode 独立，默认关闭。
- **长结果自动压缩与原文回读**：可选 16K / 32K / 64K 字符预算，在最终返回 AI 前压缩大结果，并通过 `hub_read_overflow` 搜索或分页读取本地保留内容；Code Mode 同样支持跨轮回读，界面分别统计脚本过滤与压缩的估算节省量。
- **工具发现与缓存增强**：支持多关键词、驼峰名称和参数搜索，返回紧凑 TypeScript 参数签名；补齐 24 小时缓存过期、入口文件变化检测、调用错误后的刷新与探测恢复。

### 🛠️ 授权、执行与配置可靠性
- **远程托管支持 OAuth 按需续期**：网关调用前获取对应账户的有效令牌；独立命令行网关在 CodexHost 退出后仍可按请求刷新。续期依赖服务端提供有效刷新令牌，手动填写的认证头保持原有管理方式。
- **Code Mode 执行保护与诊断**：增加可选只读保护、并发与超时限制、会话取消和断连清理；运行中重新检查已应用的服务范围，令牌轮换或关闭模式时终止已有执行。返回逐步执行状态，明确区分失败、取消和结果未确认，不自动重放结果未知的写入；运行时支持时启用 Node Permission Model，`node:vm` 不等同于 OS 级安全隔离。
- **配置迁移与进程回收更稳健**：端口、令牌等变更失败时回滚已写入的 AI 配置，并保护并发外部编辑；修复托管新增 / 编辑 / 删除的配置联动、远程连接与预热执行器回收、缓存索引并发写入及页面卸载后的异步更新。

### 🎨 界面与文档
- 统一下拉交互，修复抽屉闪烁、文字裁切和混合缩放屏幕下的按钮对齐，收紧配置间距；README 补齐路由选择、授权续期、兼容性与执行边界说明。

### 📌 升级说明与验证
- 保留已保存的路由模式和授权记录；新配置仍默认分服务，Code Mode、工具按需加载及结果压缩需按需开启。AI 客户端需支持 Streamable HTTP 与 Bearer 认证；Code Mode 调用不稳定时可切回分服务。
- 自动化回归测试扩展至 **302 项**，覆盖多协议托管、Code Mode、结果压缩、配置回滚、缓存并发及换屏重新对齐。

## [v2.8.3] - 2026-12-19

### 🎨 按钮排版与视觉居中精修
- **修复 Windows 下按钮文字垂直偏下问题（`page/style.css`、`web/style.css`）**：为 `.mh-btn`、`.mh-gw-btn` 及其文本子元素补充 `text-box: trim-both cap alphabetic`，消除微软雅黑在 `line-height: 1` 下的文字下沉偏差，使图标与中英文文字严格垂直居中。
- **统一中英文混排按钮字重**：将 `.mh-btn`、`.mh-header-actions .mh-btn` 与 `.mh-gw-btn` 统一为 `font-weight: 400`，避免 Windows 下 `Segoe UI`（英文如 `MCP`）与 `Microsoft YaHei`（中文）字重不一致。

## [v2.8.2] - 2026-12-19

### 🛠️ 多配置分组「更多」菜单修复
- **隔离分组父行与首条子配置的菜单状态（`page/tabs/servers.mjs`）**：修复展开多配置 MCP 分组后，点击第一条子配置（或父分组行）的「更多（`···`）」按钮时因共享首条子配置 `id` 导致两份下拉菜单同时展开并重叠的问题；同步修正子行按钮 `aria-label` 与父分组行 `.is-checked` 选中高亮逻辑（仅在全部子配置均选中时高亮）。
- 新增对应回归测试，全套自动化测试扩展至 **231 项全部通过**。

## [v2.8.1] - 2026-12-19

### 🛠️ 本地网关、后台任务与配置解析稳定性修复
- **本地网关进程生命周期加固（`backend/gateway-core.mjs`）**：修复探测工具失败时未回收专为探测冷启动的上游子进程的问题；同时避免覆盖启动失败状态（`error` / `lastError`），并消除与并发启动/在途调用之间的竞态休眠。
- **OAuth 自动刷新容错与销毁守卫（`backend/oauth.mjs`、`page/index.mjs`）**：捕获自动刷新读盘失败异常以防止未处理 Promise 拒绝，补充 `dispose()` 后的异步刷新与定时器重启守卫；`startOAuthLogin` 在页面已卸载或信号已中止时不再弹出浏览器窗口。
- **配置编辑、JSONC 与特殊键名修复（`backend/config-edit.mjs`、`backend/adapters.mjs`、`backend/index.mjs`、`backend/target-paths.mjs`）**：
  - `diffConfigServers` 与 `planConfigEditTarget` 仅读取自有属性，防止 `constructor` / `toString` / `__proto__` 等特殊 MCP 名称误命中原型属性；
  - JSONC 块注释改为空白替换，防止删除块注释后将相邻 token 错误拼接；
  - 统一原生配置编辑、Auto-Sync 与导入的同名变体自动别名逻辑，引入幂等 `normalizeServerAlias` 严格约束 64 字符上限、去首尾空白并避免截断碰撞，且为无别名旧卡回填唯一别名；
  - 删除自定义 AI 目标时同步清理 `gatewayMembersByTarget` 残留映射；`~` 路径展开改用回调避免 `$` 替换模式误展开。
- **HTTP 探测请求头合并修复（`backend/probe.mjs`）**：改用 `Headers` 大小写不敏感构建与复用请求头，避免不同大小写 `Authorization` / `Content-Type` 重复拼接导致鉴权或 SSE 回退失败。
- **界面交互与元数据修复（`page/index.mjs`、`page/modals.mjs`、`page/tabs/gateway.mjs`、`page/tabs/targets.mjs`、`manifest.json`）**：
  - 修复切换标签页及关闭/切换网关配置抽屉时中文输入法组合态（IME）残留导致轮询与筛选停滞的问题；
  - 原生配置编辑器弹窗补判 `supportsJsonc` 显示为 `JSONC`；AI 配置页关闭 MCP 时排除已停用目标；
  - 限制 `manifest.json` 预览图为 4 张并统一头部按钮字重。

### ✅ 测试与 CI 矩阵加固
- 修复 Windows 短路径（`RUNNER~1`）命令引号测试与 Linux 下全局定时器 mock 干扰 HTTP 连接池句柄的问题，新增 18 项回归用例，全套自动化测试扩展至 **230 项全部通过**（Windows / Ubuntu × Node 22 / 24）。

## [v2.8.0] - 2026-12-19

### ✨ 本地 MCP 网关（多 AI 共用本地 stdio 进程）
- **单实例回环 Streamable HTTP 网关**：在插件新增第 5 个核心模块「本地网关」（`backend/gateway-core.mjs` / `backend/gateway-client.mjs` / `scripts/gateway-daemon.mjs`），托管选中的本地 `stdio` MCP 让多个 AI 共用同一服务进程，显著减少重复启动与内存占用；仅监听 `127.0.0.1` 并强制校验 Bearer 令牌与 `Host` / `Origin` 白名单。
- **按需拉起与闲置休眠**：支持首次调用自动冷启动、闲置自动休眠（默认 15 分钟，可在配置中调整为 5 分 / 15 分 / 30 分 / 1 小时 / 不休眠）、全部休眠与单服务即时托管/直连切换（自动备份并更新对应 AI 原生配置，修改托管 MCP 时自动同步刷新上游进程）。
- **双运行模式与双路由模式**：支持「内置自动启动（推荐）/ 独立命令行守护进程」（关闭 CodexHost 后仍可持续服务，跨平台安全拼接 PowerShell / POSIX 启动命令），以及「分服务独立端点（`/mcp/{slug}`）/ 统一单入口（`/mcp`）」路由。
- **V2 极简工作台与右侧抽屉体验**：
  - 顶部 4 列实时遥测展示活跃子进程、上游进程内存、本机监听地址（点击复制）与自动休眠快捷入口；
  - 本地服务托管表采用两行式表头（`已托管 N / M` 摘要 + `全部 / 运行中 / 休眠中 / 未托管` 4 态筛选、`全部托管 / 全部直连 / 刷新`），并统一对齐 `[休眠] [探测]` 操作列；
  - 右侧滑出「运行配置」抽屉采用草稿态「取消 / 保存」提交，支持 Bearer 令牌查看/复制与内联红色二次确认轮换；
  - 点击任意已托管服务的「N 个工具」滑出「缓存工具清单」抽屉，支持中英文 IME 友好的实时搜索、工具名一键复制（统一入口自动带前缀）与「重新探测」即时刷新。

### 📖 文档、插件市场预览与测试覆盖
- **精简并刷新 5 张核心界面预览图**：按最新 5-Tab 界面重绘 5 张核心模块截图，扩展 `manifest.json` 市场预览至 5 张并补齐本地网关双语介绍；按主流开源项目规范精简重构 `README.md`（首图 + 2×2 预览网格 + 折叠进阶规则）。
- **回归测试与 CI 扩展**：新增 `test/gateway.test.mjs` 与 `test/gateway-v2.test.mjs` 并纳入 GitHub Actions 测试与发版工作流，全套自动化测试扩展至 **212 项全部通过**。

## [v2.7.8] - 2026-12-18

### ✨ DeepSeek Harness 默认懒加载配置开关
- 在「AI 配置」页为 **DeepSeek Desktop / DeepSeek Web** 新增「默认按需懒加载（`toolLoading: on-demand`）」独立开关（默认开启，按目标独立持久化）。
- 新增或同步至 DeepSeek Harness 时，自动为未显式指定加载方式的 MCP 写入 `toolLoading: on-demand`（兼容 DSH `0.3.0+`），并完整保留单条 MCP 已有的 `toolLoading` 显式配置（如 `eager`）。

### 🛠️ YAML 解析、AI 配置状态与自动同步修复
- **DeepSeek Harness / Hermes YAML**：修复双引号长字符串按 80 列折行时行尾反斜杠续行（`\`）被误插空格的问题，正确区分奇偶反斜杠、保留空行折行，修复续行内 `#` 注释与引号内锚点误判以及 YAML 转义解码问题；写入内容保持在文档结束标记 `...` 之前，无实际变更时不重写文件。
- **AI 配置与 RPC 状态一致性**：修复异步旧响应覆盖最新页面状态，以及后端快照与 revision 修订号不一致的问题。
- **自动同步与文件监听**：修复切换配置路径后旧文件监听状态残留、写入期间外部编辑可能被漏检，以及插件设置变更在部分 RPC 路径下未持久化的问题。
- 补充 11 项回归测试，全套自动化测试扩展至 **179 项全部通过**。

## [v2.7.7] - 2026-12-15

### 🛡️ 审查修复与数据保护
- 修复特殊 MCP 键名（如 `constructor`、`toString`、`__proto__`）在解析、同步、项目导出和归属记录中被漏写或误读的问题；TOML / YAML 与环境变量字典显式写入自有属性，防止配置解析修改共享原型。
- 恢复历史备份前先保留当前文件，备份失败时中止覆盖；恢复后刷新备份列表，支持恢复到操作前的内容。所选历史内容在清理前先读取，避免保留配额清理导致恢复失败。
- 高频备份使用单调递增时间排序并扩展随机标识，避免同一时钟刻度下最新备份被提前清理。
- 切换项目目录时清除旧扫描和写入结果，避免显示另一项目的状态；中文输入法组合期间不替换目录输入框。
- 修正文档中「仅发现配置」默认参与管理规则的过时描述，与现有实现和测试保持一致；保留显式关闭与路径确认保护。

### ✨ 项目与备份对齐 Figma V2
- 项目目录增加可见标签，「应用」改为「写入」并移至格式选择区；保留扫描、格式选择、写入错误和恢复确认逻辑。
- 备份历史按 AI / 配置文件、备份时间、大小和操作分列，默认每页 8 条，支持按 AI 筛选、分页与完整路径悬浮 / 键盘聚焦提示。
- 对齐 64px 标题区、48px 备份行和 16px 模块间距，补齐窄面板、深色和英文样式；短说明保留句内标点并省略末尾句号。
- 备份配额改为每个配置文件独立保留最近 20 份，不同 AI 和不同项目互不挤占；规范化 Windows 路径避免大小写或分隔符差异重复计算。
- 补齐英文操作列宽、备份行垂直居中、筛选箭头与选中态、分页配色和路径提示避让；更新 CI 与开发文档，不迁移现有 AI 配置。

### 📖 文档与预览
- 按最新 Figma 稿和源码重绘 7 张演示数据截图，补充四模块导航、项目写入、分页筛选与备份恢复说明，移除旧版界面描述。

### 🛠️ 配置隔离与状态一致性修复
- 自动同步不再仅凭同名复用另一账户的配置；未导入的不同配置独立为变体，更新及删除时保留其他 AI 中未托管的不同账户配置。
- 自定义 AI 修改配置路径后，读取、编辑和监听切换至新文件，并解除旧文件归属，不自动迁移或覆盖两边内容；拒绝相对路径。
- TOML 基本字符串和引号键拒绝非法转义及无效 Unicode 标量，支持合法 Unicode 转义与多行续行；非法编辑草稿在备份、写入前被拦截。
- 统一持久化状态的版本通知入口，修复多个插件界面间新增、删除、启停等变更未刷新；保存失败不发布新版本号。
- 相对同步时间随心跳局部更新，无需额外读取概览，不替换输入框或重绘页面。
- 新增隔离回归测试，并加入提交 / PR 的 Windows、Linux × Node.js 22、24 测试矩阵；保留现有发版流程，纳入新增测试。

## [v2.7.6] - 2026-12-12

### ✨ AI 配置页主从重构与界面精修
- **左右主从布局（Master-Detail）**：重构 AI 配置页为 `256px` 左侧客户端导航栏 + 右侧等高自适应详情工作区；左侧统一滚动展示已检测客户端与默认展开的淡色「未检测到的客户端」分组（隐藏多余竖向滚动条保持滚轮流畅），窄屏（`<= 760px`）自动折叠回顶部横向切换。
- **画布层次与卡片去噪**：浅色模式画布升级为 `#f6f8fb` 衬托纯白卡片；将「配置路径」收拢进详情头部单行轻量条，去掉灰色全宽分隔带与冗余底部提示；MCP 开关卡片改为自适应多列网格（启用态浅蓝高亮、长名称完整显示），预览区「编辑」按钮降噪为柔和浅蓝强调态，突出全局主按钮焦点。
- **原生配置只读预览升级**：MCP 下方新增当前 AI 真实原生配置文件只读预览（调用 `targets/read-raw`，支持 JSON/JSONC/TOML/YAML，含复制、「编辑」及异步竞态/卸载保护）；改为逐行网格渲染与自动软换行，彻底消除底部横向滚动条并确保行号与代码严格对齐。
- **精简插件设置**：移除 `manifest.json` 中冗余的 WorkBuddy/CodeBuddy 目录输入框，统一通过 AI 配置页「修改路径」管理（保留环境变量与旧配置兼容）。

### 🔍 三端本机 AI 识别与同步优化
- **覆盖桌面端与多盘符安装**：在 [backend/detection.mjs](backend/detection.mjs) 中补齐与 CLI 共用配置的桌面客户端识别——Windows 商店 MSIX（Codex、Claude Desktop）、Windows 自定义盘符安装（通过开始菜单 `.lnk` 只读解析 + 真实文件校验，自动发现 `D:\WorkBuddy`、`D:\ VS Code` 等任意目录，并加入 `cacheMs` 级目录缓存去重）、macOS `.app` 大小写/Tauri 二进制与 `fnm`/`pnpm`/`mise`/`asdf`/`cargo`，以及 Linux Snap、Linuxbrew、`/usr/share/<app>`。
- **仅发现配置默认参与同步**：将程序入口识别与配置文件发现分离，保留「已发现程序 / 仅发现配置 / 手动指定 / 安装状态未确认 / 未检测到程序」准确状态展示；「仅发现配置」目标默认开启「参与 MCP 统一管理」方便便携版与自定义安装开箱即用，同时永久记住用户的手动关闭选择。
- **WorkBuddy / CodeBuddy 有效路径与单 AI 隔离写入**：WorkBuddy 路径按明确路径/运行目录与候选顺序解析并在切换路径或共享文件时暂停写入防误覆盖；单 AI MCP 开关通过 `servers/apply-single` 按目标隔离写入，不顺带改写其他 AI 待处理变更。

## [v2.7.5] - 2026-12-09

### ✨ CodexHost 侧边栏主面板入口与界面精修
- **原生侧边栏入口（`web/`）**：支持直接挂载到 CodexHost 左侧导航栏（显示 `MCP 中心` / `MCP Hub`），采用与宿主风格一致的 `1.25px` 镂空线框插头图标，并支持主面板顶部留白适配与实时浅/深色主题、语言同步。
- **弹窗关闭按钮与双模样式优化**：将居中弹窗右上角关闭按钮升级为无边框 ghost 图标按钮（`18×18`、`stroke-width: 2`），修复已选及深色模式 AI 瓦片的 hover 视觉表现。

### 🛠️ 后端稳定性、OAuth 安全与配置解析加固
- **消除 OAuth 刷新重入死锁**：`oauthApplyHeader` 在进入串行队列前先完成令牌刷新，`buildOverview` 区分外部与持锁内部调用，杜绝并发刷新/概览保存竞态。
- **防止状态文件误清空**：`HubStore.load()` 与 `OAuthManager._loadTokens()` 增加瞬态文件锁退避重试，仅在文件不存在或为空时回退空态，避免临时锁或损坏文件被静默覆盖为空；收紧状态与备份文件权限至 `0o600`。
- **OAuth 回调与中断清理加固**：回调接口先验证 `state` 再处理 `?error=`，防止本地伪造请求终止登录；`cancelLogin()` / `dispose()` 通过 `AbortController` 即时中止发现/DCR 请求并释放临时 loopback 端口。
- **同步与多格式解析器修复**：
  - `batchApplyTargets` 在写入成功后再提交 `server.targets` 变更；Auto-Sync `mass-wipe-guard` 熔断时保留原有基线；新建/克隆卡片通过 `allowOverwrite: false` 防止静默覆盖同名同别名服务。
  - `zcode-json` 首次写入自动迁移旧 `mcpServers`；`hermes-yaml` 兼容 PyYAML 零缩进顶级序列并保留缩进注释；`dsh-yaml` 为 ISO 日期、十六进制/八进制及非 `!!js` 标签加引号；`toml` 支持 `"""` / `'''` 多行字符串解析。

### 🧭 前端生命周期与交互细节修复
- 修复 CH Web 浅/深色主题优先级（支持 `data-ds-dark-theme="false"`、显式 `light` 与 `only light/dark`）、已 abort 渲染早退、幂等清理与 `<nav>` 精准监听。
- `mount()` 支持安全卸载（仅移除自身根节点）、暴露 `ctx.refreshOverview` 修复 Auto-Sync 失败回滚、集中管理 Toast 定时器、`brandIcon()` 生成唯一渐变 ID 避免双实例冲突。
- 全局快捷键屏蔽中文输入法组合态（`isComposing`）误关弹窗；OAuth 轮询与连通探测不覆盖正在编辑的弹窗；`AI 配置` 页按 `strict-id` 名称去重并禁用未安装客户端开关（共 **100 项自动化测试**全部通过）。

---

## [v2.7.4] - 2026-12-08

### 🛠️ Codex TOML 重复键修复
- **修复 Codex `config.toml` 受管子表键泄漏导致 `duplicate key` 的严重问题**：修复 `updateCodexToml()` 在更新含 `[mcp_servers.<name>.http_headers]` 或 `[mcp_servers.<name>.env]` 的 MCP 服务时未区分主表与受管子表，将子表中的 `Authorization` / 环境变量等键误判为扩展字段并复制回 `[mcp_servers.<name>]` 主表的问题（如 Notion OAuth 令牌连续刷新两次后产生重复 `Authorization` 导致 Codex 无法启动）。
- **增强写回校验与自愈能力**：对每个生成的 Codex MCP 表块逐块执行严格 TOML 校验（`strict: true`），并对历史已存在的重复根级扩展键按 key path 去重，同时继续完整保留 `startup_timeout_sec` 等扩展字段与未知子表。

### ✨ 同步目标状态可视化升级
- **区分待新增 / 待更新 / 待移除 AI 状态**：在「管理已同步 AI」弹窗与 MCP 列表同步列中以独立色彩徽章和实时计数清晰区分「已生效 / 待新增 / 待更新 / 待移除」状态，并支持直接点击待处理计数打开管理弹窗（包含 95 项自动化测试全部通过）。

---

## [v2.7.3] - 2026-12-07

### 🎨 品牌图标更新与全新构建发布
- **钴蓝轨道同步环品牌图标**：更新 `brandIcon()` 矢量图标与 `256×256` 透明圆角抗锯齿 `assets/icon.png` 为钴蓝轨道同步环方案，并以独立版本号发布全新安装包（避免市场索引与 `v2.7.2` 校验值不一致）。
- 包含 `v2.7.2` 的全部优化：非阻塞 `activate()` 启动、顶部居中 Toast 防遮挡、顶部栏精修、AI 配置整卡切换与全套布局/交互/可访问性升级（93 项自动化测试通过）。

---

## [v2.7.2] - 2026-12-07

### ⚡ 启动性能与后台稳定性修复
- **非阻塞插件激活**：修复 `activate()` 在宿主启动阶段同步等待 `initAutoSync()` 扫描磁盘与设置读取导致的 `Backend activate timed out`（5 秒超时）问题；所有 RPC 处理器现改为立即注册，`initAutoSync()` 延后异步初始化，并补充 `disposed` 生命周期守卫、并发串行化与启动瞬态异常自动重试。

### ✨ 视觉体系、图标与顶部排版精修
- **全新钴蓝轨道同步环品牌图标**：重绘 `brandIcon()` 矢量图标并重新导出 `256×256` 透明圆角真抗锯齿 `assets/icon.png`，使宿主标签栏、插件标题栏与页头品牌标识高度统一；同步统一全站线性图标描边粗细（`1.8`）。
- **视觉令牌与双模质感升级**：统一 Slate + Cobalt Blue 语义变量（阴影、焦环、开关轨道、遮罩层与边框），优化深色抽屉/弹窗对比度并移除抽屉程序聚焦误显的左边框，为数字计数/时间/协议标签补齐 `tabular-nums` 与等宽排版。
- **顶部栏像素精修**：优化页头主次按钮尺寸（`13px` / `14px` 图标 / `10px` 间距）、Logo 与双行标题行高对齐、导航栏未选中 Tab 字重层级与压底指示线，并将右侧「● 自动同步」状态胶囊升级为可点击直达「自动同步」页。
- **Toast 防遮挡定位**：将 Toast 浮层由右下角调整为顶部居中轻柔滑入，彻底解决遮挡右侧抽屉底部操作按钮及 AI 配置页底部按钮的问题。

### 🧭 布局与组件交互优化
- **AI 配置 MCP 卡片增强**：受管 MCP 卡片支持整卡点击快速切换（未托管卡片保持只读），开启态采用浅钴蓝高亮、关闭态标题降权，开关状态一目了然。
- **行内键盘快捷操作与自动聚焦**：AI 配置文件路径编辑器点击「修改路径」自动聚焦末尾并支持 `Enter` 保存 / `Escape` 取消；「项目与备份」目录输入框支持 `Enter` 直接触发扫描。
- **表单防误关与内联报错**：原生配置编辑器存在未保存修改时忽略遮罩层误点关闭；「编辑 MCP」抽屉补充 `role="alert"` 内联错误横幅，失败时保留已填内容并在修改后自动清除。
- **可访问性与多端细节**：补充 Toast `aria-live` 实时区域与弹窗关闭后焦点自动回退；多账号展开列表末行树状线精准收口（`└─`）；「自动同步 · 同步范围」改用真实 DOM 标题栏；优化移动端（`<= 768px`）右上角开关与 `···` 触控热区，实测横向溢出 `0px`。
- **自动化测试**：补充激活非阻塞与全套前端交互/可访问性回归测试，共 **93 项自动化测试**全部通过。

---

## [v2.7.1] - 2026-12-06

### 🛠️ 稳定性、配置安全与交互体验全面加固
- **编辑保存与抽屉交互修复**：
  - 修复「编辑 MCP」普通编辑点击「保存」时因 `managed` 作用域错误导致的 `managed is not defined` 失败；
  - 支持点击右侧抽屉外空白遮罩直接关闭「编辑 MCP」与「测试结果」抽屉，并防输入框划选拖出误关；
  - 为普通保存、JSON/目标导入、删除与恢复弹窗补齐 `busy` 防重入锁，并在异步完成时校验 `state.modal === m`，防止旧请求关闭新打开的弹窗。
- **归属权与内置 MCP 保护加固**：
  - 批量移除改为严格校验目标当前归属权，不再误删同名另一账户在其他 AI 下的配置；
  - 在应用单个、批量应用、全量同步与自动同步写入入口全面禁止覆盖所属 AI 的内置 MCP（如 Codex `node_repl`）。
- **TOML / YAML / JSON 配置保真与写入安全**：
  - 修复 Codex TOML 局部更新将多行字符串内示例表头误判为真实节区的问题，并在更新时完整保留非 transport 扩展字段（如 `startup_timeout_sec`、`enabled_tools`）与未知子表；落盘前复验生成的 TOML；
  - 强化原生编辑器 TOML 严格校验，拦截空值（如 `model =`）与重复 key/表定义；
  - 修复 Copilot 空工具白名单 `tools: []` 被错误扩大为 `["*"]`；
  - JSON 写回按适配器能力保留禁用态（`standard-json` / `antigravity-json` 正确写出禁用标记，不支持原生禁用的格式拒绝静默改写为启用）；
  - Hermes 与 DeepSeek YAML 更新检测到 `mcp_servers` 含未加引号的 YAML anchor/alias（`&` / `*`）时拒绝重写，避免破坏节点类型；
  - 原子写入改为重试瞬态文件锁并保留原文件权限 `mode`，移除可能截断原文件的直接覆写回退。
- **Auto-Sync 与 OAuth 并发竞态修复**：
  - 单个损坏 MCP 条目不再被 Auto-Sync 误判为删除并广播，改由 `invalid-entry` 熔断保护；
  - 文件监听自写抑制窗口升级为内容哈希 + 窗口后复查，避免吞掉 1.8s 内的真实外部编辑；
  - 修复 OAuth 取消/退出/删除时在途 `code exchange` 仍回写令牌的竞态；
  - 修复 Probe 触发 OAuth 令牌续期后未同步更新原生 AI 配置的问题，并为后台轮换写回补齐自动备份；
  - 为 OAuth discovery 与 DCR 流程增加总超时预算，避免串联回退长时间阻塞；
  - 修复 401/403 探测结果被前端优先显示为「已连接」、Auto-Sync 快速连选目标丢失前一次选择，以及项目同步部分失败缺少错误提示与备份刷新的问题。

---

## [v2.7.0] - 2026-12-04

### ✨ 全新冷灰蓝工作台改版（零外部依赖原生 ESM + CSS）
- **视觉体系升级**：全面升级为 Slate 冷灰蓝 + 科技蓝（`#2563EB` / 深色 `#3B82F6`）双模设计语言；页面品牌图标与插件矢量图标 1:1 统一；全站内部滚动容器统一升级为 `6px` 细圆角半透明滚动条；右下角 Toast 升级为卡片式浮层 + 状态光晕点（不再与主按钮撞色）。
- **两层紧凑工作台顶栏**：将「快速配置」与「+ 添加 MCP」收拢至顶部品牌行右侧，移除重复页面大标题；窄屏 `<= 768px` 单行展示 4 个主标签无裁切。
- **MCP 服务紧凑数据表与高效交互**：
  - 顶部统一 `36px` 等高状态分段筛选（`全部` / `需要处理`，0 项时去除虚报警示黄）、淡蓝导入胶囊、搜索框与类型筛选下拉；
  - 表格支持多配置同名聚合展开（居中 SVG 旋转箭头）、勾选批量操作栏（`批量添加` / `批量移除` / `批量测试` / 轻文字 `取消选择`）、176px 紧凑锚点 `···` 菜单；
  - **启用开关与已同步 AI 双向实时联动**：无启用 AI 自动关闭；关闭开关立即写入原生配置并自动备份，无需再点「应用」；点击开启直接弹出 AI 选择框，未选择或取消则自动退回关闭。
- **AI 配置双栏视图与单 AI MCP 实时开关**：
  - 左侧客户端列表移除歧义开关并补充选中态左侧强调条；右侧详情卡内置「当前 MCP」2 列开关卡片（名称 + `stdio`/`HTTP`/`SSE` 协议标签 + 实时 Toggle），支持直接针对单个 AI 启停指定 MCP 并即时生效；
  - 原生配置编辑器带严格对齐的行号列并优化工具栏按钮顺序（`复制` / 格式标签），保存后部分同步失败展示真实结果摘要与独立状态徽章。
- **自动同步与快捷向导重构**：
  - 「快速配置」将「添加到 AI / 从 AI 移除」分段切换移至 Step 2，移除 Step 1 冗余操作按钮；
  - 自动同步「仅指定 MCP」升级为与上方「参与同步的 AI」统一的 2 列实体复选框网格，补齐计数、`全选 / 清空` 与限高细滚动；精简「联动移除」为两行卡片并补齐熔断说明与右对齐「清空日志」。

### 🛠️ 优化与修复
- **手动认证凭据支持直接测试**：自动识别手动填写的 `Authorization` / `x-api-key` 等认证头及 `bearerTokenEnvVar` 环境变量（并在后端 `probeMcpServer` 自动附带环境变量 Bearer 令牌），不再被历史 URL 级 401 缓存误锁为「需登录」；主按钮为「登录」或「应用」时在 `···` 菜单兜底保留「测试连接」。
- **连通测试实时反馈**：点击「测试」立即展示按钮内旋转加载圈与连接状态列「• 测试中」呼吸态，测试完成后右下角 Toast 清晰汇报工具数、本地路径校验或失败/超时原因。
- **质量与回归验证**：保持零外部依赖打包，新增前端、开关联动、单 AI MCP 开关、手动认证探测与多语言回归测试，共 **86 项自动化测试**全部通过。

---

## [v2.6.0] - 2026-12-03

### ✨ 新增功能
- **原生配置编辑与确认同步**：AI 配置页支持直接编辑 JSON/JSONC、TOML 和 YAML，一次修改多个 MCP；保存前校验格式并备份当前文件，保存后选择是否将兼容的 MCP 变更同步到其他 AI。
- **仅保存当前 AI 的配置隔离**：其他 AI 保留原配置；共享配置发生变化时为当前 AI 拆分配置，已有相同配置时直接复用，独占配置原位更新，避免重复堆积。跨 AI 同步保护同名不同账户、内置 MCP 和 Host 回环配置，并检测文件、路径及账户归属变化。
- **VS Code 用户目录变量双向转换**：其他 AI 同步至 VS Code 时，自动将当前用户目录下的 `command`、`args` 和 `cwd` 路径转换为 `${userHome}`；同步至其他 AI 时展开为当前 Host 的用户目录。保留显式变量与目录外路径，避免反向同步重新写入固定用户名。
- **MCP 目录快捷入口**：JSON 导入弹窗可打开官方 MCP Registry 与 MCP.so；中文界面默认跳转 MCP.so 中文页，打开目录时保留当前输入。

### 🛠️ 优化与修复
- **修复 OAuth 托管令牌探测误报 401**：探测时使用令牌存储中的有效凭据，并移除大小写不同的过期 Authorization 头；手动管理的认证头仍保持优先。
- **配置弹窗布局与文案优化**：修复同步确认弹窗 AI 卡片文字溢出，适配深浅色、窄屏和缩放；「复制内容」简化为「复制」，配置数量简化为「X 个 MCP」，AI 配置列表隐藏内置 MCP 提示标签。
- **文档与验证**：补充编辑和同步流程、配置拆分规则、路径变量示例及探测常见问题；新增配置编辑、并发冲突、账户隔离、OAuth 凭据与双向路径同步回归覆盖。

---

## [v2.5.9] - 2026-11-30

### 🛠️ Antigravity 与全非 VS Code 目标安全键名统一
- **修复 Antigravity (`agy`) 含 `/` 名称导致工具无法启用的问题**：Antigravity 按 `mcp/<serverName>/<tool>.json` 存储工具 schema，名称中带 `/` 会被拆分为多层嵌套目录，导致连接正常但全部工具处于未启用状态。现将 `namePolicy: "strict-id"` 统一覆盖至 **Antigravity、Cursor、CodeBuddy、Kimi、WorkBuddy、Qoder / Qoder CN、ZCode、Hermes、DeepSeek Desktop / Web** 及项目级 `.cursor/mcp.json`（除 VS Code 保留商店原名外，全部 23 个其他内置 AI 目标统一自动映射为 `[A-Za-z0-9_-]` 安全键名，并自动迁移清理旧非法键）。

---

## [v2.5.8] - 2026-11-29

### 🛠️ 跨 AI 同步兼容性与 OAuth 错误体验升级
- **严格目标 MCP 名称自动安全映射**：同步至 **Pi**、**Oh My Pi (`omp`)**、**Codex**、**Grok**、**Claude Code / Desktop**、**Copilot CLI**、**OpenCode**、**Gemini CLI**、**Qwen Code**、**Kiro CLI**、**Devin CLI** 及项目级 `.codex/config.toml` / `.mcp.json` / `opencode.json` 时，自动将含 `/` 或 `.` 的 VS Code 商店命名空间 ID（如 `microsoft/playwright-mcp`、`io.github.upstash/context7`）映射为合规键名（`microsoft-playwright-mcp`、`io-github-upstash-context7`），同时在 VS Code 端保留原名与商店元数据；已写入的旧非法键名在下次应用时自动迁移清理，双向自动同步保持关联不重名。
- **VS Code 专用变量兼容与提示**：同步至非 VS Code 目标时自动将 `${userHome}` 展开为本机真实用户目录（`probe.mjs` 探测本地脚本路径时同步展开校验）；对包含 `${input:...}` 的配置在卡片上展示「含 VS Code 变量」提醒标签。
- **SSE 端点自动识别与探测回退**：VS Code 中标注为 `http` 的 `/sse` 地址（如 `http://127.0.0.1:3845/sse`）在同步至支持 SSE 的目标（如 Claude / Cursor / Copilot）时自动写入 `"type": "sse"`，同时尊重不支持旧版 SSE 的目标（Pi / OMP）与 VS Code 原有格式；连通探测遇到 `POST` 返回 `404/405` 时自动回退为 `GET` SSE 握手并安全释放连接。
- **OAuth 结构化错误透传与非 DCR 引导**：`oauth/start`、`oauth/refresh`、`oauth/apply-header` 改为返回结构化错误载荷，不再被 CodexHost IPC 屏蔽为泛化的 `Extension backend could not complete the call`；遇到不支持 RFC 7591 动态客户端注册的服务（如官方 GitHub MCP）时弹出明确引导弹窗并支持一键跳转编辑填写 PAT / 请求头；新增 `bearerTokenEnvVar` 表单校验，防止误填 `KEY=VALUE`。

---

## [v2.5.7] - 2026-11-27

### 🛠️ 稳定性与代码质量全面优化
- **实时自动同步按目标合并写盘**：单次保存多条 MCP 变更时，按目标 AI 合并为**最多 1 次备份 + 1 次原子写盘**，大幅降低磁盘 IO 与重复备份数量。
- **修复自动同步漏传禁用状态**：切换 DeepSeek / Hermes / Codex / OpenCode 中 MCP 的 `enabled: false` 状态时，现可正确同步至其他已选 AI。
- **精确备份恢复回环抑制**：`HubStore` 新增备份元信息读取校验，恢复备份前按精确 `targetId` 抑制监听，彻底消除名称后缀误匹配（如 `my_pi` 与 `pi`）。
- **JSON / JSONC UTF-8 BOM 兼容**：统一剥离 Windows 编辑器常见的 UTF-8 BOM（`\uFEFF`），避免带 BOM 的 JSON / VS Code JSONC 解析报错。
- **Codex / Grok TOML 语法错误熔断**：`parseCodexMcpServers` 新增未闭合节头、引号、多行数组与内联表校验，畸形 TOML 触发自动同步熔断保护。
- **OAuth 并发写锁与防复活保护**：`OAuthManager` 对 `oauth-tokens.json` 全部变更串行加锁，防止多账户并发登录/续期互相覆盖，并防止登出后在途续期写回已注销令牌；同时消除 `buildOverview` 重复查询 OAuth 状态。
- **多账户禁用卡片重启用修复**：在同名多账户中对已禁用卡片点击 AI 格子时，仅保留该卡片自身目标并追加所选 AI，不再误抢同胞账户正在使用的 AI。
- **其他细节加固**：`probe.mjs` 改为从 `manifest.json` 动态读取版本号；前端焦点恢复兼容特殊字符 key 并在 `abort` 时清理全部 OAuth 轮询定时器；新增多项回归测试（共 **36 项测试**全部通过）。

---

## [v2.5.6] - 2026-11-27

### ✨ 新增功能
- **100% 覆盖 CodexHost 全部 20 个 Harness + VS Code（内置 AI 目标增至 24 个）**：
  - **VS Code (`vscode`)**：新增 `vscode-json` 格式（完整支持 JSONC `//`、`/* */` 注释与尾逗号），自动扫描全局 `User/mcp.json`（Windows `%APPDATA%\Code\User\mcp.json` / macOS `~/Library/Application Support/Code/User/mcp.json` / Linux `~/.config/Code/User/mcp.json`）与项目级 `.vscode/mcp.json`；使用官方顶层 `servers` 结构，写入时完整保留 `inputs`、`sandbox` 与单服务的 `gallery`、`version`、`envFile`、`oauth`、`dev` 元数据，并兼容商店含 `/` 名称（如 `io.github.upstash/context7`）。
  - **Oh My Pi (`omp`)**：支持 `~/.omp/agent/mcp.json`（标准 `mcpServers` JSON）。
  - **ZCode (`zcode`)**：新增 `zcode-json` 格式，支持 `~/.zcode/cli/config.json` 嵌套结构 `mcp.servers`（兼容读取回退 `mcpServers`，写入时保留同级 `mcp` 与全局配置）。
  - **Hermes (`hermes`)**：新增零依赖局部更新器 `backend/hermes-yaml.mjs`，支持 `~/.hermes/config.yaml` 的 `mcp_servers` 区块，逐字节保留其他顶层设置、注释以及单服务的 `timeout` / `tools` / `auth` 等扩展字段。
  - **Devin CLI (`devin`)**：支持 Windows `%APPDATA%\devin\mcp_config.json` 与 macOS / Linux `~/.config/devin/mcp_config.json`。
  - **Qoder / Qoder CN 独立拆分**：按 Qoder CLI 官方规范拆分为国际版 **Qoder**（`~/.qoder/settings.json`）与国内版 **Qoder CN**（`~/.qoder-cn/settings.json`），互不串写。

### 🛠️ 优化与修复
- `shared/models.mjs` 的 `normalizeTransport` 新增对 `transport` 字段（如 Devin 的 `"transport": "sse"`）的兼容识别；`normalizeServerName` 放行 `/` 以兼容 VS Code Gallery 命名空间 ID。
- 前端 AI 配置页与原文查看弹窗自动为所有 `*-yaml` 目标（DeepSeek、Hermes）展示 `YAML` 格式标签；项目级同步新增 `.vscode/mcp.json` 选项。
- 新增 VS Code JSONC、Hermes YAML 及 ZCode / OMP / Devin / Qoder / Qoder CN 单元测试与端到端回归测试（共 28 项测试全部通过）。

---

## [v2.5.5] - 2026-11-27

### ✨ 新增功能
- **支持 DeepSeek Desktop 与 DeepSeek Web（`@deepseek-ai/dsh`）**：自动扫描并同步 `~/.dsh/profiles/desktop/cordis.patch.yml` 与 `~/.dsh/profiles/web/cordis.patch.yml`，内置 AI 配置目标增至 **18 个**。
- **零依赖 Cordis YAML 局部更新器（`backend/dsh-yaml.mjs`）**：
  - 按 DeepSeek 官方 `ConfigEditor` / `@deepseek-ai/dsh-mcp-manager` 规范写入 `- id: mcp-manager` (`config.servers.<name>`)，自动完成 `http`/`sse` ↔ `streamable-http` 与 `stdio` 跨格式互转；
  - 兼容读取并就地更新已有的独立 `- insert:` `@deepseek-ai/dsh-mcp-client` 条目（保留 `id` 及 `toolCallTimeoutMs` 等扩展字段），杜绝 `serverName` 重名冲突；
  - 逐字节保留无关 Cordis 插件块（`ui-chat`、`llm-pi-ai`、`!!js` 表达式、注释及其他插件配置）。
- **YAML 生态集成**：支持自动生成/一键恢复 `.yml` 备份文件、AI 配置页与原文查看器展示 `YAML` 格式标签，并接入实时自动同步与 YAML 语法损坏熔断保护。

### 🛠️ 优化与修复
- **OAuth 本地回调端口安全防护**：回环监听自动规避浏览器/Fetch 禁用端口（如 `6000`、`6665–6669`、`10080`），防止浏览器偶发 `ERR_UNSAFE_PORT`。
- **YAML 解析与序列化健壮性加固**：收紧纯标量安全正则（避免 `.inf`/`.nan`/`+`/`-`/`@` 误作无引号标量），并在检测 MCP 块前剥离行内注释。
- **发布流程自动化升级**：新增 `CHANGELOG.md`，GitHub Actions 发布 Release 时自动提取对应版本更新日志写入 Release 正文。
- **文案与测试完善**：修正多 Profile/多客户端目标的表述为「18 个内置 AI 目标」；新增 DeepSeek YAML 单元与跨 AI 端到端回归测试（共 25 项测试全部通过）。

---

## [v2.5.4] - 2026-11-27

### ✨ 新增功能
- **纯 Node 内置 MCP OAuth 2.1 授权（零外部依赖、零子进程）**：支持 RFC 9728 / RFC 8414 / RFC 7591 动态客户端注册与 PKCE S256 浏览器授权、登录前确认弹窗、登录后弹窗选择写入目标 AI，以及后台自动续期并静默回写各家 AI 请求头。
- **同 URL 多账户聚合单卡与令牌隔离**：支持同一远程 MCP URL 下配置多个账号（按卡片 ID 独立隔离令牌与续期），单卡内一键切换不同账号与原生登录方案。
- **一次探测永久缓存（`authHintsByUrl`）**：首次加载/导入自动识别需要鉴权（HTTP 401）的远程 MCP 并持久化缓存，后续打开零重复网络请求。

### 🛠️ 优化与修复
- 插件设置中 `enableAutoSync` 与 `enableBuiltinOAuth` 默认开启；关闭实时监听时保留「自动同步」标签页及历史策略显示。
- 全面重写 `README.md`，清理冗余 i18n 与样式代码，新增 OAuth 并发回调防重入、登出清理请求头与插件市场静态安全扫描测试。

---

## [v2.5.3] - 2026-11-27

### ✨ 新增功能
- Streamable HTTP 连通探测支持在 MCP 卡片内以可折叠面板展示全部 `tools/list` 工具名与描述。

---

## [v2.5.2] - 2026-11-27

### 🛠️ 修复
- 移除 `backend/probe.mjs` 对 `child_process` 的引用，确保通过 CodexHost 官方扩展市场静态安全扫描。

---

## [v2.5.1] - 2026-11-26

### ✨ 新增功能
- 连通探测新增 MCP 工具数量与工具名称预览展示。

---

## [v2.5.0] - 2026-11-26

### ✨ 新增功能
- 新增 GitHub Copilot CLI 专用 `copilot-json` 格式适配（`type: "local"` 及自动保留自定义 `tools` 白名单）。
- 新增「查看配置」原文弹窗、跨重启持久化自动同步日志，以及 `stdio` 参数本地脚本路径校验。
