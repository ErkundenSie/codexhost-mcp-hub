import { supportsNativeDisable } from "./adapters.mjs";
import { createHash } from "node:crypto";
import {
  detectBuiltinMcp,
  isCodexhostLoopbackServer,
  resolveTargetServerName,
  resolveTransportForTarget,
  transportSignature,
} from "../shared/models.mjs";

export function configEditError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function configRevision(target, snapshot) {
  return createHash("sha256")
    .update(JSON.stringify([target.configPath, snapshot.exists, snapshot.rawText]))
    .digest("hex");
}

export function sameNativeServer(a, b) {
  return Boolean(a && b && (a.enabled !== false) === (b.enabled !== false) &&
    transportSignature(a.transport) === transportSignature(b.transport));
}

function protectedServer(name, server) {
  return server && (detectBuiltinMcp(name, server.transport).isBuiltin ||
    isCodexhostLoopbackServer(name, server.transport));
}

export function diffConfigServers(before, after) {
  const changes = [];
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const prev = Object.hasOwn(before, name) ? before[name] : undefined;
    const next = Object.hasOwn(after, name) ? after[name] : undefined;
    if (sameNativeServer(prev, next)) continue;
    if (protectedServer(name, prev) || protectedServer(name, next)) {
      throw configEditError("CONFIG_PROTECTED", `Built-in and Host loopback MCPs are protected: ${name}`);
    }
    changes.push({ nativeName: name, before: prev ?? null, after: next ?? null,
      action: !prev ? "add" : !next ? "remove" : "update" });
  }
  return changes;
}

/** Only update the previous account/configuration; never claim a sibling account with the same name. */
export function planConfigEditTarget(changes, target, snapshot, ownerFor, home) {
  const upserts = Object.create(null);
  const removals = [];
  const operations = [];
  let skippedCount = 0;
  const mappedNames = new Set();
  for (const change of changes) {
    const name = resolveTargetServerName(change.name, target);
    if (mappedNames.has(name)) {
      throw configEditError("CONFIG_NAME_COLLISION", `Multiple MCP names map to ${name} in ${target.name}`);
    }
    mappedNames.add(name);
    const entry = Object.hasOwn(snapshot.servers, name) ? snapshot.servers[name] : undefined;
    const native = entry && { ...entry, transport: resolveTransportForTarget(entry.transport, target, home) };
    const ownerId = ownerFor(name);
    if (protectedServer(name, native)) {
      skippedCount++;
      continue;
    }
    const previous = change.before && { ...change.before,
      transport: resolveTransportForTarget(change.before.transport, target, home) };
    const next = change.after && { ...change.after,
      transport: resolveTransportForTarget(change.after.transport, target, home) };
    if (next && sameNativeServer(native, next)) continue;
    if (change.action === "add" ? Boolean(native) : !sameNativeServer(native, previous)) {
      if (native) skippedCount++;
      continue;
    }
    if (next && next.enabled === false && !supportsNativeDisable(target.format)) {
      skippedCount++;
      continue;
    }
    if (next) upserts[name] = next;
    else removals.push(name);
    operations.push({ name, serverId: change.serverId, previousOwnerId: change.previousOwnerId,
      expectedOwnerId: ownerId,
      action: change.action });
  }
  return { targetId: target.id, configPath: target.configPath,
    configRevision: configRevision(target, snapshot), upserts, removals, operations, skippedCount };
}
