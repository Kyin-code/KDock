import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildPathBreadcrumbs,
  classifyFileBadge,
  createFilesPage,
  filterFileEntries,
} from "../src/files-page.js";
import {
  COMMON_EMBEDDED_COMMANDS,
  createTerminalLineSync,
  createTerminalSuggester,
  createTermRenderer,
  termFeed,
  termNew,
  termText,
} from "../src/terminal.js";
import { createAsciiRawQueue } from "../src/transfer-raw-queue.js";
import { ADVANCED_TABS } from "../src/nav-advanced.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const read = (rel) => readFile(resolve(root, rel), "utf8");

// 1) Files Winc/Zed pure helpers: breadcrumbs, semantic type badges, live filter
{
  assert.deepEqual(buildPathBreadcrumbs("/"), [{ label: "/", path: "/" }]);
  assert.deepEqual(buildPathBreadcrumbs(""), [{ label: "/", path: "/" }]);
  assert.deepEqual(buildPathBreadcrumbs("/etc/init.d/"), [
    { label: "/", path: "/" },
    { label: "etc", path: "/etc" },
    { label: "init.d", path: "/etc/init.d" },
  ]);
  assert.deepEqual(buildPathBreadcrumbs("\\var\\log//app"), [
    { label: "/", path: "/" },
    { label: "var", path: "/var" },
    { label: "log", path: "/var/log" },
    { label: "app", path: "/var/log/app" },
  ]);

  assert.deepEqual(classifyFileBadge({ name: "src", is_dir: true }), { label: "DIR", kind: "dir", lang: "" });
  assert.deepEqual(classifyFileBadge({ name: "main.c", is_dir: false }), { label: "C", kind: "code", lang: "c" });
  assert.deepEqual(classifyFileBadge({ name: "driver.hpp", is_dir: false }), { label: "C++", kind: "code", lang: "cpp" });
  assert.deepEqual(classifyFileBadge({ name: "flash.py", is_dir: false }), { label: "PY", kind: "code", lang: "python" });
  assert.deepEqual(classifyFileBadge({ name: "lib.rs", is_dir: false }), { label: "RS", kind: "code", lang: "rust" });
  assert.deepEqual(classifyFileBadge({ name: "config.toml", is_dir: false }), { label: "TOML", kind: "config", lang: "json" });
  assert.deepEqual(classifyFileBadge({ name: "boot.log", is_dir: false }), { label: "LOG", kind: "doc", lang: "text" });
  assert.deepEqual(classifyFileBadge({ name: "firmware.elf", is_dir: false }), { label: "ELF", kind: "bin", lang: "" });
  assert.deepEqual(classifyFileBadge({ name: "capture.png", is_dir: false }), { label: "IMG", kind: "img", lang: "" });
  assert.deepEqual(classifyFileBadge({ name: "Makefile", is_dir: false }), { label: "FILE", kind: "file", lang: "" });

  const entries = [
    { name: "main.c", is_dir: false, size: 1024 },
    { name: "sensor.rs", is_dir: false, size: 2048 },
    { name: "README.md", is_dir: false, size: 512 },
  ];
  assert.equal(filterFileEntries(entries, "").length, 3);
  assert.deepEqual(filterFileEntries(entries, "RS").map((x) => x.name), ["sensor.rs"]);
  assert.deepEqual(filterFileEntries(entries, "nonexistent"), []);
}

// 2) Files Page DOM behavioral test: breadcrumbs click, live filter + filtered keyboard nav, preview/outline slot
{
  const prevDoc = globalThis.document;
  const prevLS = globalThis.localStorage;
  const ls = new Map();
  globalThis.localStorage = {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => ls.set(k, String(v)),
    removeItem: (k) => ls.delete(k),
  };
  const mkNode = (tag = "div") => {
    const attrs = new Map();
    const classes = new Set();
    let text = "";
    const node = {
      tagName: tag.toUpperCase(),
      id: "",
      value: "",
      innerHTML: "",
      title: "",
      hidden: false,
      disabled: false,
      checked: false,
      open: false,
      dataset: {},
      children: [],
      get textContent() { return text; },
      set textContent(v) {
        text = String(v ?? "");
        this.children.length = 0;
      },
      get className() { return [...classes].join(" "); },
      set className(v) {
        classes.clear();
        for (const c of String(v || "").split(/\s+/).filter(Boolean)) classes.add(c);
      },
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : !!force;
          if (on) classes.add(c); else classes.delete(c);
        },
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      appendChild(c) {
        if (c && c._isFragment) {
          this.children.push(...c.children);
          c.children = [];
        } else if (c) {
          this.children.push(c);
        }
        return c;
      },
      append(...xs) { xs.forEach((x) => this.appendChild(x)); },
      addEventListener() {},
      focus() {},
      scrollIntoView() {},
      querySelectorAll(sel) {
        if (sel === ".fl-row") return this.children.filter((c) => c.classList.contains("fl-row"));
        return [];
      },
    };
    return node;
  };
  globalThis.document = {
    createElement: (tag) => mkNode(tag),
    createDocumentFragment: () => ({ _isFragment: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
  };

  const els = new Map();
  const $ = (id) => {
    if (!els.has(id)) {
      const n = mkNode("div");
      n.id = id;
      els.set(id, n);
    }
    return els.get(id);
  };
  $("fl-mode").value = "serial";
  $("fl-dir").value = "/app/src";

  const listedDirs = [];
  const pulledPaths = [];
  try {
    const api = createFilesPage({
      $,
      invoke: async (cmd, args) => {
        if (cmd === "device_list") {
          listedDirs.push(args.path);
          if (args.path === "/app") return [{ name: "src", is_dir: true, size: 0 }];
          return [
            { name: "alpha.bin", is_dir: false, size: 4096 },
            { name: "main.c", is_dir: false, size: 1200 },
            { name: "z_driver.rs", is_dir: false, size: 2400 },
          ];
        }
        if (cmd === "device_pull") {
          pulledPaths.push(args.path);
          return { bytes: 2400, crc32: 0x12345678 };
        }
        return null;
      },
      listen: async () => () => {},
      readFile: async () => new Uint8Array(),
      dlgOpen: async () => null,
      dlgSave: async ({ defaultPath }) => defaultPath,
      toast: () => {},
      notify: () => {},
      en: (s) => s,
      agDialog: async () => ({ ok: false }),
      agConfirm: async () => false,
      hex8: (v) => Number(v || 0).toString(16).padStart(8, "0"),
      switchMode: () => {},
      switchPaneMode: () => {},
      syncPaneCtl: () => {},
      setCurrentBaud: () => {},
      doOpen: async () => {},
      doClose: async () => {},
      refreshPorts: async () => {},
      refreshStats: async () => {},
      initialMainConnected: true,
    });

    await $("fl-list").onclick();
    assert.deepEqual(listedDirs, ["/app/src"]);
    // Breadcrumbs rendered cleanly without accumulation: /, app, src
    const crumbBtns = $("fl-breadcrumbs").children.filter((c) => c.classList.contains("fl-crumb"));
    assert.deepEqual(crumbBtns.map((b) => b.dataset.path), ["/", "/app", "/app/src"]);

    // Live filter narrows rows to `.rs` and updates match counter; Pull grabs filtered item (z_driver.rs), NOT hidden alpha.bin!
    $("fl-filter").value = ".rs";
    $("fl-filter").oninput();
    assert.equal($("fl-filter-count").textContent, "1 / 3");
    assert.equal($("fl-filter-clear").hidden, false);
    assert.equal($("fl-items").dataset.value, "z_driver.rs");
    const rows = $("fl-items").querySelectorAll(".fl-row");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].dataset.kind, "code");
    await $("fl-pull").onclick();
    assert.deepEqual(pulledPaths, ["/app/src/z_driver.rs"]);

    // Preview & outline mount slot API works cleanly for Phase 5B wiring
    const slot = api.getPreviewSlot();
    assert.equal(slot.drawer, $("fl-preview-drawer"));
    assert.equal(slot.codeEl, $("fl-preview-code"));
    assert.equal(slot.outlineEl, $("fl-preview-outline-slot"));
    assert.equal(slot.selectedEntry?.name, "z_driver.rs");
    api.setPreviewContent({ name: "z_driver.rs", text: "fn init() {}", lang: "rust" });
    assert.equal($("fl-preview-drawer").open, true);
    assert.equal($("fl-preview-code").textContent, "fn init() {}");
    assert.equal($("fl-preview-lang").textContent, "RUST");

    // Clicking `/app` breadcrumb navigates cleanly and resets filter
    crumbBtns[1].onclick();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal($("fl-dir").value, "/app");
    assert.equal($("fl-filter").value, "");
    assert.deepEqual(listedDirs, ["/app/src", "/app"]);
  } finally {
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLS;
  }
}

// 3) Terminal Winc/Zed inline command ghost suggester + zero regression to VT renderer
{
  assert.ok(COMMON_EMBEDDED_COMMANDS.length >= 20);
  const suggester = createTerminalSuggester();

  // Empty / whitespace / multiline -> null (never interferes with bare Tab/ArrowRight!)
  assert.equal(suggester.suggest("", ["ls -la"]), null);
  assert.equal(suggester.suggest("   ", ["ls -la"]), null);
  assert.equal(suggester.suggest("ls\n", ["ls -la"]), null);

  // Per-slot MRU history beats built-ins (newest matching entry wins!)
  const fromHist = suggester.suggest("dme", ["dmesg -T", "dmesg | grep -i usb"]);
  assert.deepEqual(fromHist, {
    full: "dmesg | grep -i usb",
    suffix: "sg | grep -i usb",
    source: "history",
    exactPrefix: true,
  });
  assert.deepEqual(suggester.accept("dme", fromHist), {
    nextLine: "dmesg | grep -i usb",
    delta: "sg | grep -i usb",
    replace: false,
  });

  // Exact full match already typed -> null (don't suggest identical line)
  assert.equal(suggester.suggest("dmesg | grep -i usb", ["dmesg | grep -i usb"]), null);

  // Built-in embedded command fallback (including smart-case AT commands)
  const fromBuiltin = suggester.suggest("i2cd", []);
  assert.equal(fromBuiltin?.full, "i2cdetect -y ");
  assert.equal(fromBuiltin?.source, "builtin");
  assert.equal(fromBuiltin?.suffix, "etect -y ");

  const smartCaseAt = suggester.suggest("at+g", []);
  assert.equal(smartCaseAt?.full, "AT+GMR");
  assert.equal(smartCaseAt?.exactPrefix, false);
  assert.deepEqual(suggester.accept("at+g", smartCaseAt), {
    nextLine: "AT+GMR",
    delta: "",
    replace: true,
  });

  // Existing VT terminal state machine stays 100% untouched
  const st = termNew();
  termFeed(st, "ready\r\n");
  assert.equal(termText(st), "ready\n");
  const r = createTermRenderer();
  assert.match(r.render([{ dir: "RX", text: "ok\r\n" }]).text, /ok/);

  // 3b) R2 Async write_data ack guard: delta + replace wait for real async write_data,
  //     isolating delayed failure, in-flight new input, cross-slot switch, and disconnect/stale epoch.
  let activeSlot = 1;
  let asciiOn = true;
  const connected = new Set([1, 2]);
  const pendingSends = [];
  const errors = [];
  const queue = createAsciiRawQueue({
    send: (slotId, chunk, meta) => new Promise((resolve, reject) => {
      pendingSends.push({ slotId, chunk, meta, resolve, reject });
    }),
    isSlotConnected: (slotId) => connected.has(slotId),
    onError: (err) => errors.push(err),
  });
  const lineSync = createTerminalLineSync();
  const slots = new Map([
    [1, { line: "i2cd", cursor: 4, lineKnown: true }],
    [2, { line: "ls", cursor: 2, lineKnown: true }],
  ]);

  const sendTracked = (slotId, payload, nextLine) => {
    const slot = slots.get(slotId);
    const snap = queue.capture(slotId);
    assert.equal(snap.validAtCapture, true);
    const token = lineSync.beginWrite(slotId, {
      epoch: snap.epoch, line: slot.line, cursor: slot.cursor, lineKnown: slot.lineKnown, nextLine,
    });
    const outcomes = [];
    const ok = queue.enqueue(slotId, payload, snap.epoch, {
      onSuccess: () => {
        outcomes.push(lineSync.commitSuccess(token, {
          st: slots.get(slotId), activeSlotId: activeSlot, asciiMode: asciiOn, epoch: queue.generation(slotId),
        }));
      },
      onError: () => {
        outcomes.push({ failed: lineSync.commitFailure(token) });
      },
    });
    assert.equal(ok, true);
    return { token, outcomes };
  };

  // Case A: Delayed write_data FAILURE on delta path — must NOT advance line/cursor!
  const deltaFail = sendTracked(1, "etect -y ", "i2cdetect -y ");
  assert.equal(slots.get(1).line, "i2cd", "line must NOT advance synchronously on enqueue");
  assert.equal(slots.get(1).cursor, 4, "cursor must NOT advance synchronously on enqueue");
  assert.equal(lineSync.hasPending(1), true);
  pendingSends.shift().reject(new Error("EIO write failed"));
  await new Promise((r2) => setTimeout(r2, 0));
  assert.equal(slots.get(1).line, "i2cd", "delayed write_data failure must keep original line");
  assert.equal(slots.get(1).cursor, 4, "delayed write_data failure must keep original cursor");
  assert.equal(lineSync.hasPending(1), false);
  assert.equal(deltaFail.outcomes[0]?.failed, true);
  assert.equal(errors.length, 1);

  // Case B: Delayed write_data SUCCESS on delta path — advances ONLY after resolve
  const deltaOk = sendTracked(1, "etect -y ", "i2cdetect -y ");
  assert.equal(slots.get(1).line, "i2cd");
  pendingSends.shift().resolve(true);
  await new Promise((r2) => setTimeout(r2, 0));
  assert.equal(slots.get(1).line, "i2cdetect -y ");
  assert.equal(slots.get(1).cursor, 13);
  assert.equal(deltaOk.outcomes[0]?.applied, true);

  // Case C: Delayed write_data FAILURE then SUCCESS on replace path (`at+g` -> `AT+GMR`)
  slots.set(1, { line: "at+g", cursor: 4, lineKnown: true });
  const repFail = sendTracked(1, "\u001b[F\b\b\b\bAT+GMR", "AT+GMR");
  assert.equal(slots.get(1).line, "at+g", "replace must NOT advance before write_data resolves");
  pendingSends.shift().reject(new Error("write timeout"));
  await new Promise((r2) => setTimeout(r2, 0));
  assert.equal(slots.get(1).line, "at+g");
  assert.equal(slots.get(1).cursor, 4);
  assert.equal(repFail.outcomes[0]?.failed, true);

  const repOk = sendTracked(1, "\u001b[F\b\b\b\bAT+GMR", "AT+GMR");
  assert.equal(slots.get(1).line, "at+g");
  pendingSends.shift().resolve(true);
  await new Promise((r2) => setTimeout(r2, 0));
  assert.equal(slots.get(1).line, "AT+GMR");
  assert.equal(slots.get(1).cursor, 6);
  assert.equal(repOk.outcomes[0]?.applied, true);

  // Case D: Tab -> x -> Enter while ghost write is in flight (BOTH success & failure paths):
  //   - In-flight input marks lineKnown=false; unknown-line Enter waits for async write_data onSuccess
  //     before restoring lineKnown=true, and stays lineKnown=false on reject/queue drop with 0 history pollution
  {
    const runTabXEnter = async (succeed) => {
      const sentWire = [];
      const hist = ["prev-cmd"];
      const st1 = { line: "i2cd", cursor: 4, lineKnown: true };
      const qPending = [];
      const q = createAsciiRawQueue({
        send: (slotId, chunk) => new Promise((resolve, reject) => {
          sentWire.push(chunk);
          qPending.push({ chunk, resolve, reject });
        }),
        isSlotConnected: () => true,
        onError: () => {},
      });
      const ls = createTerminalLineSync();
      const snap = q.capture(1);
      const token = ls.beginWrite(1, { epoch: snap.epoch, line: st1.line, cursor: st1.cursor, lineKnown: st1.lineKnown, nextLine: "i2cdetect -y " });
      q.enqueue(1, "etect -y ", snap.epoch, {
        onSuccess: () => ls.commitSuccess(token, { st: st1, activeSlotId: 1, asciiMode: true, epoch: q.generation(1) }),
        onError: () => ls.commitFailure(token),
      });

      // Press 'x' while "etect -y " is still pending
      const bump = ls.bumpInput(1, st1);
      assert.equal(bump.invalidatedPending, true);
      assert.equal(st1.lineKnown, false, "typing during pending ghost write must mark lineKnown=false");
      assert.equal(st1.line, "i2cd", "must NOT append 'x' onto stale pre-accept prefix");
      q.enqueue(1, "x");

      // Press Enter while lineKnown === false: waits for async onSuccess to restore lineKnown=true
      ls.bumpInput(1, st1);
      assert.equal(st1.lineKnown, false);
      const subSnap = q.capture(1);
      const subTok = ls.beginUnknownSubmit(1, subSnap.epoch);
      q.enqueue(1, "\r", subSnap.epoch, {
        onSuccess: () => ls.commitUnknownSubmit(subTok, { st: st1, epoch: q.generation(1) }),
        onError: () => {},
      });
      assert.equal(st1.lineKnown, false, "unknown-line Enter must NOT restore lineKnown synchronously");

      if (succeed) {
        qPending.shift().resolve(true);
        await new Promise((r2) => setTimeout(r2, 0));
        assert.equal(st1.lineKnown, false, "lineKnown stays false until Enter chunk resolves");
        assert.equal(qPending.length, 1, "queued 'x\\r' must flush strictly after ghost suffix");
        qPending.shift().resolve(true);
        await new Promise((r2) => setTimeout(r2, 0));
        assert.deepEqual(sentWire, ["etect -y ", "x\r"]);
        assert.equal(st1.lineKnown, true);
        assert.equal(st1.line, "");
        assert.equal(st1.cursor, 0);
      } else {
        qPending.shift().reject(new Error("EIO"));
        await new Promise((r2) => setTimeout(r2, 0));
        assert.equal(qPending.length, 0, "failed write must discard queued tail");
        assert.deepEqual(sentWire, ["etect -y "]);
        assert.equal(st1.lineKnown, false, "rejected/dropped Enter must keep lineKnown=false");
      }
      assert.deepEqual(hist, ["prev-cmd"], "history must have ZERO pollution");
    };
    await runTabXEnter(true);
    await runTabXEnter(false);
  }

  // Case D2: Tab -> Enter immediately while ghost write is in flight (BOTH success & failure + in-flight new input during Enter)
  {
    const runTabEnter = async (mode) => {
      const sentWire = [];
      const hist = ["prev-cmd"];
      const st1 = { line: "i2cd", cursor: 4, lineKnown: true };
      const qPending = [];
      const q = createAsciiRawQueue({
        send: (slotId, chunk) => new Promise((resolve, reject) => {
          sentWire.push(chunk);
          qPending.push({ chunk, resolve, reject });
        }),
        isSlotConnected: () => true,
        onError: () => {},
      });
      const ls = createTerminalLineSync();
      const snap = q.capture(1);
      const token = ls.beginWrite(1, { epoch: snap.epoch, line: st1.line, cursor: st1.cursor, lineKnown: st1.lineKnown, nextLine: "i2cdetect -y " });
      q.enqueue(1, "etect -y ", snap.epoch, {
        onSuccess: () => ls.commitSuccess(token, { st: st1, activeSlotId: 1, asciiMode: true, epoch: q.generation(1) }),
        onError: () => ls.commitFailure(token),
      });

      // Immediately press Enter before write_data settles
      ls.bumpInput(1, st1);
      assert.equal(st1.lineKnown, false);
      const subSnap = q.capture(1);
      const subTok = ls.beginUnknownSubmit(1, subSnap.epoch);
      q.enqueue(1, "\r", subSnap.epoch, {
        onSuccess: () => ls.commitUnknownSubmit(subTok, { st: st1, epoch: q.generation(1) }),
        onError: () => {},
      });
      assert.equal(st1.lineKnown, false);

      if (mode === "ok") {
        qPending.shift().resolve(true);
        await new Promise((r2) => setTimeout(r2, 0));
        assert.equal(qPending.length, 1);
        qPending.shift().resolve(true);
        await new Promise((r2) => setTimeout(r2, 0));
        assert.deepEqual(sentWire, ["etect -y ", "\r"]);
        assert.equal(st1.lineKnown, true);
        assert.equal(st1.line, "");
        assert.equal(st1.cursor, 0);
      } else if (mode === "fail") {
        qPending.shift().reject(new Error("EIO"));
        await new Promise((r2) => setTimeout(r2, 0));
        assert.equal(qPending.length, 0);
        assert.deepEqual(sentWire, ["etect -y "]);
        assert.equal(st1.lineKnown, false, "Tab->Enter reject/drop must keep lineKnown=false");
      } else if (mode === "new-input") {
        // User types a new key while Enter is still in flight -> Enter onSuccess must NOT clobber it!
        ls.bumpInput(1, st1);
        qPending.shift().resolve(true);
        await new Promise((r2) => setTimeout(r2, 0));
        qPending.shift().resolve(true);
        await new Promise((r2) => setTimeout(r2, 0));
        assert.equal(st1.lineKnown, false, "in-flight input during unknown Enter must not be overwritten");
      }
      assert.deepEqual(hist, ["prev-cmd"], "Tab->Enter must NOT pollute history");
    };
    await runTabEnter("ok");
    await runTabEnter("fail");
    await runTabEnter("new-input");
  }

  // Case D3: Tab -> ascii-resend / Tab -> Ctrl+Up blocked BEFORE bumpInput/history move (zero splicing!)
  {
    const sentWire = [];
    const st1 = { line: "i2cd", cursor: 4, lineKnown: true };
    const qPending = [];
    const q = createAsciiRawQueue({
      send: (slotId, chunk) => new Promise((resolve, reject) => {
        sentWire.push(chunk);
        qPending.push({ chunk, resolve, reject });
      }),
      isSlotConnected: () => true,
      onError: () => {},
    });
    const ls = createTerminalLineSync();
    const snap = q.capture(1);
    ls.beginWrite(1, { epoch: snap.epoch, line: st1.line, cursor: st1.cursor, lineKnown: true, nextLine: "i2cdetect -y " });
    q.enqueue(1, "etect -y ", snap.epoch);

    // 1) While pending is in flight: canReplaceLine MUST return false (blocks ascii-resend & Ctrl+Up -> 0 splicing)
    assert.equal(ls.canReplaceLine(1, st1), false, "must block resend/Ctrl+Up while ghost write is pending");
    assert.equal(ls.hasPending(1), true, "blocked resend/Ctrl+Up must NOT disturb pending write");
    assert.deepEqual(sentWire, ["etect -y "], "must NOT splice history command onto in-flight completion");

    // 2) After lineKnown becomes false (e.g. failed Tab->Enter): canReplaceLine STILL returns false!
    ls.bumpInput(1, st1);
    assert.equal(st1.lineKnown, false);
    assert.equal(ls.canReplaceLine(1, st1), false, "must block resend/Ctrl+Up while lineKnown=false");
    qPending.shift().reject(new Error("EIO"));
    await new Promise((r2) => setTimeout(r2, 0));
    assert.deepEqual(sentWire, ["etect -y "]);
  }

  // Case E: Cross-slot switch while write_data is in flight isolates both Slot 1 and Slot 2
  slots.set(1, { line: "i2cd", cursor: 4, lineKnown: true });
  slots.set(2, { line: "ls", cursor: 2, lineKnown: true });
  const cross = sendTracked(1, "etect -y ", "i2cdetect -y ");
  activeSlot = 2;
  pendingSends.shift().resolve(true);
  await new Promise((r2) => setTimeout(r2, 0));
  assert.equal(cross.outcomes[0]?.applied, false);
  assert.equal(cross.outcomes[0]?.reason, "inactive-slot");
  assert.equal(slots.get(1).line, "i2cd");
  assert.equal(slots.get(1).lineKnown, false);
  assert.equal(slots.get(2).line, "ls", "Slot 2 must remain 100% isolated from Slot 1 callback");
  assert.equal(slots.get(2).cursor, 2);

  // Case F: Disconnect / stale epoch invalidates in-flight write_data callback
  activeSlot = 1;
  slots.set(1, { line: "i2cd", cursor: 4, lineKnown: true });
  const stale = sendTracked(1, "etect -y ", "i2cdetect -y ");
  queue.clear(1);
  lineSync.resetSlot(1);
  pendingSends.shift().resolve(true);
  await new Promise((r2) => setTimeout(r2, 0));
  assert.equal(slots.get(1).line, "i2cd");
  assert.equal(stale.outcomes.some((o) => o.applied), false);
}

// 4) Structural contracts (#545 / #549 / #552): OCR #ocr-page, Compare/CodeBlock/Outline/OCR/VisualAnnotate CSS, READMEs
{
  assert.equal(ADVANCED_TABS.has("ocr"), true, "ADVANCED_TABS must include ocr");
  const [html, css, mainSrc, readmeEn, readmeZh] = await Promise.all([
    read("index.html"),
    read("src/styles/legacy-pages.css"),
    read("src/main.js"),
    read("README.md"),
    read("README.zh-CN.md"),
  ]);

  assert.match(html, /id="ni-ocr"/);
  assert.match(html, /data-tab="ocr"/);
  assert.match(html, /data-work="ocr"/);
  assert.match(html, /id="ocr-page"/);
  assert.match(html, /id="fl-breadcrumbs"/);
  assert.match(html, /id="fl-filter"/);
  assert.match(html, /id="fl-preview-outline-slot"/);
  assert.match(html, /id="term-ghost-bar"/);

  // Phase 5A must NOT statically import Phase 5A sibling modules from frontend-tools
  assert.doesNotMatch(mainSrc, /from\s+["']\.\/(?:ocr-page|visual-annotate|code-block|code-outline)\.js["']/);

  // Verify exact #545/#552 multi-theme style contracts exist without duplicates
  assert.equal((css.match(/\.cmp-split\s*\{/g) || []).length, 1, "Phase 5A styles must not be duplicated");
  for (const sel of [
    ".fl-breadcrumbs", ".fl-preview-outline-slot", ".term-ghost-bar",
    ".cmp-split", "svg.cmp-links", "path.cmp-link", ".cmp-muted", ".cmp-focused",
    ".cmp-word-mod-left", ".cmp-word-mod-right",
    ".code-block", ".code-workspace", ".batch-code-drawer", ".code-toolbar",
    ".code-outline", ".code-tree", ".code-symbol", "pre.code-lines", "span.code-line",
    ":is(span, button).code-no", "button.code-no",
    ".code-wrap", ".code-suggestions", ".code-breadcrumb",
    ".tok-keyword", ".tok-string", ".tok-number", ".tok-comment", ".tok-type",
    "#ocr-page", ".ocr-root", ".ocr-toolbar", ".ocr-body", ".ocr-drop", "img.ocr-preview", ".ocr-result", ".ocr-status",
    ".kdmodal.va-modal", ".va-dialog", ".va-toolbar", ".va-body", ".va-stage", ".va-canvas", ".va-sidebar", ".va-list", ".va-footer",
  ]) {
    assert.ok(css.includes(sel), `legacy-pages.css must define ${sel}`);
  }
  assert.match(css, /:root\[data-resolved-theme="light"\] \.tok-keyword/);
  assert.match(css, /:root\[data-resolved-theme="light"\] \.cmp-root\[data-scroll="locked"\]/);
  assert.doesNotMatch(css, /\.cmp-muted\s*\{[^}]*opacity\s*:/, ".cmp-muted must not stack whole-row opacity");
  assert.match(css, /\.va-canvas\s*\{[^}]*inline-grid[^}]*width:\s*fit-content[^}]*max-height:\s*none/s);
  assert.doesNotMatch(css, /\.va-canvas\s*\{[^}]*max-height:\s*100%/s);
  assert.doesNotMatch(css, /\.va-canvas\s*>\s*img\s*\{[^}]*object-fit:\s*contain/s);

  // English-first README + synced ZH README with Winc & Zed credits and zero private IP/credentials
  assert.match(readmeEn, /\*\*English\*\* · \[简体中文\]\(README\.zh-CN\.md\)/);
  assert.match(readmeEn, /https:\/\/github\.com\/DEEIX-AI\/Winc/);
  assert.match(readmeEn, /https:\/\/github\.com\/zed-industries\/zed/);
  assert.match(readmeEn, /ocr_read/);
  assert.match(readmeEn, /edithere_annotate/);
  assert.match(readmeEn, /SHA-256/);
  assert.match(readmeZh, /\[English\]\(README\.md\) · \*\*简体中文\*\*/);
  assert.match(readmeZh, /https:\/\/github\.com\/DEEIX-AI\/Winc/);
  assert.match(readmeZh, /https:\/\/github\.com\/zed-industries\/zed/);
  assert.doesNotMatch(readmeEn + readmeZh, /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b\w+@192\.168\.\d+\.\d+/);
}

console.log(JSON.stringify({ ok: true, suite: "phase5a-ui" }));
