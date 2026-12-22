/** Shared atomic text writes for native configs, Hub state and gateway caches. */
import { chmod, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export async function atomicWriteText(filePath, content, options = {}) {
  await mkdir(path.dirname(filePath), { recursive: true });
  let mode = options.mode;
  if (mode === undefined) {
    try {
      const st = await stat(filePath);
      mode = st.mode & 0o777;
    } catch {
      // New file: use OS default permissions
    }
  }
  const tempPath = `${filePath}.mcphub.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tempPath, content, mode !== undefined ? { encoding: "utf8", mode } : "utf8");
    if (mode !== undefined && process.platform !== "win32") {
      await chmod(tempPath, mode).catch(() => {});
    }
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
  const retryable = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]);
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rename(tempPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (!retryable.has(err?.code) || attempt === 4) break;
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
  await rm(tempPath, { force: true }).catch(() => {});
  throw lastErr;
}
