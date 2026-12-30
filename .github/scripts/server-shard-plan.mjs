import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import weights from "./server-shard-weights.json" with { type: "json" };

// Mirror Node 26's default test discovery (type stripping enabled). Keep helpers too.
export function discover(root) {
  const files = globSync("**/{test,test/**/*,test-*,*[._-]test}.{js,mjs,cjs,ts,mts,cts}", {
    cwd: root, exclude: name => name === "node_modules"
  });
  for (const file of files) {
    // Node treats CLI paths as glob patterns. Never pass options or pattern syntax.
    assert.match(file, /^(?!-)[\p{L}\p{N}._/ +@-]+$/u, "Unsupported test path");
    assert.ok(lstatSync(path.join(root, file)).isFile(), "Expected a regular test file");
  }
  return files;
}

// Frozen 2026-12-28 medians in seconds. Reserve shard one's serial browser steps.
export function plan(files, total, seconds = weights, reserve = 237.5) {
  assert.ok(Number.isSafeInteger(total) && total > 0 && files.length >= total, "Empty shard");
  assert.equal(new Set(files).size, files.length, "Duplicate test path");
  const load = Array(total).fill(0);
  load[0] = reserve;
  const shards = Array.from({ length: total }, () => []);
  const weight = file => seconds[file] ?? 1;
  for (const file of files.toSorted().sort((a, b) => weight(b) - weight(a))) {
    const index = load.indexOf(Math.min(...load));
    shards[index].push(file);
    load[index] += weight(file);
  }
  assert.ok(shards.every(shard => shard.length), "Empty shard");
  return shards.map(shard => shard.sort());
}

export function verify(planFiles, manifests) {
  assert.equal(manifests.length, planFiles.length);
  for (const [index, manifest] of manifests.entries()) {
    assert.equal(manifest.total, planFiles.length);
    assert.equal(manifest.shard, index + 1);
    assert.deepEqual(manifest.testFiles, planFiles[index], "Shard arguments differ from the candidate plan");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const discovered = discover("server");
  const tracked = new Set(execFileSync("git", ["ls-files", "-z", "--", "server"], { encoding: "utf8" }).split("\0"));
  for (const file of discovered) assert.ok(tracked.has("server/" + file), "Untracked test input: " + file);
  const shards = plan(discovered, 12);
  if (process.argv[2] === "verify") {
    const manifests = shards.map((_, i) =>
      JSON.parse(readFileSync(`server/coverage/shards/server-coverage-${i + 1}/manifest.json`, "utf8")));
    verify(shards, manifests);
    process.stdout.write(`Verified ${shards.flat().length} test files across ${shards.length} shards.\n`);
  } else {
    const files = shards[Number(process.argv[2]) - 1];
    assert.ok(files?.length, "Invalid shard");
    process.stdout.write(files.join("\n") + "\n");
  }
}
