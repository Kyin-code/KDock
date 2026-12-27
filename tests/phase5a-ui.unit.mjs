import assert from "node:assert/strict";
import "./frontend-interactions.cases.mjs";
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
import { createLazyHostBinder } from "../src/agent-host-bridge.js";
import { createAgentHostDispatcher } from "../src/agent-host-dispatch.js";
import { mountOcrPage } from "../src/phase5b-bridge.js";
import { applyChatCodeHighlight } from "../src/agent-rail.js";
import * as codeBlockMod from "../src/code-block.js";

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

  // 5) Phase 5B wiring unit tests: OCR bridge, unified EditHere/flow_run host_call/host_cancel dispatcher, Files concurrency/limits, Agent chat code-block highlight
  assert.match(mainSrc, /if\s*\(\s*tab\s*===\s*"ocr"\s*\)/);
  assert.match(mainSrc, /import\(["']\.\/agent-host-dispatch\.js["']\)/);
  assert.doesNotMatch(mainSrc, /function\s+cancelAgAnnotateCalls/, "main.js must not keep a duplicate cancel helper");
  assert.match(mainSrc, /if\s*\(\s*tab\s*===\s*"seq"\s*\)\s*void\s+ensureSqLimit\(\)\.catch/);
  assert.match(mainSrc, /当前行未确认，暂不可替换或重发/);
  assert.match(css, /@media\s*\(max-height:\s*460px\)\s*\{[\s\S]*?\.workpane\.ocrpane[\s\S]*?\.ocr-body/);
  assert.match(css, /@container\s+app\s*\(max-height:\s*460px\)\s*\{[\s\S]*?\.workpane\.ocrpane[\s\S]*?\.ocr-body/);
  const [filesSrc, railSrc, enSrc] = await Promise.all([
    read("src/files-page.js"),
    read("src/agent-rail.js"),
    read("src/locales/en.js"),
  ]);
  assert.match(filesSrc, /import\(["']\.\/code-outline\.js["']\)/);
  assert.match(filesSrc, /createCodeWorkspace/);
  assert.match(railSrc, /import\(["']\.\/code-block\.js["']\)/);
  assert.doesNotMatch(enSrc, /"当前行未确认，暂不可替换或重发":\s*"[^"]*Enter/);
  assert.match(readmeEn, /local completion hints in the Agent editor/i);
  assert.match(readmeZh, /在 Agent 编辑器中提供本地补全建议/);

  // 5a) OCR bridge: mountOcrPage wires saveText, sendToAgent, chooseFile, english, toast
  {
    let capturedOpts = null;
    const written = [];
    const toasts = [];
    let switchedToAgent = 0;
    let inputEvents = 0;
    const fakeInput = {
      value: "",
      focused: false,
      dispatchEvent(ev) { if (ev?.type === "input") inputEvents += 1; },
      focus() { this.focused = true; },
    };
    const fakeApi = { onShow() {}, onLangChange() {} };
    const api = await mountOcrPage({
      root: { id: "ocr-page" },
      invoke: async () => ({}),
      dlgOpen: async () => "C:\\shot.png",
      dlgSave: async () => "C:\\out.txt",
      writeTextFile: async (p, content) => written.push({ p, content }),
      showAgent: () => { switchedToAgent += 1; },
      getAgentInput: () => fakeInput,
      isEnglish: () => true,
      toast: (m) => toasts.push(m),
      en: (s) => `EN:${s}`,
      loadOcr: async () => ({
        createOcrPage(opts) {
          capturedOpts = opts;
          return fakeApi;
        },
      }),
    });
    assert.equal(api, fakeApi);
    assert.equal(capturedOpts.english(), true);
    const saved = await capturedOpts.saveText("hello ocr", "ocr.txt");
    assert.equal(saved, true);
    assert.deepEqual(written, [{ p: "C:\\out.txt", content: "hello ocr" }]);
    assert.deepEqual(toasts, ["EN:已保存"]);
    capturedOpts.sendToAgent("recognized line");
    assert.equal(switchedToAgent, 1);
    assert.equal(fakeInput.value, "recognized line");
    assert.equal(inputEvents, 1);
    assert.equal(fakeInput.focused, true);
  }

  // 5b) Unified host_call / host_cancel dispatcher (shared with main.js):
  //     exact (id, session) filtering, flow_run isolation, mid-import cancel, same-id re-entry dedupe,
  //     invalid payload safety, and single agent_host_result call even when invoke rejects.
  {
    const listeners = new Map();
    const fakeOn = async (name, fn) => { listeners.set(name, fn); };
    const emitEvent = (name, payload) => listeners.get(name)?.({ payload });

    const results = [];
    let rejectNextHostResult = false;
    const invoke = async (cmd, args) => {
      if (cmd === "agent_host_result") {
        results.push(args);
        if (rejectNextHostResult) {
          rejectNextHostResult = false;
          throw new Error("IPC channel closed");
        }
      }
      return null;
    };

    let flowRunning = false;
    let flowStopCalls = 0;
    let flowStartCount = 0;
    let releaseFlow = null;
    let flowColdLoadGate = null;
    let annotateOpens = 0;
    let annotateImpl = async () => ({ schemaVersion: "kdock-visual-feedback-1", images: [], comment: "ok" });
    let loadAnnotateImpl = async () => ({
      annotateImages: (...a) => { annotateOpens += 1; return annotateImpl(...a); },
    });

    const dispatch = createAgentHostDispatcher({
      invoke,
      hostTools: {
        flow_run: async (args, ctx) => {
          if (ctx?.signal?.aborted) throw new DOMException("Flow cancelled", "AbortError");
          if (flowRunning) return "编排已经在运行中；如需中止请先调用 flow_stop";
          if (flowColdLoadGate) {
            await flowColdLoadGate;
          }
          if (ctx?.signal?.aborted) throw new DOMException("Flow cancelled", "AbortError");
          if (flowRunning) return "编排已经在运行中；如需中止请先调用 flow_stop";
          flowStartCount += 1;
          flowRunning = true;
          ctx?.markFlowOwned?.(true);
          try {
            return await new Promise((resolve) => {
              releaseFlow = (msg = "done") => { flowRunning = false; resolve(msg); };
            });
          } finally {
            flowRunning = false;
            ctx?.markFlowOwned?.(false);
          }
        },
        ping: async () => "pong",
      },
      isEnglish: () => false,
      isFlowRunning: () => flowRunning,
      stopFlow: () => { flowStopCalls += 1; releaseFlow?.("stopped"); },
      loadAnnotate: () => loadAnnotateImpl(),
    });
    await dispatch.bind(fakeOn);

    // Invalid payloads are safely ignored or rejected without corrupting state
    assert.equal((await dispatch.handleCall(null)).status, "ignored");
    assert.equal((await dispatch.handleCall({ id: 0, session: "S1", tool: "edithere_annotate" })).status, "ignored");
    assert.equal((await dispatch.handleCall({ id: "bad", session: "S1", tool: "edithere_annotate" })).status, "ignored");
    assert.equal((await dispatch.handleCall({ id: 99, session: "   ", tool: "edithere_annotate" })).status, "rejected");
    assert.equal((await dispatch.handleCall({ id: 100, session: "", tool: "flow_run" })).status, "rejected");
    assert.equal(results.length, 2);
    assert.equal(results[0].id, 99);
    assert.equal(results[0].ok, false);
    assert.equal(results[1].id, 100);
    assert.equal(results[1].ok, false);
    assert.equal(dispatch.activeCalls.size, 0);

    // Real listener normal completion
    emitEvent("agent://host_call", { id: 101, session: "S1", tool: "edithere_annotate", args: { images: ["C:\\a.png"] } });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(dispatch.activeCalls.size, 0);
    assert.equal(results.at(-1).id, 101);
    assert.equal(results.at(-1).ok, true);
    assert.equal(JSON.parse(results.at(-1).result).comment, "ok");

    // Mid-import cancellation via real listener: NEVER opens annotate modal, replies ok:false once, cleans Map
    annotateOpens = 0;
    let releaseImport;
    loadAnnotateImpl = () => new Promise((resolve) => {
      releaseImport = () => resolve({
        annotateImages: async () => { annotateOpens += 1; return { shouldNotRun: true }; },
      });
    });
    emitEvent("agent://host_call", { id: 201, session: "S1", tool: "edithere_annotate", args: { images: ["C:\\a.png"] } });
    // Partial/mismatched/empty cancels MUST NOT abort 201
    assert.equal(dispatch.handleCancel(null), false);
    assert.equal(dispatch.handleCancel({}), false);
    assert.equal(dispatch.handleCancel({ id: 201 }), false, "id-only cancel must NOT abort annotation");
    assert.equal(dispatch.handleCancel({ session: "S1" }), false, "session-only cancel must NOT abort annotation");
    assert.equal(dispatch.handleCancel({ id: 201, session: "S2" }), false, "wrong-session cancel must NOT abort annotation");
    assert.equal(dispatch.activeCalls.get(201).controller.signal.aborted, false);
    // Exact (id, session) cancel via real listener during pending import()
    emitEvent("agent://host_cancel", { id: 201, session: "S1" });
    assert.equal(dispatch.activeCalls.get(201).controller.signal.aborted, true);
    releaseImport();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(annotateOpens, 0, "mid-import cancelled call must NEVER open annotate modal");
    assert.equal(dispatch.activeCalls.has(201), false);
    assert.equal(results.at(-1).id, 201);
    assert.equal(results.at(-1).ok, false);

    // Concurrent flow_run (301, S2) + edithere_annotate (302, S1) + same-id re-entry dedupe
    let resolveAnnotate302;
    annotateOpens = 0;
    loadAnnotateImpl = async () => ({
      annotateImages: (args, ctx) => {
        annotateOpens += 1;
        return new Promise((resolve, reject) => {
          ctx.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          resolveAnnotate302 = resolve;
        });
      },
    });
    const pFlow = dispatch.handleCall({ id: 301, session: "S2", tool: "flow_run", args: {} });
    const pAnn = dispatch.handleCall({ id: 302, session: "S1", tool: "edithere_annotate", args: { images: ["C:\\b.png"] } });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(flowRunning, true);
    assert.equal(annotateOpens, 1);

    // Re-entrant same id=302 MUST be deduplicated: no second popup, no abort stealing id=302
    const beforeCount = results.length;
    const deduped = await dispatch.handleCall({ id: 302, session: "S1", tool: "edithere_annotate", args: { images: ["C:\\dup.png"] } });
    assert.equal(deduped.status, "deduped");
    assert.equal(annotateOpens, 1, "re-entrant same id must not open second dialog");
    assert.equal(results.length, beforeCount, "re-entrant same id must not emit a racing reply");

    // Unrelated id, wrong session, completed late id=201, id-only, session-only, empty MUST NEVER stop flow_run!
    for (const ignored of [
      {},
      { id: 999, session: "S2" },
      { id: 301, session: "S1" },
      { id: 201, session: "S1" },
      { id: 301 },
      { session: "S2" },
    ]) {
      emitEvent("agent://host_cancel", ignored);
    }
    assert.equal(flowStopCalls, 0, "unmatched/stale/partial host_cancel must NEVER call sqRequestStop()");
    assert.equal(dispatch.activeCalls.get(302).controller.signal.aborted, false);

    // Cancelling annotate (302, S1) aborts 302 ONLY and must NOT stop flow_run (301, S2)
    emitEvent("agent://host_cancel", { id: 302, session: "S1" });
    await pAnn;
    assert.equal(flowStopCalls, 0, "cancelling annotate must NOT stop flow_run");
    assert.equal(dispatch.activeCalls.has(302), false);
    assert.equal(dispatch.activeCalls.has(301), true);

    // Matching (301, S2) stops flow_run exactly once
    emitEvent("agent://host_cancel", { id: 301, session: "S2" });
    await pFlow;
    assert.equal(flowStopCalls, 1);
    assert.equal(dispatch.activeCalls.size, 0);

    // Single agent_host_result invocation guarantee when invoke("agent_host_result") itself rejects (ok:true AND ok:false)
    loadAnnotateImpl = async () => ({
      annotateImages: async () => ({ schemaVersion: "kdock-visual-feedback-1", images: [], comment: "single" }),
    });
    const countBeforeOkReject = results.length;
    rejectNextHostResult = true;
    await dispatch.handleCall({ id: 401, session: "S1", tool: "edithere_annotate", args: { images: ["C:\\ok.png"] } });
    assert.equal(results.length - countBeforeOkReject, 1, "agent_host_result reject on ok:true must NOT trigger a second ok:false reply");
    assert.equal(results.at(-1).id, 401);
    assert.equal(results.at(-1).ok, true);
    assert.equal(dispatch.activeCalls.size, 0);

    loadAnnotateImpl = async () => ({
      annotateImages: async () => { throw new Error("canvas failed"); },
    });
    const countBeforeErrReject = results.length;
    rejectNextHostResult = true;
    await dispatch.handleCall({ id: 402, session: "S1", tool: "edithere_annotate", args: { images: ["C:\\err.png"] } });
    assert.equal(results.length - countBeforeErrReject, 1, "agent_host_result reject on ok:false must invoke exactly once");
    assert.equal(results.at(-1).id, 402);
    assert.equal(results.at(-1).ok, false);
    assert.equal(dispatch.activeCalls.size, 0);

    // Phase 5B R3: flow_run cold-load cancellation NEVER starts sequencer and NEVER calls stopFlow
    flowStartCount = 0;
    flowStopCalls = 0;
    let releaseColdLoad;
    flowColdLoadGate = new Promise((resolve) => { releaseColdLoad = resolve; });
    const pColdFlow = dispatch.handleCall({ id: 501, session: "S1", tool: "flow_run", args: {} });
    emitEvent("agent://host_cancel", { id: 501, session: "S1" });
    releaseColdLoad();
    await pColdFlow;
    flowColdLoadGate = null;
    assert.equal(flowStartCount, 0, "flow_run cancelled during cold-load must NEVER start sequencer");
    assert.equal(flowStopCalls, 0, "flow_run cancelled during cold-load must NOT call sqRequestStop()");
    assert.equal(results.at(-1).id, 501);
    assert.equal(results.at(-1).ok, false);

    // Phase 5B R3: manual sequencer already running -> flow_run + same-frame cancel MUST NOT stop manual flow!
    flowRunning = true;
    flowStopCalls = 0;
    const pManualConflict = dispatch.handleCall({ id: 502, session: "S1", tool: "flow_run", args: {} });
    emitEvent("agent://host_cancel", { id: 502, session: "S1" });
    await pManualConflict;
    assert.equal(flowRunning, true, "manual sequencer run must remain running");
    assert.equal(flowStopCalls, 0, "cancelling a rejected/unowned flow_run must NEVER call sqRequestStop()");
    flowRunning = false;

    // Phase 5B R3: outer lazy-load binder coalesces duplicate same-id waiters on import() failure (sends 1 result)
    {
      const outerResults = [];
      let rejectOuterLoad;
      const outerListeners = new Map();
      const outerBinder = createLazyHostBinder({
        invoke: async (cmd, args) => { if (cmd === "agent_host_result") outerResults.push(args); },
        loadDispatcher: () => new Promise((_, reject) => { rejectOuterLoad = reject; }),
      });
      await outerBinder.bind(async (name, fn) => { outerListeners.set(name, fn); });
      const p1 = outerListeners.get("agent://host_call")({ payload: { id: 601, session: "S1", tool: "edithere_annotate" } });
      const p2 = outerListeners.get("agent://host_call")({ payload: { id: 601, session: "S1", tool: "edithere_annotate" } });
      rejectOuterLoad(new Error("chunk load failed"));
      await Promise.all([p1, p2]);
      assert.equal(outerResults.length, 1, "outer lazy-load failure with duplicate id must send agent_host_result exactly once");
      assert.equal(outerResults[0].id, 601);
      assert.equal(outerResults[0].ok, false);
    }

    // Phase 5B R3: outer lazy-load binder preserves FIFO host_call -> host_cancel across pending import()
    {
      const fifoResults = [];
      let resolveOuterLoad;
      let fifoAnnotateOpens = 0;
      const fifoListeners = new Map();
      const fifoBinder = createLazyHostBinder({
        invoke: async (cmd, args) => { if (cmd === "agent_host_result") fifoResults.push(args); },
        loadDispatcher: () => new Promise((resolve) => {
          resolveOuterLoad = () => resolve(createAgentHostDispatcher({
            invoke: async (cmd, args) => { if (cmd === "agent_host_result") fifoResults.push(args); },
            hostTools: {},
            loadAnnotate: async () => ({ annotateImages: async () => { fifoAnnotateOpens += 1; return {}; } }),
          }));
        }),
      });
      await fifoBinder.bind(async (name, fn) => { fifoListeners.set(name, fn); });
      const pCall = fifoListeners.get("agent://host_call")({ payload: { id: 602, session: "S1", tool: "edithere_annotate" } });
      fifoListeners.get("agent://host_cancel")({ payload: { id: 602, session: "S1" } });
      resolveOuterLoad();
      await pCall;
      assert.equal(fifoAnnotateOpens, 0, "FIFO cancel during outer dispatcher load must prevent modal open");
      assert.equal(fifoResults.length, 1);
      assert.equal(fifoResults[0].id, 602);
      assert.equal(fifoResults[0].ok, false);
    }
  }

  // 5b-2) Files preview concurrency, cleanup, UTF-8 512 KiB ± 1 boundary, and code-outline import failure fallback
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
        title: "",
        hidden: false,
        disabled: false,
        checked: false,
        open: false,
        dataset: {},
        children: [],
        get textContent() { return text; },
        set textContent(v) { text = String(v ?? ""); this.children.length = 0; },
        get className() { return [...classes].join(" "); },
        set className(v) {
          classes.clear();
          for (const c of String(v || "").split(/\s+/).filter(Boolean)) classes.add(c);
        },
        classList: {
          add: (...cs) => cs.forEach((c) => classes.add(c)),
          remove: (...cs) => cs.forEach((c) => classes.delete(c)),
          toggle: (c, force) => { const on = force === undefined ? !classes.has(c) : !!force; if (on) classes.add(c); else classes.delete(c); },
          contains: (c) => classes.has(c),
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        removeAttribute: (k) => attrs.delete(k),
        appendChild(c) {
          if (c?._isFragment) { this.children.push(...c.children); c.children = []; }
          else if (c) this.children.push(c);
          return c;
        },
        append(...xs) { xs.forEach((x) => this.appendChild(x)); },
        replaceChildren(...xs) { text = ""; this.children.length = 0; xs.forEach((x) => this.appendChild(x)); },
        addEventListener() {},
        focus() {},
        scrollIntoView() {},
        querySelectorAll(sel) { return sel === ".fl-row" ? this.children.filter((c) => c.classList.contains("fl-row")) : []; },
      };
      return node;
    };
    globalThis.document = {
      documentElement: { dataset: { lang: "zh" } },
      createElement: (tag) => mkNode(tag),
      createDocumentFragment: () => ({ _isFragment: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
    };

    const els = new Map();
    const $ = (id) => {
      if (!els.has(id)) { const n = mkNode("div"); n.id = id; els.set(id, n); }
      return els.get(id);
    };
    $("fl-mode").value = "serial";
    $("fl-dir").value = "/src";

    const pendingReads = new Map();
    let nextPickPath = "";
    let outlineCalls = 0;
    let loadOutlineImpl = async () => {
      outlineCalls += 1;
      return {
        createCodeWorkspace: ({ text, name }) => {
          const r = mkNode("section");
          r.className = "code-workspace";
          r.dataset.name = name;
          r.textContent = `WS:${name}:${text}`;
          return { root: r };
        },
      };
    };

    try {
      const api = createFilesPage({
        $,
        invoke: async (cmd) => {
          if (cmd === "device_list") {
            return [
              { name: "main.c", is_dir: false, size: 120 },
              { name: "fw.bin", is_dir: false, size: 4096 },
            ];
          }
          if (cmd === "device_pull") return { bytes: 64, crc32: 1 };
          return null;
        },
        listen: async () => () => {},
        readFile: (path) => new Promise((resolve, reject) => { pendingReads.set(path, { resolve, reject }); }),
        dlgOpen: async () => nextPickPath,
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
        loadCodeOutline: () => loadOutlineImpl(),
      });

      // 1) Out-of-order: slow pick A (`slow.c`) followed by fast pick B (`fast.rs`) -> slow A must NOT overwrite B!
      nextPickPath = "C:\\slow.c";
      const pickA = $("fl-pick").onclick();
      await new Promise((r) => setTimeout(r, 0));
      nextPickPath = "C:\\fast.rs";
      const pickB = $("fl-pick").onclick();
      await new Promise((r) => setTimeout(r, 0));
      pendingReads.get("C:\\fast.rs").resolve(new TextEncoder().encode("fn fast() {}"));
      await pickB;
      await new Promise((r) => setTimeout(r, 0));
      assert.equal($("fl-preview-code").children[0]?.dataset?.name, "fast.rs");
      assert.equal($("fl-preview-lang").textContent, "RUST");

      pendingReads.get("C:\\slow.c").resolve(new TextEncoder().encode("int slow() { return 0; }"));
      await pickA;
      await new Promise((r) => setTimeout(r, 0));
      assert.equal($("fl-preview-code").children[0]?.dataset?.name, "fast.rs", "slow A must NOT overwrite fast B");
      assert.equal($("fl-preview-lang").textContent, "RUST");

      // 2) Binary pick clears old code body, outline, and lang badge synchronously
      $("fl-preview-outline-slot").textContent = "stale-outline";
      nextPickPath = "C:\\blob.bin";
      const pickBin = $("fl-pick").onclick();
      await new Promise((r) => setTimeout(r, 0));
      pendingReads.get("C:\\blob.bin").resolve(new Uint8Array([0, 1, 2, 3]));
      await pickBin;
      assert.equal($("fl-preview-code").textContent, "");
      assert.equal($("fl-preview-code").children.length, 0);
      assert.equal($("fl-preview-outline-slot").textContent, "");
      assert.equal($("fl-preview-lang").hidden, true);
      assert.equal($("fl-preview-lang").textContent, "");

      // 3) UTF-8 byte-length boundary: 524288 B accepted, 524289 B (multi-byte CJK!) rejected & clears stale state
      const exact512k = "汉".repeat(174762) + "ab"; // 174762*3 + 2 = 524288 UTF-8 bytes
      assert.equal(new TextEncoder().encode(exact512k).byteLength, 524288);
      const wsOk = await api.previewCode({ name: "fit.c", text: exact512k, lang: "c" });
      assert.ok(wsOk, "exactly 524288 UTF-8 bytes must be accepted");
      assert.equal($("fl-preview-code").children[0]?.dataset?.name, "fit.c");

      const overBy1 = "汉".repeat(174763); // 174763 chars (< 524288) but 524289 UTF-8 bytes!
      assert.equal(new TextEncoder().encode(overBy1).byteLength, 524289);
      $("fl-preview-outline-slot").textContent = "old-outline";
      const wsOver = await api.previewCode({ name: "over.c", text: overBy1, lang: "c" });
      assert.equal(wsOver, null, "524289 UTF-8 bytes must be rejected");
      assert.equal($("fl-preview-code").textContent, "");
      assert.equal($("fl-preview-code").children.length, 0);
      assert.equal($("fl-preview-outline-slot").textContent, "");
      assert.equal($("fl-preview-lang").hidden, true);
      assert.equal($("fl-preview-lang").textContent, "");

      // setPreviewContent also enforces UTF-8 524288 B limit and clears prior content
      await api.previewCode({ name: "keep.rs", text: "fn keep() {}", lang: "rust" });
      assert.equal($("fl-preview-code").children[0]?.dataset?.name, "keep.rs");
      api.setPreviewContent({ name: "too_big.rs", text: overBy1, lang: "rust" });
      assert.equal($("fl-preview-code").textContent, "");
      assert.equal($("fl-preview-code").children.length, 0);
      assert.equal($("fl-preview-lang").hidden, true);

      // 4) Disconnect / resetView during slow code-outline import drops stale mount and stays cleared
      let releaseSlowOutline;
      // Reset cached outline module by triggering a fresh controller for import-failure + slow-import tests
      const api2 = createFilesPage({
        $,
        invoke: async (cmd) => (cmd === "device_list" ? [{ name: "a.c", is_dir: false, size: 10 }] : null),
        listen: async () => () => {},
        readFile: async () => new Uint8Array(),
        dlgOpen: async () => null,
        dlgSave: async () => null,
        toast: () => {},
        notify: () => {},
        en: (s) => s,
        agDialog: async () => ({ ok: false }),
        agConfirm: async () => false,
        hex8: () => "00000000",
        switchMode: () => {},
        switchPaneMode: () => {},
        syncPaneCtl: () => {},
        setCurrentBaud: () => {},
        doOpen: async () => {},
        doClose: async () => {},
        refreshPorts: async () => {},
        refreshStats: async () => {},
        initialMainConnected: true,
        loadCodeOutline: () => loadOutlineImpl(),
      });

      // 4a) code-outline.js import failure preserves current plain text and resets cache for later retry
      loadOutlineImpl = async () => { throw new Error("chunk load error"); };
      const failedWs = await api2.previewCode({ name: "fallback.py", text: "def ok():\n    return 1", lang: "python" });
      assert.equal(failedWs, null);
      assert.equal($("fl-preview-code").textContent, "def ok():\n    return 1", "import failure must preserve current plain text");
      assert.equal($("fl-preview-lang").textContent, "PYTHON");

      // 4b) Disconnect/reset while slow import is in flight cancels stale mount and clears code/outline/badge
      loadOutlineImpl = () => new Promise((resolve) => {
        releaseSlowOutline = () => resolve({
          createCodeWorkspace: ({ text, name }) => {
            const r = mkNode("section");
            r.textContent = `STALE:${name}:${text}`;
            return { root: r };
          },
        });
      });
      const slowPreview = api2.previewCode({ name: "late.c", text: "int late = 1;", lang: "c" });
      api2.resetView("未连接");
      assert.equal($("fl-preview-code").textContent, "");
      assert.equal($("fl-preview-outline-slot").textContent, "");
      assert.equal($("fl-preview-lang").hidden, true);
      releaseSlowOutline();
      assert.equal(await slowPreview, null);
      assert.equal($("fl-preview-code").textContent, "", "late import after disconnect must NOT restore stale code");

      // 4c) Filter deselection (0 matches) synchronously clears preview code, outline, and lang badge
      await $("fl-list").onclick();
      loadOutlineImpl = async () => ({
        createCodeWorkspace: ({ text }) => { const r = mkNode("section"); r.textContent = text; return { root: r }; },
      });
      await api2.previewCode({ name: "a.c", text: "int a = 1;", lang: "c" });
      $("fl-preview-outline-slot").textContent = "sym";
      $("fl-filter").value = "no-such-file";
      $("fl-filter").oninput();
      assert.equal($("fl-preview-code").textContent, "");
      assert.equal($("fl-preview-code").children.length, 0);
      assert.equal($("fl-preview-outline-slot").textContent, "");
      assert.equal($("fl-preview-lang").hidden, true);
      assert.equal($("fl-preview-lang").textContent, "");

      // 4d) Phase 5B R3: same-dir refresh keeps non-first selection & preview; deleting it clears title/code/outline and drops late read!
      let dirEntries = [
        { name: "alpha.bin", is_dir: false, size: 4096 },
        { name: "main.c", is_dir: false, size: 120 },
        { name: "z_driver.rs", is_dir: false, size: 240 },
      ];
      const refreshReads = new Map();
      const api3 = createFilesPage({
        $,
        invoke: async (cmd) => {
          if (cmd === "device_list") return dirEntries;
          if (cmd === "device_pull") return { bytes: 120, crc32: 0x11 };
          return null;
        },
        listen: async () => () => {},
        readFile: (path) => new Promise((resolve) => { refreshReads.set(path, resolve); }),
        dlgOpen: async () => null,
        dlgSave: async ({ defaultPath }) => defaultPath,
        toast: () => {},
        notify: () => {},
        en: (s) => s,
        agDialog: async () => ({ ok: false }),
        agConfirm: async () => false,
        hex8: () => "00000011",
        switchMode: () => {},
        switchPaneMode: () => {},
        syncPaneCtl: () => {},
        setCurrentBaud: () => {},
        doOpen: async () => {},
        doClose: async () => {},
        refreshPorts: async () => {},
        refreshStats: async () => {},
        initialMainConnected: true,
        loadCodeOutline: async () => ({
          createCodeWorkspace: ({ text, name }) => {
            const r = mkNode("section");
            r.dataset.name = name;
            r.textContent = `WS:${name}:${text}`;
            return { root: r };
          },
        }),
      });
      $("fl-filter").value = "";
      $("fl-dir").value = "/proj";
      await $("fl-list").onclick();
      // Select non-first item `main.c` and preview it
      const mainRow = $("fl-items").querySelectorAll(".fl-row").find((r) => r.dataset.name === "main.c");
      assert.ok(mainRow);
      mainRow.onclick();
      assert.equal($("fl-items").dataset.value, "main.c");
      await api3.previewCode({ name: "main.c", text: "int keep_me = 1;", lang: "c" });
      assert.equal($("fl-preview-code").children[0]?.dataset?.name, "main.c");

      // Refresh same directory while `main.c` still exists -> MUST keep `main.c` selected AND keep preview intact!
      await $("fl-list").onclick();
      assert.equal($("fl-items").dataset.value, "main.c", "same-dir refresh must preserve non-first selection");
      assert.equal($("fl-preview-code").children[0]?.dataset?.name, "main.c", "same-dir refresh must preserve active preview when selection unchanged");

      // Start a pull/read on `main.c`, then delete `main.c` from directory and refresh -> clears title/code/outline AND drops late read!
      const pullPromise = $("fl-pull").onclick();
      await pullPromise;
      assert.ok(refreshReads.has("main.c"));
      $("fl-preview-outline-slot").textContent = "keep_me";
      dirEntries = [
        { name: "alpha.bin", is_dir: false, size: 4096 },
        { name: "z_driver.rs", is_dir: false, size: 240 },
      ];
      await $("fl-list").onclick();
      assert.equal($("fl-items").dataset.value, "alpha.bin");
      assert.equal($("fl-preview-meta").textContent, "alpha.bin · 4.0 KB");
      assert.equal($("fl-preview-code").textContent, "");
      assert.equal($("fl-preview-code").children.length, 0);
      assert.equal($("fl-preview-outline-slot").textContent, "");
      assert.equal($("fl-preview-lang").hidden, true);
      assert.equal($("fl-preview-lang").textContent, "");

      // Now late readFile for deleted `main.c` resolves -> MUST NOT overwrite cleared preview!
      refreshReads.get("main.c")(new TextEncoder().encode("int zombie = 1;"));
      await new Promise((r) => setTimeout(r, 0));
      assert.equal($("fl-preview-code").textContent, "", "late read of deleted file must NOT overwrite cleared preview");
      assert.equal($("fl-preview-code").children.length, 0);
      assert.equal($("fl-preview-lang").hidden, true);
    } finally {
      globalThis.document = prevDoc;
      globalThis.localStorage = prevLS;
    }
  }

  // 5c) Agent chat code block highlight: syntax tokens + bit-for-bit identical pre.textContent
  {
    const prevDoc = globalThis.document;
    const mkEl = (tag) => {
      const classes = new Set();
      const children = [];
      let text = "";
      const el = {
        tagName: tag.toUpperCase(),
        className: "",
        dataset: {},
        children,
        classList: {
          add: (...cs) => cs.forEach((c) => classes.add(c)),
          contains: (c) => classes.has(c),
        },
        get textContent() {
          return children.length ? children.map((c) => c.textContent).join("") : text;
        },
        set textContent(v) {
          text = String(v ?? "");
          children.length = 0;
        },
        appendChild(c) {
          if (c?._frag) { children.push(...c.children); c.children.length = 0; }
          else if (c) children.push(c);
          return c;
        },
        replaceChildren(...nodes) {
          text = "";
          children.length = 0;
          for (const n of nodes) this.appendChild(n);
        },
      };
      return el;
    };
    globalThis.document = {
      createElement: (tag) => mkEl(tag),
      createTextNode: (v) => ({ textContent: String(v ?? "") }),
      createDocumentFragment: () => ({ _frag: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
    };
    try {
      const pre = mkEl("pre");
      const raw = 'fn boot(n: u32) -> u32 {\r\n    let s = "ok";\r\n    n + 1\r\n}';
      const ok = applyChatCodeHighlight(pre, raw, "rust", codeBlockMod);
      assert.equal(ok, true);
      assert.equal(pre.dataset.hlLang, "rust");
      assert.equal(pre.dataset.hlDone, "1");
      assert.equal(pre.classList.contains("agcode-hl"), true);
      assert.equal(pre.textContent, raw, "highlighted <pre> MUST preserve bit-for-bit identical textContent");
      const lines = pre.children.filter((c) => c.className === "agcode-line");
      assert.equal(lines.length, 4);
      assert.equal(lines[0].dataset.line, "1");
      assert.equal(lines[3].dataset.line, "4");
      assert.ok(lines[0].children.some((c) => c.className === "tok-keyword" && c.textContent === "fn"));
      assert.ok(lines[0].children.some((c) => c.className === "tok-type" && c.textContent === "u32"));
      assert.ok(lines[1].children.some((c) => c.className === "tok-string" && c.textContent === '"ok"'));
    } finally {
      globalThis.document = prevDoc;
    }
  }
}

console.log(JSON.stringify({ ok: true, suite: "phase5a-5b-ui" }));
