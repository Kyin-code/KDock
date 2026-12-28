import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { shouldYieldDialogEscape } from "../src/dialog-focus.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

// 1. Layered Escape: help search with text must clear before dismissing help modal.
{
  const helpSearch = { value: "串口" };
  const helpBox = {
    querySelector: (sel) => (sel === "#help-search" ? helpSearch : null),
  };
  const doc = {
    activeElement: helpSearch,
    querySelector: () => null,
  };
  assert.equal(
    shouldYieldDialogEscape(helpBox, doc),
    true,
    "Escape must yield to non-empty focused #help-search before closing #help-modal",
  );
  helpSearch.value = "";
  assert.equal(
    shouldYieldDialogEscape(helpBox, doc),
    false,
    "Empty #help-search should allow Escape to close #help-modal",
  );
}

// 2. Layered Escape: Top-Layer native <dialog open> blocks background modal dismissal.
{
  const modalBox = { querySelector: () => null };
  const docWithNative = {
    activeElement: null,
    querySelector: (sel) => (sel === "dialog[open]" ? {} : null),
  };
  assert.equal(
    shouldYieldDialogEscape(modalBox, docWithNative),
    true,
    "Top-Layer native <dialog open> must prevent underlying modal from handling Escape",
  );
}

// 3. Layered Escape: open popover / expanded settings search / agselect-menu inside modal yields Escape.
{
  const boxWithMenu = {
    querySelector: (sel) => (sel.includes(".agselect-menu") ? {} : null),
  };
  const doc = { activeElement: null, querySelector: () => null };
  assert.equal(
    shouldYieldDialogEscape(boxWithMenu, doc),
    true,
    "Open dropdown/popover inside modal must handle Escape before closing modal",
  );
}

// 4. CSS architecture invariants: modular entry, preserved theme-palettes, resolved-theme migration,
//    z-index ordering, no appearance:auto regression, no duplicate #nav-settings.
{
  const [entryCss, tokensCss, legacyCss, primitivesCss, glassCss, html, talkCss, talkAccessCss, approvalCss] =
    await Promise.all([
      readFile(resolve(root, "src/styles.css"), "utf8"),
      readFile(resolve(root, "src/styles/tokens.css"), "utf8"),
      readFile(resolve(root, "src/styles/legacy-pages.css"), "utf8"),
      readFile(resolve(root, "src/styles/primitives.css"), "utf8"),
      readFile(resolve(root, "src/styles/glass-scenes.css"), "utf8"),
      readFile(resolve(root, "index.html"), "utf8"),
      readFile(resolve(root, "src/agent-talk.css"), "utf8"),
      readFile(resolve(root, "src/agent-talk-access.css"), "utf8"),
      readFile(resolve(root, "src/agent-approval-center.css"), "utf8"),
    ]);

  const imports = [...entryCss.matchAll(/@import\s+"([^"]+)";/g)].map((m) => m[1]);
  assert.deepEqual(imports, [
    "./styles/tokens.css",
    "./theme-palettes.css",
    "./styles/legacy-pages.css",
    "./styles/primitives.css",
    "./styles/glass-scenes.css",
    "./styles/interface.css",
  ], "src/styles.css must preserve exact modular cascade order");

  assert.doesNotMatch(legacyCss, /\[data-theme="light"\]/, "legacy-pages.css must not keep [data-theme=\"light\"]");
  assert.doesNotMatch(legacyCss, /prefers-color-scheme\s*:\s*light/, "legacy-pages.css must not keep prefers-color-scheme: light component overrides");
  assert.doesNotMatch(primitivesCss, /\[data-theme="light"\]/, "primitives.css must use [data-resolved-theme=\"light\"]");
  assert.doesNotMatch(glassCss, /\[data-theme="light"\]/, "glass-scenes.css must use [data-resolved-theme=\"light\"]");
  assert.match(
    tokensCss,
    /:root\[data-theme="light"\]:not\(\[data-resolved-theme="dark"\]\)/,
    "tokens.css FOUC fallback must yield whenever data-resolved-theme=\"dark\" is set",
  );

  const zOf = (name) => {
    const m = tokensCss.match(new RegExp(`--z-${name}:\\s*(\\d+);`));
    assert.ok(m, `missing --z-${name} token`);
    return Number(m[1]);
  };
  assert.ok(zOf("sticky") < zOf("popover"));
  assert.ok(zOf("popover") < zOf("dropdown"));
  assert.ok(zOf("dropdown") < zOf("modal"));
  assert.ok(zOf("modal") < zOf("modal-dropdown"));
  assert.ok(zOf("modal-dropdown") < zOf("overlay-modal"));
  assert.ok(zOf("overlay-modal") < zOf("toast"));
  assert.ok(zOf("toast") < zOf("tooltip"));

  // Residual hardcoded z-index layers must use unified --z-* tokens.
  assert.match(legacyCss, /\.xfer-ctxmenu\s*\{[^}]*z-index:\s*var\(--z-dropdown\)/, ".xfer-ctxmenu must use var(--z-dropdown)");
  assert.match(legacyCss, /\.tb-menu-pop\s*\{[^}]*z-index:\s*var\(--z-dropdown\)/, ".tb-menu-pop must use var(--z-dropdown)");
  assert.match(legacyCss, /\.context-help\s*\{[^}]*z-index:\s*var\(--z-modal-dropdown\)/, ".context-help must use var(--z-modal-dropdown)");

  // Narrow viewport <= 720px must keep #tb-settings icon visible and collapse only its text label.
  assert.match(
    legacyCss,
    /@container app \(max-width: 720px\)\s*\{[\s\S]*?#tb-settings \.tbs-txt\s*\{\s*display:\s*none;\s*\}/,
    "narrow <= 720px layout must hide only #tb-settings .tbs-txt while keeping the settings icon button accessible",
  );
  assert.doesNotMatch(
    legacyCss,
    /@container app \(max-width: 720px\)\s*\{[\s\S]*?#tb-settings,\s*\.tb-btn\s*\{\s*display:\s*none/,
    "narrow <= 720px layout must never hide #tb-settings itself",
  );

  // Unified button tokens must not be wrapped in zero-specificity :where().
  assert.doesNotMatch(primitivesCss, /:where\(\.btn\b/, "primitives.css button rules must not use zero-specificity :where(.btn)");
  assert.match(primitivesCss, /\.btn\.small\s*\{[^}]*height:\s*var\(--ctl-h-sm\)/, "primitives.css .btn.small must enforce var(--ctl-h-sm)");

  // Talk checkbox exclusion and select background-color preservation (never wiping custom chevron).
  assert.match(
    talkCss,
    /#talk-root\s+:is\(input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\),\s*select,\s*textarea\)/,
    "agent-talk.css must exclude checkbox/radio from full-width input styling",
  );
  assert.match(
    talkCss,
    /#talk-root\s+:is\(input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\),\s*select,\s*textarea\)\s*\{[^}]*background-color:/,
    "agent-talk.css shared control rule must use background-color so select chevron is preserved",
  );
  assert.doesNotMatch(
    talkCss,
    /\[data-glass="1"\]\s+#talk-root\s+:is\([^)]*select[^)]*\)\s*\{[^}]*\bbackground\s*:/,
    "agent-talk.css glass rule for selects must use background-color instead of background shorthand",
  );
  assert.match(
    approvalCss,
    /#ag-approval-center\s+select\s*\{[^}]*background-color:/,
    "agent-approval-center.css select must use background-color so custom chevron is preserved",
  );
  assert.doesNotMatch(
    approvalCss,
    /#ag-approval-center\s+select\s*\{[^}]*\bbackground\s*:/,
    "agent-approval-center.css select must not reset background-image via background shorthand",
  );

  for (const [name, css] of [
    ["agent-talk.css", talkCss],
    ["agent-talk-access.css", talkAccessCss],
    ["agent-approval-center.css", approvalCss],
  ]) {
    assert.doesNotMatch(css, /appearance\s*:\s*auto/, `${name} must not override unified controls with appearance:auto`);
  }

  assert.doesNotMatch(html, /id="nav-settings"/, "redundant bottom-left #nav-settings must be removed");
  assert.match(html, /id="tb-settings"/, "top-bar #tb-settings must be preserved");

  // Phase 1 final cleanups + Phase 2A structural contracts:
  assert.match(html, /id="dbg-gdb-start"[^>]*\bdisabled\b/, "#dbg-gdb-start must default to disabled in index.html");
  assert.match(html, /id="dbg-server-start"[^>]*\bdisabled\b/, "#dbg-server-start must default to disabled in index.html");
  assert.match(
    talkCss,
    /#talk-root\s+#talk-view-tools\s+select\s*\{[^}]*padding:\s*3px\s+(?:2[6-9]|[3-9]\d)px\s+3px\s+8px/,
    "Talk view-tools member-scope select must reserve >=26px right padding for chevron",
  );
  assert.match(
    talkCss,
    /#talk-root\s+#talk-scope-list\s+select\s*\{[^}]*padding:\s*4px\s+(?:2[6-9]|[3-9]\d)px\s+4px\s+8px/,
    "Talk per-member scope select must reserve >=26px right padding for chevron",
  );
  assert.match(
    talkAccessCss,
    /#talk-root\s+#talk-scopes\s+\.talk-scope-actions\s+select\s*\{[^}]*padding:\s*4px\s+(?:2[6-9]|[3-9]\d)px\s+4px\s+8px/,
    "Talk batch-scope select must reserve >=26px right padding for chevron",
  );
  const captureJs = await readFile(new URL("../src/capture-page.js", import.meta.url), "utf8");
  assert.match(
    captureJs,
    /listenerUnlistens[\s\S]{0,600}for\s*\(const evName of added\)/,
    "capture-page.js ensureListeners must track unlistens and roll back on partial failure",
  );
  assert.doesNotMatch(
    legacyCss,
    /^\.btn\.(?:small|lg|tiny)\s*\{[^}]*height:/m,
    "legacy-pages.css must not duplicate .btn.small/.lg/.tiny height declarations (unified in primitives.css)",
  );
  assert.match(html, /id="out-dir"[\s\S]{0,160}<svg class="ofi"[\s\S]{0,80}#ni-files/, "#out-dir must use SVG sprite #ni-files instead of emoji");
  assert.doesNotMatch(html, /id="rx-edge"|id="tx-edge"/, "redundant #rx-edge/#tx-edge handles must be unified into single #rx-grip splitter");
  assert.match(html, /id="rx-grip"[^>]*role="separator"/, "single #rx-grip horizontal splitter must have separator role");
}

console.log(JSON.stringify({ ok: true, dialogFocus: true, cssArchitecture: true }));
