import assert from "node:assert/strict";
import {
  createTransferTabsManager,
  DEFAULT_PATH_TEMPLATE,
  formatTabSubLabel,
  resolveStoragePath,
  sanitizePathSegment,
  sanitizeTabsState,
} from "../src/transfer-tabs.js";

// 1) Monotonic non-renumbering IDs on close (#1, #2, #3 -> close #2 -> #3 stays #3, next is #4)
{
  let persisted = null;
  const mgr = createTransferTabsManager({
    initialState: null,
    onPersist: (s) => { persisted = s; },
  });
  assert.deepEqual(mgr.linkTabs().map((t) => t.id), [1]);
  assert.equal(mgr.activeLinkId, 1);

  const t2 = mgr.addLinkTab();
  const t3 = mgr.addLinkTab();
  assert.equal(t2.id, 2);
  assert.equal(t3.id, 3);
  assert.deepEqual(mgr.linkTabs().map((t) => t.id), [1, 2, 3]);

  // Close #2 -> #3 MUST NOT renumber to #2!
  const res = mgr.closeTab("link:2");
  assert.equal(res.closed.id, 2);
  assert.deepEqual(mgr.linkTabs().map((t) => t.id), [1, 3]);
  assert.equal(persisted.nextId, 4);

  // Next added tab MUST be #4!
  const t4 = mgr.addLinkTab();
  assert.equal(t4.id, 4);
  assert.deepEqual(mgr.linkTabs().map((t) => t.id), [1, 3, 4]);

  // Background RX isolation & unread counter
  mgr.activate("link:1");
  mgr.pushBackgroundEntry(3, { dir: "RX", ts_ms: 10, text: "FROM_COM5" });
  mgr.pushBackgroundEntry(3, { dir: "RX", ts_ms: 11, text: "LINE_2" });
  assert.equal(mgr.getLinkTab(1).rxBuffer.length, 0);
  assert.equal(mgr.getLinkTab(3).rxBuffer.length, 2);
  assert.equal(mgr.getLinkTab(3).unread, 2);

  // Switching to #3 clears unread
  mgr.activate("link:3");
  assert.equal(mgr.getLinkTab(3).unread, 0);

  // Cannot close the very last link tab
  mgr.closeTab("link:1");
  mgr.closeTab("link:4");
  const blocked = mgr.closeTab("link:3");
  assert.equal(blocked.blocked, "last");
  assert.deepEqual(mgr.linkTabs().map((t) => t.id), [3]);
}

// 2) Storage path template resolution + sanitization
{
  const fixedNow = new Date(2026, 11, 9, 20, 15, 30); // 2026-12-09 20:15:30
  const r1 = resolveStoragePath({
    root: "D:\\KDockLogs",
    template: DEFAULT_PATH_TEMPLATE,
    index: 2,
    port: "COM5",
    mode: "serial",
    now: fixedNow,
    fileName: "session.jsonl",
  });
  assert.equal(r1.dir, "D:\\KDockLogs\\COM5\\2026-12-09\\main_2");
  assert.equal(r1.fullPath, "D:\\KDockLogs\\COM5\\2026-12-09\\main_2\\session.jsonl");
  assert.equal(r1.usedTemplate, true);

  // Traversal and illegal characters sanitized
  assert.equal(sanitizePathSegment("..\\COM:3*?/"), "_COM_3_");
  const r2 = resolveStoragePath({
    root: "D:\\Logs",
    template: "{port}/{date}/../{index}",
    index: 3,
    port: "COM12",
    now: fixedNow,
  });
  assert.equal(r2.dir, "D:\\Logs\\COM12\\2026-12-09\\3");
}

// 3) Persistence migration & unplugged COM port placeholder
{
  const migrated = sanitizeTabsState(null, { mode: "serial", port: "COM7", baud: 921600, pathTemplate: "{root}/{port}" });
  assert.equal(migrated.tabs.length, 1);
  assert.equal(migrated.tabs[0].id, 1);
  assert.equal(migrated.tabs[0].prefs.port, "COM7");
  assert.equal(migrated.tabs[0].prefs.pathTemplate, "{root}/{port}");

  const subMissing = formatTabSubLabel({ prefs: { mode: "serial", port: "COM7" }, stats: null }, ["COM3", "COM5"]);
  assert.equal(subMissing.text, "COM7");
  assert.equal(subMissing.missing, true);

  const subPresent = formatTabSubLabel({ prefs: { mode: "serial", port: "COM3" }, stats: null }, ["COM3", "COM5"]);
  assert.equal(subPresent.text, "COM3");
  assert.equal(subPresent.missing, false);
}

console.log(JSON.stringify({ ok: true, tests: 3 }));
