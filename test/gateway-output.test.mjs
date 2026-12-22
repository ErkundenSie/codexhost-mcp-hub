import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { compressToolCallResultWithSpill, pruneOverflowDir, readOverflowOutput, spillFullOutputToFile } from "../backend/gateway-output.mjs";

const INDEX = "msh-index.json";
async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-output-audit-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 }));
  return dir;
}
const readIndex = async dir => JSON.parse(await readFile(path.join(dir, INDEX), "utf8"));

test("overflow retention counts result files, not its metadata index", async t => {
  const dir = await fixture(t);
  const names = ["msh-first.txt", "msh-second.txt"];
  for (const name of names) await writeFile(path.join(dir, name), name);
  await utimes(path.join(dir, names[0]), new Date(1000), new Date(1000));
  await utimes(path.join(dir, names[1]), new Date(2000), new Date(2000));
  await writeFile(path.join(dir, INDEX), JSON.stringify(Object.fromEntries(names.map(name => [name, { targetId: "fixture" }]))));
  await pruneOverflowDir(dir, { maxFiles: 2, ttlMs: 0 });
  assert.deepEqual((await readdir(dir)).filter(name => name !== INDEX).sort(), names);
  assert.deepEqual(Object.keys(await readIndex(dir)).sort(), names);
});

test("an old metadata index does not expire fresh scoped output", async t => {
  const dir = await fixture(t);
  const id = "msh-fresh.txt";
  await writeFile(path.join(dir, id), "fresh scoped content");
  await writeFile(path.join(dir, INDEX), JSON.stringify({ [id]: { targetId: "fixture" } }));
  await utimes(path.join(dir, INDEX), new Date(0), new Date(0));
  await pruneOverflowDir(dir, { maxFiles: 20, ttlMs: 60_000 });
  const result = await readOverflowOutput(dir, { id, requestTargetId: "fixture", strictScope: true });
  assert.notEqual(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).content, "fresh scoped content");
});

test("concurrent spills retain every result's target metadata", async t => {
  const dir = await fixture(t);
  const files = await Promise.all(Array.from({ length: 24 }, (_, i) => spillFullOutputToFile(dir, `result-${i}`, {
    targetId: `target-${i}`, serverSlug: "fixture", toolName: `read-${i}`, maxFiles: 100, ttlMs: 0,
  })));
  await pruneOverflowDir(dir, { maxFiles: 100, ttlMs: 0 });
  assert.equal(Object.keys(await readIndex(dir)).length, files.length);
  for (let i = 0; i < files.length; i++) {
    const id = path.basename(files[i]);
    const result = await readOverflowOutput(dir, { id, requestTargetId: `target-${i}`, strictScope: true });
    assert.notEqual(result.isError, true, `result ${i} must remain readable`);
    assert.equal(JSON.parse(result.content[0].text).content, `result-${i}`);
    const denied = await readOverflowOutput(dir, { id, requestTargetId: "another-target", strictScope: true });
    assert.equal(denied.isError, true);
  }
});

test("a failed spill does not block subsequent writes to the same directory", async t => {
  const dir = await fixture(t);
  const output = path.join(dir, "cache");
  await writeFile(output, "not a directory");
  await assert.rejects(spillFullOutputToFile(output, "first"));
  await rm(output);
  const file = await spillFullOutputToFile(output, "second", { maxFiles: 2, targetId: "fixture" });
  await pruneOverflowDir(output, { maxFiles: 2, ttlMs: 0 });
  assert.equal(await readFile(file, "utf8"), "second");
  assert.equal((await readIndex(output))[path.basename(file)].targetId, "fixture");
});

test("concurrent pruning and spills leave exactly the retained results indexed", async t => {
  const dir = await fixture(t);
  await Promise.all(Array.from({ length: 18 }, (_, i) => i % 3 === 0
    ? pruneOverflowDir(dir, { maxFiles: 5, ttlMs: 0 })
    : spillFullOutputToFile(dir, `result-${i}`, { targetId: "fixture", maxFiles: 5, ttlMs: 0 })));
  const files = (await readdir(dir)).filter(name => name !== INDEX).sort();
  assert.equal(files.length, 5);
  assert.deepEqual(Object.keys(await readIndex(dir)).sort(), files);
  for (const id of files) {
    assert.notEqual((await readOverflowOutput(dir, { id, requestTargetId: "fixture", strictScope: true })).isError, true);
  }
});

test("the overflow reader rejects the metadata index as a result ID", async t => {
  const dir = await fixture(t);
  await writeFile(path.join(dir, INDEX), JSON.stringify({ "msh-output.txt": { targetId: "fixture" } }));
  const result = await readOverflowOutput(dir, { id: INDEX });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Invalid overflow ID/);
});

test("compression does not advertise a result whose metadata could not be saved", async t => {
  const dir = await fixture(t);
  await mkdir(path.join(dir, INDEX));
  const result = await compressToolCallResultWithSpill({ content: [{ type: "text", text: "large result ".repeat(2000) }] }, 1000, { overflowDir: dir });
  assert.equal(result.compressed, true);
  assert.equal(result.overflowPath, null);
  assert.equal(result.overflowId, null);
  assert.deepEqual((await readdir(dir)).filter(name => name !== INDEX), []);
});

test("compression preserves own prototype-named JSON fields", async () => {
  const { compressTextPayload } = await import("../backend/gateway-output.mjs");
  const raw = JSON.stringify({ ...JSON.parse('{"__proto__":{"keep":true},"constructor":"keep","toString":"keep"}'), message: "x".repeat(3000) });
  const out = JSON.parse(compressTextPayload(raw, 600).text);
  assert.equal(Object.hasOwn(out, "__proto__"), true);
  assert.deepEqual(out.__proto__, { keep: true });
  assert.equal(out.constructor, "keep");
  assert.equal(out.toString, "keep");
});

test("plain-text compression and collapsed notices respect tiny and multi-block budgets", async () => {
  const { compressTextPayload, compressToolCallResult } = await import("../backend/gateway-output.mjs");
  for (const budget of [1, 2, 3, 50, 64, 96, 100, 128, 200, 300, 500, 2000]) {
    assert.ok(compressTextPayload("abcdef".repeat(1000), budget).text.length <= budget);
    const image = { type: "image", data: "unchanged", mimeType: "image/png" };
    const raw = { content: [image, ...Array.from({ length: 30 }, () => ({ type: "text", text: "x".repeat(500) }))] };
    const result = compressToolCallResult(raw, budget);
    const length = result.result.content.filter(b => b.type === "text").reduce((n, b) => n + b.text.length, 0);
    assert.ok(length <= budget, `${length} exceeds ${budget}`);
    assert.equal(result.savedChars, 15000 - length);
    assert.deepEqual(result.result.content[0], image);
    assert.equal(raw.content.length, 31);
    assert.equal(raw.content[1].text.length, 500);
  }
});
