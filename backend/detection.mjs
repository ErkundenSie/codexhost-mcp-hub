/** Read-only installation discovery. Config files are never installation evidence.
 * No CLI is launched, no login is required, and no Host credentials are read.
 */
import { access, readFile, readdir, stat } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";

const COMMANDS = {
  codex: ["codex"], pi: ["pi"], "claude-code": ["claude"],
  antigravity: ["agy", "antigravity"], grok: ["grok"],
  cursor: ["cursor-agent", "agent", "cursor"], copilot: ["copilot"],
  codebuddy: ["codebuddy"], opencode: ["opencode"], "qwen-code": ["qwen"],
  "gemini-cli": ["gemini"], kiro: ["kiro-cli", "kiro"], kimi: ["kimi"],
  workbuddy: ["workbuddy", "workbuddyai"], qoder: ["qodercli"],
  "qoder-cn": ["qoderclicn"], omp: ["omp"], zcode: ["zcode"],
  hermes: ["hermes"], devin: ["devin"], vscode: ["code"], dsh: ["dsh"],
};
const HARNESS_IDS = { cursor: "cursor-cli", kiro: "kiro-cli", kimi: "kimi-code" };
const COMMAND_ENV = { "claude-code": "CLAUDE", "qwen-code": "QWEN", "gemini-cli": "GEMINI", "qoder-cn": "QODERCN", kiro: "KIRO", kimi: "KIMI", cursor: "CURSOR" };
const isMissing = (err) => err?.code === "ENOENT" || err?.code === "ENOTDIR";

export function createInstallationDetector({
  home = os.homedir(), platform = process.platform, environment = process.env,
  hostDataDir = path.join(home, ".codexhost"), cacheMs = 30_000, now = Date.now,
} = {}) {
  // The extension backend receives a reduced environment. OS-native home and
  // standard locations remain usable when Host command overrides are absent.
  const env = Object.fromEntries(Object.entries(environment).map(([k, v]) => [platform === "win32" ? k.toUpperCase() : k, v]));
  const getEnv = (key) => env[platform === "win32" ? key.toUpperCase() : key];
  const cache = new Map();
  let generation = 0;
  let startMenuCache = null;
  let windowsAppsCache = null;
  const local = getEnv("LOCALAPPDATA") || path.join(home, "AppData", "Local");
  const roaming = getEnv("APPDATA") || path.join(home, "AppData", "Roaming");
  const programFiles = getEnv("ProgramFiles") || "C:\\Program Files";
  const programData = getEnv("ProgramData") || (getEnv("ProgramFiles") ? "" : "C:\\ProgramData");

  async function isFile(file, executable = false) {
    try {
      if (!(await stat(file)).isFile()) return false;
      if (executable && platform !== "win32") await access(file, constants.X_OK);
      return true;
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
  }

  async function runnable(file, script = false) {
    // VS Code's launcher delegates to its extension and is not the standalone
    // Copilot CLI (same exclusion as CodexHost's Copilot Adapter).
    if (/[\\/]copilot-shim[\\/]copilot(?:\.(?:exe|cmd|bat|ps1))?$/i.test(file)) return false;
    if (!await isFile(file, !script)) return false;
    if (platform === "win32" && /\.(cmd|bat|ps1)$/i.test(file)) {
      // npm uninstall can leave launch shims behind. Validate referenced package
      // entries rather than accepting the wrapper file alone.
      const text = await readFile(file, "utf8");
      const refs = [...text.matchAll(/(?:%dp0%|%~dp0|\$basedir)[\\/]+([^"\r\n]*?node_modules[\\/][^"\r\n]+)/gi)];
      if (/node_modules[\\/]/i.test(text)) {
        if (!refs.length) return false;
        for (const match of refs) {
          if (await isFile(path.resolve(path.dirname(file), match[1].replace(/[\\/]/g, path.sep)))) return true;
        }
        return false;
      }
    }
    return true;
  }

  async function directories(root) {
    try {
      return (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory() || e.isSymbolicLink())
        .map((e) => e.name).sort().reverse().slice(0, 32).map((name) => path.join(root, name));
    } catch (err) {
      if (isMissing(err)) return [];
      throw err;
    }
  }

  async function commandRoots(id) {
    const roots = (getEnv("PATH") || "").split(platform === "win32" ? ";" : ":")
      .map((p) => p.replace(/^"|"$/g, "")).filter((p) => p && path.isAbsolute(p));
    roots.push(path.join(home, ".local", "bin"), path.join(home, ".npm-global", "bin"),
      path.join(home, ".bun", "bin"), path.join(home, ".volta", "bin"), path.join(home, ".cargo", "bin"));
    if (platform === "win32") {
      roots.push(path.join(roaming, "npm"), path.join(local, "pnpm"), path.join(home, "scoop", "shims"), path.join(local, "Microsoft", "WinGet", "Links"));
      for (const root of [getEnv("FNM_DIR") || path.join(roaming, "fnm"), path.join(local, "fnm")]) {
        for (const version of await directories(path.join(root, "node-versions"))) roots.push(path.join(version, "installation"));
      }
      for (const version of await directories(getEnv("NVM_HOME") || path.join(roaming, "nvm"))) roots.push(version);
    } else {
      roots.push(
        "/usr/local/bin",
        "/usr/bin",
        ...(platform === "darwin" ? ["/opt/homebrew/bin"] : ["/snap/bin", "/home/linuxbrew/.linuxbrew/bin"]),
        platform === "darwin" ? path.join(home, "Library", "pnpm") : path.join(home, ".local", "share", "pnpm"),
        path.join(home, ".local", "share", "mise", "shims"),
        path.join(home, ".asdf", "shims"),
      );
      for (const version of await directories(path.join(getEnv("NVM_DIR") || path.join(home, ".nvm"), "versions", "node"))) roots.push(path.join(version, "bin"));
      const fnmRoots = platform === "darwin"
        ? [getEnv("FNM_DIR") || path.join(home, "Library", "Application Support", "fnm"), path.join(home, ".local", "share", "fnm")]
        : [getEnv("FNM_DIR") || path.join(home, ".local", "share", "fnm")];
      for (const root of fnmRoots) {
        for (const version of await directories(path.join(root, "node-versions"))) roots.push(path.join(version, "installation", "bin"));
      }
    }
    const own = { "claude-code": ".claude", antigravity: ".antigravity", qoder: ".qoder", "qoder-cn": ".qoder-cn", kimi: ".kimi", kiro: ".kiro", hermes: ".hermes", zcode: ".zcode" }[id];
    if (own) roots.push(path.join(home, own, "bin"));
    if (id === "hermes") roots.push(path.join(home, ".hermes", "hermes-agent", "venv", platform === "win32" ? "Scripts" : "bin"));
    if (id === "claude-code") roots.push(path.join(home, ".claude", "local"));
    if (id === "cursor") roots.push(path.join(home, ".cursor", "bin"));
    return [...new Set(roots)];
  }

  async function findCommand(id, directory) {
    for (const root of directory ? [directory] : await commandRoots(id)) {
      for (const command of COMMANDS[id] || []) {
        // `agent` is too generic outside Cursor's own directory.
        if (command === "agent" && !/[\\/]\.cursor[\\/]/i.test(root + path.sep)) continue;
        for (const ext of platform === "win32" ? [".exe", ".cmd", ".bat", ".ps1"] : [""]) {
          const file = path.join(root, command + ext);
          if (await runnable(file)) return file;
        }
      }
    }
    return null;
  }

  function desktopNames(id) {
    return {
      codex: ["Codex"],
      workbuddy: ["WorkBuddy AI", "WorkBuddy", "WorkBuddyAI"],
      cursor: ["Cursor"],
      antigravity: ["Antigravity", "antigravity"],
      "claude-desktop": platform === "win32" ? ["Claude", "AnthropicClaude"] : ["Claude"],
      opencode: ["OpenCode"],
      kiro: ["Kiro"],
      vscode: ["Microsoft VS Code", "Visual Studio Code"],
    }[id] || [];
  }

  function desktopRoots(id) {
    const names = desktopNames(id);
    if (platform === "darwin") {
      const macNames = id === "vscode" ? ["Visual Studio Code"] : names;
      return macNames.flatMap((name) => [path.join("/Applications", name + ".app"), path.join(home, "Applications", name + ".app")]);
    }
    if (platform === "win32") return names.flatMap((name) => [path.join(local, "Programs", name), path.join(local, name), path.join(programFiles, name)]);
    return names.flatMap((name) => [path.join("/opt", name), path.join("/opt", name.toLowerCase()), path.join("/usr/share", name.toLowerCase())]);
  }

  async function readDirSafe(dir) {
    try {
      return await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (isMissing(err) || err?.code === "EPERM" || err?.code === "EACCES") return [];
      throw err;
    }
  }

  function getStartMenuEntries() {
    if (!startMenuCache || startMenuCache.expires <= now()) {
      const roots = [
        path.join(roaming, "Microsoft", "Windows", "Start Menu", "Programs"),
        programData ? path.join(programData, "Microsoft", "Windows", "Start Menu", "Programs") : "",
      ].filter(Boolean);
      startMenuCache = {
        expires: now() + cacheMs,
        promise: Promise.all(roots.map(async (root) => ({ root, entries: await readDirSafe(root) }))),
      };
    }
    return startMenuCache.promise;
  }

  function getWindowsAppsEntries() {
    if (!windowsAppsCache || windowsAppsCache.expires <= now()) {
      const appsDir = path.join(local, "Microsoft", "WindowsApps");
      windowsAppsCache = {
        expires: now() + cacheMs,
        promise: readDirSafe(appsDir).then((entries) => ({ appsDir, entries })),
      };
    }
    return windowsAppsCache.promise;
  }

  async function findStartMenuDesktop(id) {
    if (platform !== "win32") return null;
    const names = desktopNames(id);
    if (!names.length) return null;
    const matchName = (raw) => {
      const base = raw.replace(/\.lnk$/i, "").toLowerCase();
      return names.some((n) => base === n.toLowerCase() || base.startsWith(n.toLowerCase() + " "));
    };
    const links = [];
    for (const { root, entries } of await getStartMenuEntries()) {
      for (const entry of entries) {
        if ((entry.isFile() || entry.isSymbolicLink()) && /\.lnk$/i.test(entry.name) && matchName(entry.name)) {
          links.push(path.join(root, entry.name));
        } else if (entry.isDirectory() && matchName(entry.name)) {
          const sub = path.join(root, entry.name);
          for (const subEntry of await readDirSafe(sub)) {
            if ((subEntry.isFile() || subEntry.isSymbolicLink()) && /\.lnk$/i.test(subEntry.name) && matchName(subEntry.name)) {
              links.push(path.join(sub, subEntry.name));
            }
          }
        }
      }
    }
    const re = /[A-Za-z]:\\[^\x00-\x1f"<>|*?]+\.exe/gi;
    const seenDirs = new Set();
    for (const link of links) {
      let buf;
      try {
        const info = await stat(link);
        if (!info.isFile() || info.size > 65_536) continue;
        buf = await readFile(link);
      } catch (err) {
        if (isMissing(err) || err?.code === "EPERM" || err?.code === "EACCES") continue;
        throw err;
      }
      const candidates = [
        ...(buf.toString("latin1").match(re) || []),
        ...(buf.toString("utf16le").match(re) || []),
        ...(buf.length > 1 ? buf.subarray(1).toString("utf16le").match(re) || [] : []),
      ];
      for (const exePath of candidates) {
        const dir = path.dirname(exePath);
        const key = dir.toLowerCase();
        if (seenDirs.has(key)) continue;
        seenDirs.add(key);
        const found = await findDesktop(id, dir);
        if (found) return found;
      }
    }
    return null;
  }

  async function findWindowsApp(id) {
    if (platform !== "win32") return null;
    const prefixes = { codex: ["OpenAI.Codex_"], "claude-desktop": ["Claude_"] }[id];
    if (!prefixes) return null;
    const { appsDir, entries } = await getWindowsAppsEntries();
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (!prefixes.some((prefix) => entry.name.toLowerCase().startsWith(prefix.toLowerCase()))) continue;
      const pkgDir = path.join(appsDir, entry.name);
      const files = await readDirSafe(pkgDir);
      const exe = files.find((f) => (f.isFile() || f.isSymbolicLink()) && /\.exe$/i.test(f.name));
      if (exe) return path.join(pkgDir, exe.name);
    }
    return null;
  }

  async function findDesktop(id, directory) {
    const executables = {
      codex: platform === "win32" ? ["Codex.exe", "codex.exe"] : ["Codex", "codex"],
      workbuddy: platform === "win32" ? ["WorkBuddy.exe", "WorkBuddy AI.exe", "WorkBuddyAI.exe", "WorkBuddy-app.exe", "WorkBuddyAI-app.exe"] : ["WorkBuddy", "WorkBuddy AI", "WorkBuddyAI", "workbuddy", "workbuddyai"],
      cursor: platform === "win32" ? ["Cursor.exe"] : ["Cursor", "cursor"],
      antigravity: platform === "win32" ? ["Antigravity.exe"] : ["Antigravity", "antigravity"],
      "claude-desktop": platform === "win32" ? ["Claude.exe", "claude.exe"] : ["Claude", "claude"],
      opencode: platform === "win32" ? ["OpenCode.exe", "opencode.exe"] : ["OpenCode", "opencode", "opencode-desktop"],
      kiro: platform === "win32" ? ["Kiro.exe", "kiro.exe"] : ["Kiro", "kiro"],
      vscode: platform === "win32" ? ["Code.exe"] : ["Code", "code"],
    }[id];
    if (!executables) return null;
    for (const root of directory ? [directory] : desktopRoots(id)) {
      const versions = platform === "win32" ? [root, ...await directories(path.join(root, "versions")),
        ...(id === "claude-desktop" ? (await directories(root)).filter((p) => path.basename(p).startsWith("app-")) : [])] : [root];
      for (const version of versions) {
        const candidates = platform === "darwin"
          ? [path.join(version, "Contents", "MacOS", "Electron"), ...executables.map((name) => path.join(version, "Contents", "MacOS", name))]
          : executables.map((name) => path.join(version, name));
        for (const file of candidates) {
          if (!await runnable(file)) continue;
          if (id === "workbuddy") {
            const resources = platform === "darwin" ? path.join(version, "Contents", "Resources") : path.join(version, "resources");
            if (!await isFile(path.join(resources, "app.asar.unpacked", "cli", "bin", "codebuddy"))) continue;
          }
          return file;
        }
      }
    }
    return null;
  }

  async function configuredPath(id) {
    const harnessId = HARNESS_IDS[id] || id;
    try {
      const value = JSON.parse(await readFile(path.join(hostDataDir, "harness-launch-settings", harnessId + ".json"), "utf8"));
      if (typeof value !== "string" || !path.isAbsolute(value)) throw new Error("Invalid launch setting");
      return value;
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    const value = getEnv(`CODEXHOST_${COMMAND_ENV[id] || id.replace(/-/g, "").toUpperCase()}_COMMAND`);
    if (value) {
      if (!path.isAbsolute(value)) throw new Error("Invalid launch override");
      return value;
    }
    return null;
  }

  async function discover(id) {
    try {
      const configured = await configuredPath(id);
      if (configured) {
        // An explicit invalid path must not silently fall back to another install.
        const info = await stat(configured).catch((err) => { if (!isMissing(err)) throw err; return null; });
        const file = info?.isDirectory() ? await findDesktop(id, configured) || await findCommand(id, configured)
          : info?.isFile() && await runnable(configured, /\.[cm]?js$/i.test(configured)) ? configured : null;
        return { installed: Boolean(file), source: "launch-setting", executablePath: file, status: file ? "installed" : "unknown" };
      }
      const file = await findDesktop(id) || await findWindowsApp(id) || await findStartMenuDesktop(id) || await findCommand(id);
      // DSH's profiles contain only configuration. Only an actual CLI is evidence.
      const dsh = id.startsWith("deepseek-") ? await findCommand("dsh") : null;
      return { installed: Boolean(file || dsh), source: "local", executablePath: file || dsh, status: file || dsh ? "installed" : "not-detected" };
    } catch {
      // Permissions and malformed overrides are unknown, not proof of absence.
      return { installed: false, source: "local", executablePath: null, status: "unknown" };
    }
  }

  const detect = (target) => {
    const id = typeof target === "string" ? target : target.id;
    const cached = cache.get(id);
    if (cached && (cached.pending || cached.expires > now())) return cached.promise;
    const epoch = generation;
    const entry = { pending: true, expires: Infinity, promise: null };
    entry.promise = discover(id).then((result) => {
      entry.pending = false;
      entry.expires = now() + cacheMs;
      if (generation !== epoch && cache.get(id) === entry) cache.delete(id);
      return result;
    });
    cache.set(id, entry);
    return entry.promise;
  };
  detect.invalidate = () => { generation++; cache.clear(); startMenuCache = null; windowsAppsCache = null; };
  return detect;
}
