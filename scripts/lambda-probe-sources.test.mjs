import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const probe = path.join(root, "probes/lambda");

// The probe builds addon sources in place with `#[path]`, so its Docker
// build context has to carry each of them, and its provenance has to hash
// them. A local `cargo build` doesn't need the first, so only CI noticed.
async function includedSources() {
  const sources = [];
  const srcDir = path.join(probe, "src");
  for (const name of await readdir(srcDir)) {
    if (!name.endsWith(".rs")) continue;
    const text = await readFile(path.join(srcDir, name), "utf8");
    for (const [, target] of text.matchAll(/#\[path = "([^"]+)"\]/g)) {
      sources.push(path.relative(root, path.resolve(srcDir, target)).split(path.sep).join("/"));
    }
  }
  return sources;
}

test("the probe's Docker build and provenance carry every addon source it includes", async () => {
  const sources = await includedSources();
  assert.ok(sources.length > 0, "the probe includes no addon sources");
  const dockerfile = await readFile(path.join(probe, "Dockerfile"), "utf8");
  // Windows checkouts may end lines with CRLF.
  const ignore = (await readFile(path.join(probe, "Dockerfile.dockerignore"), "utf8")).split(
    /\r?\n/,
  );
  const provenance = JSON.parse(await readFile(path.join(probe, "provenance.json"), "utf8"));
  const hashed = provenance.productionSources.map((source) => source.file);
  for (const source of sources) {
    assert.ok(
      dockerfile.includes(`COPY ${source} /build/${source}`),
      `Dockerfile doesn't copy ${source}`,
    );
    assert.ok(ignore.includes(`!${source}`), `Dockerfile.dockerignore doesn't allow ${source}`);
    assert.ok(hashed.includes(source), `provenance.json doesn't hash ${source}`);
  }
});
