import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

async function walk(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(full));
    else if (e.isFile()) out.push(full);
  }
  return out;
}

const SAFE_INTERP_EXPRS = [
  /^(?:escapeHtml|esc|en|T|pick|tr|uiText|rtZh|fmtBytes|encodeURIComponent|Number|String\s*\(\s*Number)\s*\(/,
  /^(?:icon|svgIcon|mkIcon)\s*\(/,
  /^[a-zA-Z0-9_$.]+\.(?:id|key|code|cls|className|icon|glyph|badge|count|length|total|index|idx|pct|width|height|size|kb|bytes|ms)$/,
  /^(?:i|idx|index|n|len|count|total|row|col|step|pct|w|h|x|y|size)(?:\s*[+\-*/]\s*\d+)?$/,
  /^(?:[a-zA-Z_$][\w$]*\s*\?\s*["'`][^"'`$]*["'`]\s*:\s*["'`][^"'`$]*["'`])$/,
];

// Per-expression audited HTML sinks (ZERO whole-file exemptions: adding any new dynamic HTML
// sink inside ANY of these files produces an unpinned hash and FAILS the gate immediately!).
const PINNED_SAFE_HTML_SINKS = new Set([
  "src/agent-info-panel.js#57a320dc6fdaf0f9", // row("上下文", ...) pre-escaped stats
  "src/agent-info-panel.js#43cccaedcafe69f5", // numeric ctx-bar width segments
  "src/agent-info-panel.js#529e2cf6cfbf040e", // escapeHtml(reasoningName(...)) + en(...)
  "src/agent-preview.js#7cbd0ee7b22c0899",    // api.markdown(value) sanitized renderer
  "src/agent-session-status.js#8b272b245e40b489", // static status SVG path
  "src/agent-talk-rooms.js#6ab13c9dffd9f804", // static Talk room layout skeleton
  "src/agent-talk.js#2718865910bbe0f3",       // static Talk workspace skeleton (full statement hash, with #talk-diff-btn & #talk-diff-host)
  "src/debug-page.js#b060fd71e331609d",       // fmt(r) pre-escaped debug rows
  "src/flash-page.js#0e9bf99dcfcf6faf",       // pre-escaped flash log html
  "src/i18n.js#f071dd26662c177a",             // restores static index.html dataset.zhHtml
  "src/i18n.js#8a3b24dbf05b9787",             // restores static index.html dataset.zhHtml
  "src/logic-analyzer.js#75474e5750c6dbba",   // numeric ruler ticks & textHtml
  "src/logic-analyzer.js#12d77630873d1675",   // pre-escaped cursor badgeHtml
  "src/main.js#2b2dd7ce660921bd",             // termRender() pre-escaped terminal rows
  "src/main.js#7fca2626f0ef742d",             // lineRows(...) pre-escaped log lines
  "src/main.js#3d7c64c0594a40a9",             // escapeHtml + numeric request counter
  "src/main.js#83b2647f67eb588c",             // logRowHtml(sqLogNo, escapeHtml(...))
  "src/main.js#fd44cffd1120277e",             // numeric agUnread badge
  "src/main.js#920c4f099629dc6d",             // agMd(text) sanitized markdown
  "src/main.js#06b856a939cd0d7a",             // numeric approval badge
  "src/notify.js#fb250eda9623672a",           // static ICONS[level] SVG lookup
  "src/skills-mcp-studio.js#79f667fbf534fa3e", // static editor header + pick(...)
  "src/skills-mcp-studio.js#25947857bf32c343", // static toolbar + esc(...)
  "src/skills-mcp-studio.js#b12fe4f21a0fbc2e", // esc(a.slug) archive card
  "src/skills-mcp-studio.js#5c75e57b5fcd138d", // static empty state + pick(...)
  "src/skills-mcp-studio.js#e7d46ed555a5e2d3", // esc(...) skill card
  "src/skills-mcp-studio.js#c9da41dac4a77c3b", // static AGENTS.md banner
  "src/skills-mcp-studio.js#abf35fc61e17d5c0", // static slash editor header
  "src/skills-mcp-studio.js#d6e05cffeed09c5d", // static slash toolbar
  "src/skills-mcp-studio.js#3a2b7270d3f95e72", // static studio tabs
  "src/skills-mcp-studio.js#58999d2016efec02", // static MCP editor header
  "src/skills-mcp-studio.js#8bd287cbf5d1c3fa", // esc(s.id) MCP json preview
  "src/skills-mcp-studio.js#a50af1b28264eb2f", // static MCP toolbar
  "src/skills-mcp-studio.js#1e5cd7a237251278", // esc(...) MCP server card
  "src/theme-studio.js#c906ee89c0df2553",     // preset color swatch CSS custom properties
  "src/theme-studio.js#9004f8beb653e533",     // static scene gallery section
  "src/tools-batch-calc.js#d4a68a0993cc4333", // pre-escaped highlight marks
  "src/tools-batch-calc.js#5fbc917aab2bf754", // numeric line-number gutter html
  "src/transfer-tabs.js#08c19835b31ae36d",    // pre-escaped lineRows(snapshot[i])
]);

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

function splitTopLevelPlus(expr) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = "";
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "+" && depth === 0) {
      parts.push(expr.slice(start, i).trim());
      start = i + 1;
    } else if (ch === ";" && depth === 0) {
      parts.push(expr.slice(start, i).trim());
      return parts.filter(Boolean);
    }
  }
  parts.push(expr.slice(start).trim());
  return parts.filter(Boolean);
}

function splitTopLevelTernary(expr) {
  let depth = 0;
  let quote = "";
  let qPos = -1;
  let ternaryDepth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0) {
      if (ch === "?" && expr[i + 1] !== "." && expr[i + 1] !== "?") {
        if (qPos < 0) qPos = i;
        ternaryDepth++;
      } else if (ch === ":" && qPos >= 0) {
        ternaryDepth--;
        if (ternaryDepth === 0) {
          return [expr.slice(qPos + 1, i).trim(), expr.slice(i + 1).trim()];
        }
      }
    }
  }
  return null;
}

function extractTemplateExprs(snippet) {
  const exprs = [];
  let i = 0;
  while (i < snippet.length) {
    if (snippet[i] === "$" && snippet[i + 1] === "{") {
      let depth = 1;
      let j = i + 2;
      while (j < snippet.length && depth > 0) {
        if (snippet[j] === "{") depth++;
        else if (snippet[j] === "}") depth--;
        j++;
      }
      exprs.push(snippet.slice(i + 2, j - 1).trim());
      i = j;
    } else {
      i++;
    }
  }
  return exprs;
}

function isSafeHtmlTerm(term) {
  const t = term.replace(/;+$/, "").trim();
  if (!t) return true;
  if (t.startsWith("(") && t.endsWith(")")) {
    const inner = t.slice(1, -1).trim();
    if (isSafeHtmlTerm(inner)) return true;
  }
  if (/^'(?:[^'\\]|\\.)*'$/.test(t) || /^"(?:[^"\\]|\\.)*"$/.test(t)) return true;
  if (/^(?:rtZh|en|T|pick|tr|uiText|escapeHtml|esc|fmtBytes)\s*\(/.test(t)) return true;
  if (t.startsWith("`") && t.endsWith("`")) {
    const exprs = extractTemplateExprs(t);
    return exprs.every((ex) => SAFE_INTERP_EXPRS.some((re) => re.test(ex)));
  }
  const branches = splitTopLevelTernary(t);
  if (branches) {
    return branches.every((b) => splitTopLevelPlus(b).every((part) => isSafeHtmlTerm(part)));
  }
  return false;
}

function readBalancedStatement(lines, startIdx, firstRhs) {
  let stmt = firstRhs;
  let depth = 0;
  let quote = "";
  const templateBraceDepths = [];
  const scanChunk = (chunk) => {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (quote === "`") {
        if (ch === "\\") { i++; continue; }
        if (ch === "`") { quote = ""; continue; }
        if (ch === "$" && chunk[i + 1] === "{") {
          templateBraceDepths.push(depth);
          depth++;
          quote = "";
          i++;
          continue;
        }
        continue;
      }
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
      } else if (ch === "(" || ch === "[" || ch === "{") {
        depth++;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        depth = Math.max(0, depth - 1);
        if (ch === "}" && templateBraceDepths.length && depth === templateBraceDepths[templateBraceDepths.length - 1]) {
          templateBraceDepths.pop();
          quote = "`";
        }
      } else if (ch === ";" && depth === 0 && !templateBraceDepths.length) {
        return true;
      }
    }
    return false;
  };
  if (scanChunk(firstRhs)) return { stmt, closed: true };
  for (let k = startIdx + 1; k < lines.length; k++) {
    stmt += "\n" + lines[k];
    if (scanChunk(lines[k])) return { stmt, closed: true };
  }
  const balanced = depth === 0 && !quote && templateBraceDepths.length === 0;
  return { stmt, closed: balanced };
}

function hashStatement(stmt) {
  const norm = stmt.replace(/\s+/g, " ").trim();
  return createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

const PRIVATE_AGENT_URL_RE = /https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/agent\/[a-f0-9]{16,}/i;
const DANGEROUS_URI_RE = /(?:href|src)\s*=\s*["'`]\s*(?:javascript:|data:text\/html)/i;
const DANGEROUS_SINK_PROTO_RE = /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b[^;\n]*(?:javascript:|data:text\/html|<script\b|onerror\s*=|onload\s*=)/i;

function auditJsSource(rel, raw) {
  const found = [];
  let sinks = 0;
  let pinnedHits = 0;

  // 1. Zero private KDock Talk room URL leaks
  if (PRIVATE_AGENT_URL_RE.test(raw)) {
    found.push({ file: rel, rule: "no-private-agent-url", detail: "Found hardcoded localhost/127.0.0.1 /agent/<token> URL" });
  }
  // 2. Zero data:text/css
  if (raw.includes("data:text/css")) {
    found.push({ file: rel, rule: "no-data-text-css", detail: "Forbidden data:text/css inline stylesheet" });
  }
  if (!/\.m?js$/i.test(rel)) return { found, sinks, pinnedHits };

  const code = stripComments(raw);
  const lines = code.split("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const lineNo = idx + 1;

    // 3. No outerHTML anywhere in src/**/*.js
    if (/\.outerHTML\b/.test(line)) {
      found.push({ file: rel, line: lineNo, rule: "no-outerHTML", detail: line.trim() });
    }

    // 4. No dangerous URI schemes or inline script/handler injections
    if (DANGEROUS_URI_RE.test(line) || DANGEROUS_SINK_PROTO_RE.test(line)) {
      found.push({ file: rel, line: lineNo, rule: "no-dangerous-html-uri", detail: line.trim() });
    }

    // 5. Per-expression audit of EVERY innerHTML / insertAdjacentHTML sink (no whole-file exemptions!)
    const innerMatch = /\.innerHTML\s*\+?=\s*/.exec(line);
    const adjMatch = /\.insertAdjacentHTML\s*\(/.exec(line);
    if (!innerMatch && !adjMatch) continue;
    sinks++;

    const rhs = innerMatch
      ? line.slice(innerMatch.index + innerMatch[0].length).trim()
      : line.slice(adjMatch.index).trim();

    // Always allow empty clearing `.innerHTML = ""` / `''` / ``
    if (innerMatch && /^(?:""|''|``)\s*(?:;|\}|$)/.test(rhs)) continue;

    const { stmt, closed } = readBalancedStatement(lines, idx, rhs);
    if (!closed) {
      found.push({
        file: rel,
        line: lineNo,
        rule: "unclosed-html-statement",
        detail: `Unbalanced/unterminated HTML statement starting at line ${lineNo}: ${line.trim().slice(0, 120)}`,
      });
      continue;
    }
    const terms = innerMatch ? splitTopLevelPlus(stmt) : [];
    const safeByAst = Boolean(innerMatch) && terms.length > 0 && terms.every((t) => isSafeHtmlTerm(t));
    if (safeByAst) continue;

    const pinKey = `${rel}#${hashStatement(stmt)}`;
    if (PINNED_SAFE_HTML_SINKS.has(pinKey)) {
      pinnedHits++;
      continue;
    }

    const badTerms = terms.filter((t) => !isSafeHtmlTerm(t));
    found.push({
      file: rel,
      line: lineNo,
      rule: "unsafe-html-sink",
      pinKey,
      detail: badTerms.length ? `Unpinned/unescaped HTML term(s): ${badTerms.join(" | ").slice(0, 140)}` : line.trim().slice(0, 140),
    });
  }
  return { found, sinks, pinnedHits };
}

function parseCspDirectives(csp) {
  const directives = new Map();
  const rawParts = String(csp || "").split(";").map((s) => s.trim()).filter(Boolean);
  for (const part of rawParts) {
    const tokens = part.split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const name = tokens[0].toLowerCase();
    if (directives.has(name)) {
      throw new Error(`Duplicate CSP directive: ${name}`);
    }
    directives.set(name, tokens.slice(1));
  }
  return directives;
}

function validateCsp(csp) {
  const errors = [];
  let dirs;
  try {
    dirs = parseCspDirectives(csp);
  } catch (err) {
    return { ok: false, errors: [String(err?.message || err)], directives: {} };
  }

  const checkExact = (name, expected) => {
    const actual = dirs.get(name);
    if (!actual) {
      errors.push(`Missing CSP directive: ${name}`);
      return;
    }
    const normActual = [...new Set(actual)].sort();
    const normExp = [...expected].sort();
    if (normActual.length !== normExp.length || normActual.some((v, i) => v !== normExp[i])) {
      errors.push(`CSP ${name} must be strictly [${normExp.join(" ")}], got [${actual.join(" ")}]`);
    }
  };

  checkExact("default-src", ["'self'"]);
  checkExact("script-src", ["'self'"]);
  checkExact("object-src", ["'none'"]);
  checkExact("frame-src", ["'none'"]);

  const styleSrc = dirs.get("style-src");
  if (!styleSrc || !styleSrc.includes("'self'")) {
    errors.push(`CSP style-src must include 'self', got [${(styleSrc || []).join(" ")}]`);
  } else {
    for (const bad of ["data:", "*", "http:", "https:", "'unsafe-eval'"]) {
      if (styleSrc.includes(bad)) errors.push(`CSP style-src forbids ${bad}`);
    }
  }

  const connectSrc = dirs.get("connect-src");
  if (!connectSrc || !connectSrc.includes("'self'")) {
    errors.push(`CSP connect-src must include 'self'`);
  } else {
    for (const bad of ["*", "data:"]) {
      if (connectSrc.includes(bad)) errors.push(`CSP connect-src forbids ${bad}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    directives: Object.fromEntries(dirs),
  };
}

// =========================================================================
// Built-in negative self-tests (CR #571-5):
//   1. Unescaped HTML in a brand-new file MUST FAIL
//   2. NEW dynamic HTML added inside a previously audited file (`src/main.js`, `src/agent-talk.js`) MUST FAIL
//   3. Dangerous URI / outerHTML / private agent URL MUST FAIL
//   4. Weakened CSP directives (`script-src 'self' 'unsafe-inline'`, extra host, `unsafe-eval`, `style-src data:`) MUST FAIL
// =========================================================================
{
  const badNewFile = auditJsSource("src/fake.js", "el.innerHTML = `<div>${userInput}</div>`;");
  assert.ok(badNewFile.found.some((v) => v.rule === "unsafe-html-sink"), "must flag unescaped innerHTML in new file");

  const badInMain = auditJsSource("src/main.js", "box.innerHTML = `<span>${untrustedBanner}</span>`;");
  assert.ok(badInMain.found.some((v) => v.rule === "unsafe-html-sink"), "must flag NEW dynamic innerHTML inside src/main.js (zero whole-file exemption)");

  const badInTalk = auditJsSource("src/agent-talk.js", 'panel.insertAdjacentHTML("beforeend", dynamicPayload);');
  assert.ok(badInTalk.found.some((v) => v.rule === "unsafe-html-sink"), "must flag NEW dynamic insertAdjacentHTML inside src/agent-talk.js");

  // CR #637: Multi-line HTML template mutation AFTER line 120 MUST change statement hash & FAIL gate!
  const padLines = Array.from({ length: 135 }, (_, i) => `  <div data-row="${i}">ok</div>`).join("\n");
  const longBase = `el.innerHTML = \`\n${padLines}\n  <span>\${safeTail}</span>\n\`;`;
  const longMutated = `el.innerHTML = \`\n${padLines}\n  <span>\${injectedAfterLine120}</span>\n\`;`;
  const baseAudit = auditJsSource("src/agent-talk.js", longBase);
  const mutatedAudit = auditJsSource("src/agent-talk.js", longMutated);
  assert.ok(baseAudit.found.some((v) => v.rule === "unsafe-html-sink"), "long template must be audited");
  assert.ok(mutatedAudit.found.some((v) => v.rule === "unsafe-html-sink"), "mutation after line 120 must fail security gate");
  assert.notEqual(
    baseAudit.found[0].pinKey,
    mutatedAudit.found[0].pinKey,
    "Changes after line 120 MUST alter full-statement SHA-256 pin (no 120-line truncation!)",
  );

  // Unterminated/unbalanced HTML statement must fail explicitly (never silently truncate)
  const unclosedAudit = auditJsSource("src/fake.js", "el.innerHTML = `<div>unterminated");
  assert.ok(unclosedAudit.found.some((v) => v.rule === "unclosed-html-statement"), "unterminated HTML template must fail explicitly");

  const badUri = auditJsSource("src/fake.js", 'el.innerHTML = "<a href=\\"javascript:alert(1)\\">x</a>";');
  assert.ok(badUri.found.some((v) => v.rule === "no-dangerous-html-uri"), "must flag javascript: URI in HTML sink");

  const badOuter = auditJsSource("src/fake.js", "el.outerHTML = x;");
  assert.ok(badOuter.found.some((v) => v.rule === "no-outerHTML"), "must flag outerHTML");

  const badUrl = auditJsSource("src/fake.js", 'const u = "http://127.0.0.1:9139/agent/0123456789abcdef0123456789abcdef";');
  assert.ok(badUrl.found.some((v) => v.rule === "no-private-agent-url"), "must flag private /agent/<token> URL");

  const cspInline = validateCsp("default-src 'self'; style-src 'self'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'none'; object-src 'none'");
  assert.equal(cspInline.ok, false, "CSP parser must reject script-src 'unsafe-inline'");

  const cspHost = validateCsp("default-src 'self'; style-src 'self'; script-src 'self' https://evil.test; connect-src 'self'; frame-src 'none'; object-src 'none'");
  assert.equal(cspHost.ok, false, "CSP parser must reject extra script-src host");

  const cspEval = validateCsp("default-src 'self'; style-src 'self'; script-src 'self' 'unsafe-eval'; connect-src 'self'; frame-src 'none'; object-src 'none'");
  assert.equal(cspEval.ok, false, "CSP parser must reject script-src 'unsafe-eval'");

  const cspDataStyle = validateCsp("default-src 'self'; style-src 'self' data:; script-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'");
  assert.equal(cspDataStyle.ok, false, "CSP parser must reject style-src data:");
}

const violations = [];
const srcFiles = (await walk(resolve(root, "src"))).filter((f) => /\.(?:m?js|css|html)$/i.test(f));
let sinkCount = 0;
let pinnedCount = 0;

for (const file of srcFiles) {
  const rel = relative(root, file).replace(/\\/g, "/");
  const raw = await readFile(file, "utf8");
  const { found, sinks, pinnedHits } = auditJsSource(rel, raw);
  sinkCount += sinks;
  pinnedCount += pinnedHits;
  violations.push(...found);
}

// 6. Check tests/** for accidental private room URL leaks (excluding this script itself)
const testFiles = (await walk(resolve(root, "tests"))).filter((f) => /\.(?:m?js|html|json)$/i.test(f));
for (const file of testFiles) {
  const rel = relative(root, file).replace(/\\/g, "/");
  if (rel === "tests/v5-static-security.mjs") continue;
  const raw = await readFile(file, "utf8");
  if (PRIVATE_AGENT_URL_RE.test(raw)) {
    violations.push({ file: rel, rule: "no-private-agent-url", detail: "Found hardcoded private /agent/<token> URL in test file" });
  }
}

// 7. Verify src-tauri/tauri.conf.json main window 900x600 minimum & full CSP directive parsing
const tauriConf = JSON.parse(await readFile(resolve(root, "src-tauri", "tauri.conf.json"), "utf8"));
const mainWin = (tauriConf?.app?.windows || []).find((w) => w.label === "main");
assert.ok(mainWin, "tauri.conf.json missing main window definition");
assert.equal(mainWin.minWidth, 900, `main window minWidth must be 900, got ${mainWin.minWidth}`);
assert.equal(mainWin.minHeight, 600, `main window minHeight must be 600, got ${mainWin.minHeight}`);
assert.ok(mainWin.width >= 900 && mainWin.height >= 600, `main window initial size ${mainWin.width}x${mainWin.height} below 900x600`);
assert.equal(mainWin.resizable, true, "main window must remain resizable");

const cspAudit = validateCsp(tauriConf?.app?.security?.csp || "");
assert.equal(cspAudit.ok, true, `CSP directive check failed:\n${cspAudit.errors.join("\n")}`);

assert.deepEqual(
  violations,
  [],
  `Static security gate failed with ${violations.length} violation(s):\n${JSON.stringify(violations, null, 2)}`,
);

console.log(JSON.stringify({
  ok: true,
  suite: "v5-static-security",
  scannedSrcFiles: srcFiles.length,
  scannedTestFiles: testFiles.length,
  auditedHtmlSinks: sinkCount,
  pinnedSafeSinks: pinnedCount,
  wholeFileExemptions: 0,
  mainWindow: {
    width: mainWin.width,
    height: mainWin.height,
    minWidth: mainWin.minWidth,
    minHeight: mainWin.minHeight,
  },
  cspDirectives: cspAudit.directives,
  violations: 0,
}, null, 2));
