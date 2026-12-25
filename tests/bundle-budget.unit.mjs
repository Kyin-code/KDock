import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const manifestPath = resolve(root, "dist", ".vite", "manifest.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const entry = manifest["index.html"];
assert.ok(entry?.isEntry, "Vite manifest has no index.html entry");

const chunks = [];
for (const [source, item] of Object.entries(manifest)) {
  if (!item.file.endsWith(".js")) continue;
  const bytes = await stat(resolve(root, "dist", item.file));
  const contents = await readFile(resolve(root, "dist", item.file));
  chunks.push({
    source,
    file: item.file,
    entry: !!item.isEntry,
    dynamic: !!item.isDynamicEntry,
    bytes: bytes.size,
    gzip: gzipSync(contents).length,
  });
}
chunks.sort((a, b) => b.bytes - a.bytes);

const entryChunk = chunks.find((chunk) => chunk.file === entry.file);
assert.ok(entryChunk, "entry JavaScript chunk is missing");
const dynamicChunks = chunks.filter((chunk) => chunk.dynamic);
const initialFiles = new Set();
function addInitial(key) {
  const item = manifest[key];
  if (!item || !item.file?.endsWith(".js") || initialFiles.has(item.file)) return;
  initialFiles.add(item.file);
  for (const dependency of item.imports || []) addInitial(dependency);
}
addInitial("index.html");
// The RX framing controls are imported during startup, so count that lazy
// chunk as part of the initial transfer rather than hiding it from the budget.
addInitial("src/rx-framing.js");
const initialChunks = chunks.filter((chunk) => initialFiles.has(chunk.file));
const initialBytes = initialChunks.reduce((total, chunk) => total + chunk.bytes, 0);
const initialGzip = initialChunks.reduce((total, chunk) => total + chunk.gzip, 0);

const lazySources = [
  "src/help-content.js",
  "src/help-view.js",
  "src/live-chart.js",
  "src/agent-visualize.js",
  "src/logic-analyzer.js",
  "src/runtime-graph.js",
  "src/tools-batch-calc.js",
  "src/app-update-ui.js",
  "src/transport-i18n.js",
  "node_modules/uplot/dist/uPlot.esm.js",
];
for (const source of lazySources) {
  assert.ok(
    dynamicChunks.some((chunk) => chunk.source.includes(source.replace("src/", "src/"))),
    `expected ${source} to be emitted as a lazy chunk`,
  );
}

// The initial UI should stay below Vite's default warning threshold. Page
// modules are loaded on first navigation, so they do not inflate startup parse.
assert.ok(
  entryChunk.bytes <= 500 * 1000,
  `entry chunk is ${(entryChunk.bytes / 1000).toFixed(2)} kB, expected <= 500 kB`,
);
assert.ok(
  entryChunk.bytes < chunks.reduce((total, chunk) => total + chunk.bytes, 0) * 0.75,
  "entry chunk still dominates all emitted JavaScript",
);
assert.ok(initialBytes <= 650 * 1000, `initial JavaScript is ${(initialBytes / 1000).toFixed(2)} kB, expected <= 650 kB`);
assert.ok(initialGzip <= 260 * 1000, `initial JavaScript gzip is ${(initialGzip / 1000).toFixed(2)} kB, expected <= 260 kB`);

// Wave 5 CSP hard gate: zero `data:text/css` in both `src/**` and emitted `dist/assets/*.js` chunks.
async function walkFiles(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const dataCssHits = [];
for (const file of await walkFiles(resolve(root, "src"))) {
  if (!/\.(?:m?js|css|html)$/i.test(file)) continue;
  const text = await readFile(file, "utf8");
  if (text.includes("data:text/css")) dataCssHits.push(relative(root, file).replace(/\\/g, "/"));
}
const distAssetsDir = resolve(root, "dist", "assets");
for (const entry of await readdir(distAssetsDir, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
  const full = join(distAssetsDir, entry.name);
  const text = await readFile(full, "utf8");
  if (text.includes("data:text/css")) dataCssHits.push(`dist/assets/${entry.name}`);
}
assert.deepEqual(dataCssHits, [], `Forbidden data:text/css inline CSS found: ${dataCssHits.join(", ")}`);

console.log(JSON.stringify({
  ok: true,
  dataTextCssCount: dataCssHits.length,
  entry: {
    file: entryChunk.file,
    kb: Number((entryChunk.bytes / 1000).toFixed(2)),
    gzipKb: Number((entryChunk.gzip / 1000).toFixed(2)),
  },
  initial: {
    kb: Number((initialBytes / 1000).toFixed(2)),
    gzipKb: Number((initialGzip / 1000).toFixed(2)),
    chunks: initialChunks.map((chunk) => chunk.file),
  },
  lazyChunks: dynamicChunks.length,
  chunks: chunks.map((chunk) => ({
    file: chunk.file,
    kb: Number((chunk.bytes / 1000).toFixed(2)),
    gzipKb: Number((chunk.gzip / 1000).toFixed(2)),
    dynamic: chunk.dynamic,
  })),
}, null, 2));
