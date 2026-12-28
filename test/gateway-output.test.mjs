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

test("budget-aware JSON compression retains large string fields proportionally instead of over-compressing to 1200 chars", async () => {
  const { compressTextPayload } = await import("../backend/gateway-output.mjs");
  const threeFilePayload = JSON.stringify({
    fileA: "a".repeat(18_000),
    fileB: "b".repeat(18_000),
    fileC: "c".repeat(16_000),
  });
  const res32k = compressTextPayload(threeFilePayload, 32_000);
  assert.equal(res32k.compressed, true);
  assert.ok(res32k.text.length <= 32_000, `Expected <= 32000, got ${res32k.text.length}`);
  assert.ok(res32k.text.length >= 15_000, `Expected budget-aware retention >= 15000 chars, got ${res32k.text.length}`);
  const parsed32k = JSON.parse(res32k.text);
  assert.ok(parsed32k.fileA.length > 4000, `Expected fileA > 4000 chars, got ${parsed32k.fileA.length}`);

  const singleFieldPayload = JSON.stringify({ stdout: "z".repeat(50_000) });
  const resSingle = compressTextPayload(singleFieldPayload, 32_000);
  assert.equal(resSingle.compressed, true);
  assert.ok(resSingle.text.length <= 32_000);
  assert.ok(resSingle.text.length >= 24_000, `Expected single-field retention >= 24000 chars, got ${resSingle.text.length}`);
  assert.ok(JSON.parse(resSingle.text).stdout.length > 20_000);
});

test("JSON compression fallback strictly fits tight budgets and always produces valid JSON", async () => {
  const { compressTextPayload, compressToolCallResult } = await import("../backend/gateway-output.mjs");
  const flat500 = JSON.stringify(
    Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`flat_property_name_${i}`, `flat_value_payload_${i}`])),
  );
  const escapedPayload = JSON.stringify({
    raw: '"quoted\\backslash\nnewline\ttab"'.repeat(400),
    ...Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`escaped_key_${i}`, `"v\\${i}\n\t"${"\\\"".repeat(12)}`])),
  });
  const arrayPayload = JSON.stringify(
    Array.from({ length: 200 }, (_, i) => ({ item: `entry_${i}`, note: '"quote\\slash\n"'.repeat(10) })),
  );

  for (const [kind, payload] of [["object", flat500], ["object", escapedPayload], ["array", arrayPayload]]) {
    for (const budget of [1, 2, 8, 16, 21, 22, 48, 80, 128, 256]) {
      const out = compressTextPayload(payload, budget);
      assert.equal(out.compressed, true);
      assert.ok(out.text.length <= budget, `compressTextPayload length ${out.text.length} exceeded budget ${budget}`);
      const parsed = JSON.parse(out.text);
      if (budget >= 22) {
        assert.equal(parsed.__truncated__, true, `expected fallback summary for ${kind} budget ${budget}`);
      } else if (budget >= 2) {
        assert.deepEqual(parsed, kind === "array" ? [] : {});
      } else {
        assert.equal(parsed, 0);
      }

      const wrapped = compressToolCallResult({ content: [{ type: "text", text: payload }] }, budget);
      const text = wrapped.result.content[0].text;
      assert.ok(text.length <= budget, `compressToolCallResult length ${text.length} exceeded budget ${budget}`);
      const wrappedParsed = JSON.parse(text);
      if (budget >= 22) {
        assert.equal(wrappedParsed.__truncated__, true);
      } else if (budget >= 2) {
        assert.deepEqual(wrappedParsed, kind === "array" ? [] : {});
      } else {
        assert.equal(wrappedParsed, 0);
      }
    }
  }
});

test("multi-block compression preserves valid JSON during collapsed-block space reclamation", async () => {
  const { compressToolCallResult } = await import("../backend/gateway-output.mjs");
  const raw = {
    content: [
      { type: "text", text: JSON.stringify({ a: "x".repeat(1000) }) },
      { type: "text", text: "ok" },
    ],
  };
  for (const budget of [64, 80, 96, 100, 128, 256]) {
    const res = compressToolCallResult(raw, budget);
    assert.equal(res.compressed, true);
    const totalChars = res.result.content
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .reduce((sum, b) => sum + b.text.length, 0);
    assert.ok(totalChars <= budget, `total chars ${totalChars} exceeded budget ${budget}`);
    assert.doesNotThrow(
      () => JSON.parse(res.result.content[0].text),
      `block 0 must remain valid JSON for budget ${budget}, got: ${res.result.content[0].text}`,
    );
  }
});
