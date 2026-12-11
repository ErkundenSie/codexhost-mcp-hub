/** Configuration discovery is independent of installation and connection status.
 * WorkBuddy prefers explicit/runtime paths, then reviewed compatibility candidates.
 * No CLI is launched and no registry/credential store is read.
 */
import { readFile, readdir, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";

const missing = (err) => err?.code === "ENOENT" || err?.code === "ENOTDIR";

// A stale epoch file is not evidence. Probe only the local WorkBuddy lifetime
// pipe, send no bytes, and close immediately. This also works for elevated UI
// processes where process existence checks can return EPERM.
export async function isWorkBuddyRuntimeActive(pid, marker, platform = process.platform) {
  const address = marker?.epochAddress;
  if (typeof address !== "string" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  if (platform !== "win32") {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }
  if (!/^\\\\\.\\pipe\\WorkBuddy_SandboxCenter_[a-z0-9]+_\d+$/i.test(address) || !address.endsWith(`_${pid}`)) return false;
  return new Promise((resolve) => {
    const socket = createConnection({ path: address });
    const finish = (alive) => { clearTimeout(timer); socket.destroy(); resolve(alive); };
    const timer = setTimeout(() => finish(false), 200);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export function createTargetPathResolver({
  home = os.homedir(), platform = process.platform, environment = process.env,
  isRuntimeActive = isWorkBuddyRuntimeActive,
} = {}) {
  const env = Object.fromEntries(Object.entries(environment).map(([key, value]) => [platform === "win32" ? key.toUpperCase() : key, value]));
  const envValue = (key) => env[platform === "win32" ? key.toUpperCase() : key];

  function directory(value) {
    const expanded = String(value).trim().replace(/^~(?=[/\\]|$)/, home)
      .replace(/%USERPROFILE%|%HOME%|\$\{HOME\}|\$HOME(?=[/\\]|$)/gi, () => home);
    if (!expanded || !path.isAbsolute(expanded) || /[\0\r\n]/.test(expanded) || /%[^%]+%|\$\{/.test(expanded)) {
      throw new Error("Configuration directory must be an absolute path; set it in plugin settings or override the target path.");
    }
    return path.normalize(expanded);
  }

  async function fileExists(file) {
    try {
      if (!(await stat(file)).isFile()) throw new Error(`Configuration path is not a file: ${file}`);
      return true;
    } catch (err) { if (missing(err)) return false; throw err; }
  }

  async function runtimeRoots() {
    const roots = [];
    for (const name of [".workbuddy", ".workbuddy-ai", ".codebuddy"]) {
      const root = path.join(home, name);
      let entries;
      try { entries = await readdir(root); } catch (err) { if (missing(err)) continue; throw err; }
      for (const name of entries.filter((n) => /^epoch-marker-\d+\.json$/.test(n)).slice(0, 32)) {
        const pid = Number(name.match(/\d+/)[0]);
        let marker;
        try { marker = JSON.parse(await readFile(path.join(root, name), "utf8")); } catch { continue; }
        if (await isRuntimeActive(pid, marker, platform)) { roots.push(root); break; }
      }
    }
    return [...new Set(roots)];
  }

  const cliFiles = [path.join(home, ".codebuddy", ".mcp.json"), path.join(home, ".codebuddy", "mcp.json"), path.join(home, ".codebuddy.json")];
  const workbuddyCandidates = [path.join(home, ".workbuddy", "mcp.json"), ...cliFiles];
  const fileKey = (file) => platform === "win32" ? path.normalize(file).toLowerCase() : path.normalize(file);
  const isCliFile = (file) => path.basename(file) === ".mcp.json" || path.basename(file) === ".codebuddy.json" || cliFiles.some((candidate) => fileKey(candidate) === fileKey(file));

  return async (target, { settings = {}, confirmedConfigPath } = {}) => {
    if (target.overridden) return { ...target, configPathSource: "user-path", supportsJsonc: target.id === "codebuddy" || (target.id === "workbuddy" && isCliFile(target.configPath)),
      configProfile: target.id === "workbuddy" ? "workbuddy-desktop" : target.id === "codebuddy" ? "codebuddy-cli" : null };
    if (target.custom || !["workbuddy", "codebuddy"].includes(target.id)) return target;
    const desktop = target.id === "workbuddy";
    let root = path.join(home, desktop ? ".workbuddy" : ".codebuddy");
    let source = "default", variable = null, confirmedFile = null;
    try {
      const setting = settings[desktop ? "workbuddyConfigDir" : "codebuddyConfigDir"];
      if (typeof setting === "string" && setting.trim()) {
        root = directory(setting); source = "plugin-setting";
      } else {
        for (const key of desktop ? ["WORKBUDDY_CONFIG_DIR", "CODEBUDDY_CONFIG_DIR"] : ["CODEBUDDY_CONFIG_DIR"]) {
          if (envValue(key)?.trim()) { root = directory(envValue(key)); source = "environment"; variable = key; break; }
        }
        if (desktop && source === "default") {
          const live = await runtimeRoots();
          if (live.length > 1) throw new Error("Multiple WorkBuddy configuration directories are active; choose one in plugin settings or override the target path.");
          if (live.length === 1) { root = live[0]; source = "runtime-marker"; }
          else if (typeof confirmedConfigPath === "string" && path.isAbsolute(confirmedConfigPath)) {
            confirmedFile = path.normalize(confirmedConfigPath);
            root = path.dirname(confirmedFile); source = "confirmed-path";
          }
        }
      }
      // A bad explicit directory must not silently fall back to a different home.
      try { if (!(await stat(root)).isDirectory()) throw new Error("Configuration directory is not a directory"); }
      catch (err) { if (!missing(err)) throw err; }
      const candidates = desktop ? (source === "default" ? workbuddyCandidates
        : confirmedFile ? [...new Set([confirmedFile, ...workbuddyCandidates])] : [path.join(root, "mcp.json")])
        : [path.join(root, ".mcp.json"), path.join(root, "mcp.json"),
          source === "default" ? path.join(home, ".codebuddy.json") : path.join(root, ".codebuddy.json")];
      const present = [];
      for (const file of candidates) if (await fileExists(file)) present.push(file);
      // A confirmed file stays pinned even if temporarily missing. Never silently
      // switch write destinations because another candidate appeared/disappeared.
      const selected = confirmedFile || present[0] || candidates[0];
      if (desktop && source === "default" && present.length) source = "candidate-file";
      root = path.dirname(selected);
      const alternates = present.filter((file) => fileKey(file) !== fileKey(selected));
      const sibling = path.join(root, ".mcp.json");
      if (desktop && fileKey(sibling) !== fileKey(selected) && !alternates.includes(sibling) && await fileExists(sibling)) alternates.push(sibling);
      return { ...target, defaultPath: selected, configPath: selected, configDir: root,
        configPathSource: source, configPathVariable: variable,
        configPathNeedsConfirmation: source === "candidate-file",
        configProfile: desktop ? "workbuddy-desktop" : "codebuddy-cli",
        alternateConfigPaths: alternates, supportsJsonc: !desktop || isCliFile(selected),
        // Do not use config markers from a different directory as local evidence.
        detectFiles: [selected, path.join(root, "settings.json")] };
    } catch (err) {
      return { ...target, configPathSource: source, configPathError: err.message,
        configProfile: desktop ? "workbuddy-desktop" : "codebuddy-cli" };
    }
  };
}
