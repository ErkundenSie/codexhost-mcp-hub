<div align="center">
  <img src="assets/icon.png" alt="MCP Sync Hub" width="84" height="84" />
  <h1>MCP Sync Hub</h1>
  <p>
    <strong>Zero-dependency MCP Control Plane for 24 Local AI Clients — Shared Multi-Protocol Gateway, Code Mode Orchestration, Smart Output Compression &amp; Multi-Account OAuth 2.1</strong>
  </p>
  <p>
    <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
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
    <a href="#-why-mcp-sync-hub">Why MCP Sync Hub</a> ·
    <a href="#-screenshots">Screenshots</a> ·
    <a href="#-installation--quick-start">Quick Start</a> ·
    <a href="#-local-gateway--code-mode">Gateway &amp; Code Mode</a> ·
    <a href="#-supported-ai-clients">24 AI Clients</a> ·
    <a href="#-security-model--boundaries">Security</a> ·
    <a href="#-development--testing">Development</a>
  </p>
</div>

---

**MCP Sync Hub** is a zero-dependency **Model Context Protocol (MCP)** management console and local gateway extension for **CodexHost Desktop & Web**. Built purely on Node.js built-ins, it lets you manage MCP servers across 24 local AI tools from one workbench, share local `stdio` processes, shrink context usage via Code Mode & smart output compression, and keep native config files safely in sync.

![MCP Sync Hub — MCP Services Workbench](assets/preview.png)

> [!NOTE]
> - **Persistent Native Configs**: All configurations are written directly to each AI client's native file (`.toml` / `.json` / `.yml` / `.yaml`). Upgrading or closing CodexHost never wipes them. Direct connections work independently; gateway-backed entries require the local gateway to be running (either built-in with CodexHost or via the standalone CLI daemon).
> - **"Local" Means the Host Machine**: When using the Web panel, config files, upstream processes, and the `127.0.0.1` loopback gateway all live on the machine running CodexHost, not on the browser device.

---

## 🎯 Why MCP Sync Hub?

| Pain Point | How MCP Sync Hub Solves It |
| --- | --- |
| **Fragmented AI configs** (TOML, YAML, JSONC, custom schemas) | Auto-discovers **24 built-in AI targets** + custom JSON targets, with an in-place line-numbered config editor, confirmed sync, live file watching, and 20 per-file backups |
| **Duplicate `stdio` processes eating RAM** | A `127.0.0.1` Streamable HTTP gateway shares **one upstream `stdio` process** across all AIs with on-demand wake-up and idle auto-sleep; remote HTTP/SSE services proxy with zero child processes |
| **Tool schema bloat & oversized responses flooding context** | **Global & Per-Server Code Mode** (4-tier budget fallback, `outputSchema` return types, per-server overrides) + **smart output compression** (16K / 32K / 64K) + scoped overflow retrieval |
| **Remote OAuth logins, expired tokens & multi-account conflicts** | Pure-Node **OAuth 2.1 (PKCE S256)** browser sign-in, strict per-account isolation, and automatic token renewal in both the plugin backend and hosted gateway |

---

## ✨ Key Features

### 🌐 Local Multi-Protocol Gateway & Code Mode
- **Shared Process Pool & Transparent Proxy**: Local `stdio` servers cold-start on demand and auto-sleep when idle (15 min default); remote Streamable HTTP / Legacy SSE services proxy cleanly with on-demand OAuth token renewal. Choose **Built-in Auto-Start** or **Standalone CLI Daemon**.
- **Flexible Routing & Per-Server Overrides**: Supports **Per-server** (`/mcp/<slug>`), **Unified** (`/mcp`, with optional 3-meta-tool lazy loading), and **Code Mode** (`/mcp/code` or coexist entry). Per-server routing supports **Per-Server Code Mode** (`4,000`-char default budget aligned with Claude Code's 4,096 truncation line, 4-tier degradation, `prompts`/`resources` passthrough) plus per-server Code/Direct overrides (`perServerCodeOverrides`) right inside the Cached Tools drawer.
- **LLM-Friendly Execution Engine**: `code_execute` automatically strips Markdown fences and `export default`, invokes standalone `async () => {}` arrow functions and bare expressions, and strips TypeScript type annotations natively on Node 22.13+/24+ (zero deps). Provides `mapLimit`, bounded `sleep(ms)`, `readOverflow`, spec-faithful `structuredClone`, and `returnContent(r.content)` for native multimodal (`image` / `audio` / `resource`) passthrough.
- **High-Recall Discovery & Protocol Guidance**: `code_search_tools` / `hub_search_tools` support camelCase & CJK tokenization, English stemming + IDF ranking, `tools: [...]` batch exact lookup, 3 detail tiers (`brief` / `detailed` / `full`), auto-expanded 4,000-char descriptions when ≤ 3 tools match, and compact `outputSchema` return types. `initialize` advertises `tools.listChanged: true` and returns mode-aware `instructions` (including cold-start upstream `instructions` forwarding).

### 📦 Dual-Layer Output Protection & Overflow Retrieval
- **Layer 1 (In-Script Filtering)**: Code Mode chains multiple calls and filters/aggregates payloads locally before returning a concise summary.
- **Layer 2 (Smart Compression + Spill-to-File)**: Optional 16K / 32K / 64K character budgets progressively trim large JSON while **preserving valid JSON**, preserve head + tail for plain text, and keep non-text multimodal blocks untouched. Full payloads spill to scoped owner-only files (`0600`, latest 20 / 24h TTL) readable via `hub_read_overflow` or in-script `readOverflow`.

### 🔄 24-Client Native Sync, OAuth 2.1 & Automatic Backups
- **Surgical Config Updates**: Preserves TOML/YAML comments, unrelated model settings, DeepSeek Cordis rows, Hermes options, VS Code `inputs` & `${userHome}` portability, Copilot allowlists, and vendor built-in MCPs. Every write creates an automatic backup (20 retained per config file) with one-click restore.
- **Real-Time Auto-Sync**: Parent-directory debounced `fs.watch` (750ms + content-hash self-write suppression) with Bidirectional / Primary-Source modes, action & MCP filters, and mass-wipe / malformed-syntax circuit breakers.
- **Project Export**: Scan any project folder and write 5 standard project-level MCP config formats in one click.

---

## 📸 Screenshots

<table>
  <tr>
    <td width="50%">
      <img src="assets/preview-gateway.png" alt="Local MCP Gateway" />
      <br />
      <strong>Local Gateway</strong>: Live 4-card telemetry (Mode, Saved Tokens, Reuse, Resources), multi-protocol hosting, and per-server Code overrides
    </td>
    <td width="50%">
      <img src="assets/preview-targets.png" alt="AI Targets & Native Preview" />
      <br />
      <strong>AI Targets</strong>: 24 built-in client detection, per-AI toggle cards, path policies, and line-numbered native config editor
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/preview-autosync.png" alt="Real-Time Auto-Sync" />
      <br />
      <strong>Auto-Sync</strong>: Direction, update scope, trigger toggles, per-MCP filtering, circuit breakers, and persistent sync logs
    </td>
    <td width="50%">
      <img src="assets/preview-project.png" alt="Projects & Backups" />
      <br />
      <strong>Projects &amp; Backups</strong>: 5 project-level MCP formats plus per-file backup filtering and one-click restore
    </td>
  </tr>
</table>

> Follows CodexHost light & dark themes automatically with 1:1 English / Simplified Chinese localization ([Figma Design](https://www.figma.com/design/WhIEQuRLPSX9OZtPcsVY05/ai-use?node-id=53-4639)). Rendered with isolated demo data.

---

## 🚀 Installation & Quick Start

> [!TIP]
> This README describes the current repository source. When installing from Releases, check the corresponding version in [CHANGELOG.md](CHANGELOG.md).

### Install

1. **CodexHost Marketplace (Recommended)**: Open CodexHost → **Extensions → Marketplace** → search **`MCP Sync Hub`** and install.
2. **Import from GitHub**: **Extensions → Import → GitHub** → enter `ErkundenSie/codexhost-mcp-hub`.
3. **Import Local `.zip`**: Download `mcp-sync-hub-*.zip` from [Releases](https://github.com/ErkundenSie/codexhost-mcp-hub/releases/latest) → **Extensions → Import → Local .zip**.

### 30-Second Quick Start

| Step | Action |
| --- | --- |
| **1. Add / Import MCPs** | Click **+ Add MCP** — scan local AI configs, paste JSON (with built-in MCP Registry / MCP.so links), or enter `stdio` / `HTTP` / `SSE` details |
| **2. Assign & Sync AIs** | Click **Synced AIs** on any row, or use **Quick Config** to distribute across clients with a live diff preview & auto-backup |
| **3. Enable Local Gateway** *(optional)* | Switch to **Local Gateway**, turn on hosting for chosen services, and open **Settings** to configure routing, sleep policy, Code Mode, and output compression |
| **4. Remote OAuth Sign-In** *(optional)* | Click **Sign in** on authenticated HTTP/SSE servers to complete browser PKCE login; hosted services renew tokens automatically |

---

## 🌐 Local Gateway & Code Mode

### Choosing a Routing Mode

Default port is `18766`; client entries append `?target=<ai>` for target-scoped filtering:

| Mode | Endpoint | Best For | Trade-offs & Tips |
| --- | --- | --- | --- |
| **Per-server (Direct)** | `http://127.0.0.1:18766/mcp/<slug>` | Native tool discovery & per-tool client approval | Best compatibility and 0 search rounds while sharing processes + output compression; optionally enable **Coexist `/mcp/code`** for batch tasks |
| **Per-server + Code Mode** | `http://127.0.0.1:18766/mcp/<slug>` | Named per-server endpoints with single-server JS orchestration | 4,000-char default budget with 4-tier degradation (2K/4K/8K/16K), `prompts`/`resources` passthrough, and per-server Direct exemption in the Tools drawer (mutually exclusive with `/mcp/code`) |
| **Global Code Mode** | `http://127.0.0.1:18766/mcp/code` | Cross-MCP orchestration & minimal context footprint | Exposes `code_search_tools` + `code_execute` (plus `hub_read_overflow` when compression is on); `initialize.instructions` advertises hosted servers upfront |
| **Unified** | `http://127.0.0.1:18766/mcp` | Single AI config entry, optional 3-tool lazy loading | Prefixes tools with `<slug>__`; enable lazy-load to use `hub_search_tools` / `hub_describe_tool` / `hub_call_tool` without JavaScript |

### Code Mode Examples

**1. Cross-MCP parallel aggregation & local filtering (TypeScript + `mapLimit`)**
```ts
// Runs in /mcp/code `code_execute` (TypeScript types & Markdown fences stripped automatically)
interface IssueSummary { id: number; title: string }

const res = await mcp.github.list_issues({ repo: "org/app", state: "open" });
if (res.isError) throw new Error(res.text);

const top = (res.json as IssueSummary[]).slice(0, 5);
return await mapLimit(top, 3, async (item) => {
  const doc = await mcp.notion.search({ query: item.title });
  return { id: item.id, title: item.title, hasDoc: !doc.isError && Boolean(doc.json?.results?.length) };
});
```

**2. Native multimodal passthrough in Per-Server Code Mode (Playwright / Figma screenshots)**
```js
// Runs in /mcp/playwright `code_execute`
await tools.browser_navigate({ url: "https://example.com" });
await sleep(500);
const shot = await tools.browser_take_screenshot({});
// Preserves native MCP image content blocks untouched by text serialization or Layer 2 compression
return returnContent(shot);
```

### Architecture Overview

```mermaid
flowchart TD
    AI["AI Clients (Claude / Codex / Cursor / Antigravity / etc.)"]
    CTRL["Extension Control Plane (backend/index.mjs)\nBuilt-in or standalone daemon via gateway-client"]

    AI -->|"Streamable HTTP + Bearer + ?target"| ENTRY
    CTRL -->|"reconcile · probe · sleep · rotate token"| ENTRY

    subgraph GW["Local Gateway Core (127.0.0.1:port · Built-in or scripts/gateway-daemon.mjs)"]
        ENTRY["1. Ingress, Auth & Catalog Cache (gateway-core.mjs)\nBearer auth · ?target scoping · Signed sessions (mshs1.*) self-heal\ninitialize instructions · 24h SWR refresh · mtime check · error auto-heal"]

        ENTRY --> R_DIRECT["2A. Direct & Unified Routes\n/mcp/slug (original tool names · per-server exemptions)\n/mcp (prefixed / 3-tool lazy load)"]
        ENTRY --> R_CODE["2B. Code Mode Routes\n/mcp/code (cross-server orchestration)\n/mcp/slug (per-server wrap · 2K-16K 4-tier budget · outputSchema)"]

        R_DIRECT --> DISP["3A. Direct Dispatcher\nprompts / resources passthrough"]
        R_CODE --> RUNNER["3B. Code Runner (code-mode-runner.mjs)\nPrewarmed single-use Node child + VM isolation + Permission Model\nnormalizeCode / TS strip · mcp.*/tools.*/mapLimit/sleep/returnContent/readOverflow\nRead-only guard · cancel / disconnect / token-rotate abort"]

        DISP --> POOL_STDIO
        DISP --> POOL_HTTP
        RUNNER --> POOL_STDIO
        RUNNER --> POOL_HTTP

        subgraph POOL["4. Shared Multi-Protocol Pool"]
            POOL_STDIO["stdio Process Pool\nOn-demand cold start · shared across AIs · idle auto-sleep"]
            POOL_HTTP["HTTP / SSE Proxy Pool\n0 local child processes · on-demand oauth.mjs renewal"]
        end
    end

    POOL_STDIO --> UP_STDIO["Local stdio MCPs"]
    POOL_HTTP --> UP_HTTP["Remote HTTP / SSE MCPs"]

    UP_STDIO --> COMP
    UP_HTTP --> COMP

    COMP["5. Output Compression (gateway-output.mjs)\n16K/32K/64K valid-JSON or head/tail trimming · multimodal blocks preserved"]
    COMP --> SPILL["Overflow Cache (gateway-overflow · 0600)\n20 files / 24h TTL · strict scope isolation · hub_read_overflow search/paging"]
```

<details>
<summary>📊 View Default Gateway Settings &amp; Mode Comparison</summary>

| Setting | Default | Notes |
| --- | --- | --- |
| Gateway enabled | Off | Separate from the extension-level `enableLocalGateway` capability flag |
| Runtime mode | Built-in auto-start | Standalone CLI mode runs `scripts/gateway-daemon.mjs` independently |
| Routing mode | Per-server | Upgrades preserve previously saved routing choices |
| Listen address | `127.0.0.1:18766` | Loopback-only, configurable port |
| Idle auto-sleep | 15 min | Presets: 5m / 15m / 30m / 1h / Never |
| Per-server Code wrap | Off | Mutually exclusive with `/mcp/code`; supports per-server `perServerCodeOverrides` |
| Per-server description budget | 4,000 chars (4K) | Presets: 2K / 4K / 8K / 16K (`1,024–16,384` in config) |
| Code Mode read-only guard | Off | Blocks write/destructive tools via MCP annotations + write-verb heuristics |
| Output compression | Off | 16K / 32K / 64K characters (not tokens); spill cap 10 MiB, 20 files / 24h TTL |
| Code execution timeout | 30 s | Presets: 15 / 30 / 60 / 120 / 300 s |

</details>

---

## 🤖 Supported AI Clients

Supports **24 built-in local AI targets** plus custom JSON targets and 5 project-level MCP formats:

| Category | Built-in Clients | Config Format |
| --- | --- | --- |
| **CLI & Agents** | **Codex**, **Grok** | `codex-toml` (`mcp_servers`) |
| | **Claude Code**, **Pi**, **Oh My Pi (`omp`)**, **Devin CLI**, **Qwen Code**, **Gemini CLI**, **Kiro CLI**, **Kimi Code**, **Qoder**, **Qoder CN** | `standard-json` (`mcpServers`) |
| | **GitHub Copilot CLI**, **OpenCode**, **ZCode**, **CodeBuddy CLI**, **Hermes** | `copilot-json` / `opencode-json` / `zcode-json` / JSONC / `hermes-yaml` |
| **Desktop & IDEs** | **Claude Desktop**, **Cursor / Cursor CLI**, **WorkBuddy** | `standard-json` (`mcpServers`) |
| | **VS Code** (bidirectional `${userHome}`), **Antigravity (`agy`)** | `vscode-json` (JSONC) / `antigravity-json` |
| | **DeepSeek Desktop**, **DeepSeek Web** (default `toolLoading: on-demand`) | `dsh-cordis-yaml` |

<details>
<summary>📌 View Default Paths, Discovery Rules &amp; WorkBuddy / VS Code Path Policies</summary>

| Client | Default Config Path |
| --- | --- |
| **Codex** / **Grok** | `~/.codex/config.toml` / `~/.grok/config.toml` |
| **DeepSeek Desktop / Web** | `~/.dsh/profiles/{desktop,web}/cordis.patch.yml` |
| **Hermes** | `~/.hermes/config.yaml` |
| **Claude Code** / **Claude Desktop** | `~/.claude.json` / `%APPDATA%\Claude\claude_desktop_config.json` (OS standard on macOS/Linux) |
| **Antigravity (`agy`)** | `~/.gemini/config/mcp_config.json` |
| **Cursor / Cursor CLI** | `~/.cursor/mcp.json` |
| **VS Code** | `%APPDATA%\Code\User\mcp.json` (`~/Library/Application Support/Code/User/mcp.json` on macOS, `~/.config/Code/User/mcp.json` on Linux) |
| **GitHub Copilot CLI** | `~/.copilot/mcp-config.json` |
| **OpenCode** / **ZCode** | `~/.config/opencode/opencode.json` / `~/.zcode/cli/config.json` |
| **Pi** / **Oh My Pi (`omp`)** | `~/.pi/agent/mcp.json` / `~/.omp/agent/mcp.json` |
| **CodeBuddy CLI** | Prefers `~/.codebuddy/.mcp.json`; compatible with `~/.codebuddy/mcp.json` & `~/.codebuddy.json` |
| **WorkBuddy** | Explicit path / env / live runtime dir first; otherwise candidate discovery pauses writes for review; defaults to `~/.workbuddy/mcp.json` |
| **Devin** / **Qwen** / **Gemini** / **Kiro** / **Kimi** / **Qoder** / **Qoder CN** | Standard user config paths (`devin/mcp_config.json`, `~/.qwen/settings.json`, `~/.gemini/settings.json`, `~/.kiro/settings/mcp.json`, `~/.kimi/mcp.json`, `~/.qoder*/settings.json`) |

- **Discovery**: Read-only scan (never launches AI apps). Detected programs and config-only installs opt in by default; manual opt-out persists. Shared-file collisions and unreviewed candidate paths pause writes automatically.
- **VS Code `${userHome}`**: Paths under the user's home convert to `${userHome}/...` when writing VS Code configs and expand back on other clients.

</details>

---

## 🔐 OAuth 2.1 & Extension Settings

- **Multi-Account OAuth 2.1**: Pure-Node metadata discovery, dynamic client registration, and PKCE S256 browser login. Tokens are stored per server card in `oauth-tokens.json` (`0600`). Renews automatically every 60s while the plugin runs and on demand during hosted gateway calls (requires a valid `refresh_token`; never overwrites manually managed headers).
- **Extension Settings** (**Extensions → MCP Sync Hub → Settings**):
  - `enableAutoSync` *(default: on)* — Background file watching and auto-sync.
  - `enableBuiltinOAuth` *(default: on)* — Built-in PKCE OAuth sign-in and renewal.
  - `enableLocalGateway` *(default: on)* — Enables the local gateway module (runtime controlled by the gateway master switch).

---

## 🔒 Security Model & Boundaries

> [!WARNING]
> **Code Mode Execution Boundary**: `code-mode-runner.mjs` runs scripts in a dedicated Node child process using `node:vm` (`codeGeneration: { strings: false, wasm: false }`, VM-realm Web API wrappers, and a no-throw host bridge boundary) plus Node.js Permission Model (`--permission`, restricting `fs.read` to the runner script only and denying `fs.write` / child processes), capped at 50 calls/run, 4 concurrent runners, 64 MiB heap, and wall-clock timeouts. However, **`node:vm` and Node's Permission Model are not an OS-level or multi-tenant security sandbox**; the runner still executes under the host user account.

- **Loopback Auth & Atomic Rollback**: Binds strictly to `127.0.0.1` with Bearer token + `Host` / `Origin` allowlists. Writes use atomic temp-file replacement (`backend/file-io.mjs`), rolling back multi-AI writes on port/token migration failure while protecting concurrent external edits.
- **Approval & Target Scope**:
  - Approving `code_execute` in an AI client authorizes the whole code block, not individual nested MCP calls. Keep high-risk write servers direct (via per-server override or unhosted) if you require per-tool client approval.
  - All clients currently share one gateway Bearer token; `?target=` scopes tool visibility rather than providing per-client cryptographic authentication.
- **Diagnostics & Cancellation**: Aborts cleanly on HTTP disconnect, `notifications/cancelled`, session `DELETE`, scope revocation, token rotation, or read-only toggle. `structuredContent.execution` reports `completed` / `failed` / `timed_out` / `cancelled` / `incomplete` / `outcome_unknown` and never replays writes with unknown outcomes.
- **Hard Output Caps**: Runner limits text output to 512 KiB, console logs to 32 KiB, and multimodal payloads to 6 MiB (strictly validated against MCP `2025-06-18` content block rules).

---

## ❓ FAQ

<details>
<summary>Can gateway-hosted MCPs keep working after CodexHost closes?</summary>

Built-in mode stops with CodexHost. Switch **Runtime Mode** to **Standalone CLI Daemon** in **Local Gateway → Settings**, copy the generated launch command, and run it in a terminal to keep the gateway online independently.
</details>

<details>
<summary>Do upgrades reset my routing mode or OAuth tokens?</summary>

No. Upgrades preserve all saved routing choices, per-server overrides, OAuth tokens, and Auto-Sync policies.
</details>

<details>
<summary>Why does <code>hub_read_overflow</code> appear when output compression is enabled?</summary>

Enabling 16K / 32K / 64K compression exposes `hub_read_overflow` (and in-script `readOverflow`) so any sandboxed AI client can search or paginate locally spilled full responses without filesystem permissions.
</details>

<details>
<summary>If I open the Web panel remotely, can an AI on another machine reach the local gateway?</summary>

No. The gateway binds only to `127.0.0.1` on the Host machine; `127.0.0.1` on a remote machine points to itself.
</details>

<details>
<summary>Why are there more than 20 backups in the Backups list?</summary>

The 20-backup quota is enforced **per unique config file path**, so frequent writes to one AI client never evict another client's or project's history.
</details>

---

## 🛠️ Development & Testing

Requires **Node.js 22+** (zero external dependencies — no `npm install` needed):

```bash
# 1. Sync styles and build the importable .zip (dist/mcp-sync-hub-<version>.zip)
node scripts/pack.mjs

# 2. Run the full automated test suite (ZIP CRC, gateway, Code Mode, multimodal, differential & UI tests)
node --test test/*.test.mjs

# 3. Check whitespace and conflict markers
git diff --check
```

<details>
<summary>📂 View Project Structure</summary>

```text
codexhost-mcp-hub/
├── manifest.json                # CodexHost manifestVersion: 2 extension manifest
├── CHANGELOG.md                 # Release notes
├── assets/                      # App icon & English preview screenshots (packed in .zip)
├── docs/images/zh-CN/           # Simplified Chinese preview screenshots (for README.zh-CN.md)
├── shared/
│   ├── i18n.mjs                 # 1:1 EN / zh-CN localization dictionary
│   ├── models.mjs               # MCP normalization, path variables & transport signatures
│   ├── gateway-command.mjs      # Cross-platform (PowerShell / POSIX) daemon command builder
│   └── backup-policy.mjs        # Per-config backup retention constants
├── page/
│   ├── index.mjs                # Unified Desktop + Web entry (mount)
│   ├── dom.mjs                  # Lightweight DOM/SVG helpers, line-numbered editor & dropdowns
│   ├── modals.mjs               # Drawers, 4-tab add flow, Quick Config, native editor & OAuth modals
│   ├── tabs/                    # 5 core tabs (servers / targets / gateway / autosync / project-backups)
│   └── style.css                # Shared stylesheet (synced to web/style.css by pack.mjs)
├── backend/
│   ├── index.mjs                # Single-instance Node backend (activate) & RPC handlers
│   ├── adapters.mjs             # 24 built-in AI + custom target + project format adapters
│   ├── gateway-core.mjs         # Multi-protocol gateway, routing/overrides, catalog, search & Code Mode
│   ├── gateway-client.mjs       # Standalone daemon HTTP client
│   ├── code-mode-runner.mjs     # Restricted Node/VM runner, normalizeCode/TS strip & RPC bridge
│   ├── gateway-output.mjs       # Valid-JSON compressor, overflow spill & scoped retrieval
│   ├── file-io.mjs              # Atomic file writer with lock-backoff retries
│   ├── oauth.mjs                # Pure-Node MCP OAuth 2.1 (PKCE + auto-refresh)
│   ├── probe.mjs                # Streamable HTTP discovery & stdio path probing
│   ├── watcher.mjs              # Parent-directory fs.watch with debounce & self-write suppression
│   ├── detection.mjs            # Read-only installation discovery
│   ├── target-paths.mjs         # WorkBuddy / CodeBuddy path resolution
│   ├── config-edit.mjs          # Revision fingerprinting & cross-AI sync planning
│   ├── toml.mjs / dsh-yaml.mjs / hermes-yaml.mjs  # Comment-preserving surgical updaters
│   └── store.mjs                # Persistent Hub state, logs & backups
├── scripts/
│   ├── gateway-daemon.mjs       # Standalone CLI local MCP gateway daemon
│   └── pack.mjs                 # Pure-Node ZIP packager (CRC32 + Deflate)
└── test/                        # Full unit, differential & end-to-end regression suite
```

</details>

---

## 📝 Changelog & License

- See [CHANGELOG.md](CHANGELOG.md) or [GitHub Releases](https://github.com/ErkundenSie/codexhost-mcp-hub/releases) for full version history.
- Released under the [MIT License](LICENSE).
