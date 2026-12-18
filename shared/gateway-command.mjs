export function buildDaemonLaunchCommand(scriptPath, dataDir, platform = "linux") {
  // Quote for PowerShell on Windows and POSIX shells elsewhere; copied paths
  // are literals, even when they contain dollar signs or shell metacharacters.
  const quote = (value) => {
    const raw = String(value);
    if (/^[\p{L}\p{N} ._:\/\\-]+$/u.test(raw)) return `"${raw}"`;
    return platform === "win32" ? `'${raw.replaceAll("'", "''")}'` : `'${raw.replaceAll("'", "'\\''")}'`;
  };
  const scriptPart = quote(scriptPath || "scripts/gateway-daemon.mjs");
  return dataDir ? `node ${scriptPart} --data-dir ${quote(dataDir)}` : `node ${scriptPart}`;
}

