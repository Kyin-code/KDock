import assert from "node:assert/strict";
import { cleanFlashDeviceDesc } from "../src/flash-page.js";
import {
  FTP_ONLY_MODES,
  isFtpOnlyMode,
  isSafeLocalFileName,
  normalizeLocalPath,
  normalizeLocalPathKey,
  parentLocalPath,
  joinLocalPath,
  shouldRefreshLocalAfterDownload,
  shouldAutoLoadLocalOnShow,
  findDownloadPathConflict,
  createFtpTransferQueue,
} from "../src/files-guard.js";
import { createFilesPage } from "../src/files-page.js";
import {
  sanitizeHistoryAlias,
  extractRemoteHistoryTarget,
  formatHistoryEndpoint,
  buildUrlFromHistoryTarget,
} from "../src/capture-page.js";
import {
  base64PngToBlob,
  createOcrClipboardController,
} from "../src/ocr-page.js";

// ── 1) REQ-08 Flash: OpenOCD Tcl .cfg snippet noise filtering ────────────────
{
  assert.equal(cleanFlashDeviceDesc("if { [info exists CHIPNAME] } {", { src: "target" }), "");
  assert.equal(cleanFlashDeviceDesc("source [find target/icepick.cfg]", { src: "board" }), "");
  assert.equal(cleanFlashDeviceDesc("set _CHIPNAME stm32f4x", { src: "target" }), "");
  assert.equal(cleanFlashDeviceDesc("swj_newdap $_CHIPNAME cpu -irlen 4", { src: "target" }), "");
  assert.equal(cleanFlashDeviceDesc("adapter speed 4000", { src: "interface" }), "");
  assert.equal(
    cleanFlashDeviceDesc("STM32F4 series Cortex-M4 MCU", { src: "target" }),
    "STM32F4 series Cortex-M4 MCU",
  );
  assert.equal(
    cleanFlashDeviceDesc("", { src: "jlink", vendor: "ST", core: "Cortex-M4" }),
    "ST · Cortex-M4",
  );
}

// ── 2) REQ-09 Files: FTP-only filter, safe single-filename join & cancel state machine ──
{
  assert.deepEqual(FTP_ONLY_MODES, ["ftp", "ftps", "ftps_implicit"]);
  assert.equal(isFtpOnlyMode("ftp"), true);
  assert.equal(isFtpOnlyMode("ftps"), true);
  assert.equal(isFtpOnlyMode("ftps_implicit"), true);
  assert.equal(isFtpOnlyMode("serial"), false);
  assert.equal(isFtpOnlyMode("tftp"), false);
  assert.equal(isFtpOnlyMode(""), false);

  assert.equal(normalizeLocalPath("C:/Users/dev//proj/"), "C:\\Users\\dev\\proj");
  assert.equal(normalizeLocalPath("C:"), "C:\\");
  assert.equal(parentLocalPath("C:\\Users\\dev\\proj"), "C:\\Users\\dev");
  assert.equal(parentLocalPath("C:\\Users"), "C:\\");
  assert.equal(parentLocalPath("C:\\"), "C:\\");
  assert.equal(joinLocalPath("C:\\Users\\dev", "app.bin"), "C:\\Users\\dev\\app.bin");
  assert.equal(joinLocalPath("C:\\", "app.bin"), "C:\\app.bin");
  assert.equal(normalizeLocalPath("/var/log//"), "/var/log");
  assert.equal(parentLocalPath("/var/log"), "/var");
  assert.equal(parentLocalPath("/"), "/");
  assert.equal(joinLocalPath("/var/log", "sys.txt"), "/var/log/sys.txt");

  // Single-filename guard: reject traversal, slashes, drive colons, empty, leading/trailing whitespace & trailing dot
  for (const bad of [
    "", " ", "firmware.bin ", " firmware.bin", "\tfirmware.bin", "firmware.bin\n", "firmware.bin.",
    ".", "..", "../evil.bin", "a/b.bin", "a\\b.bin", "C:evil.bin", "foo*bar",
  ]) {
    assert.equal(isSafeLocalFileName(bad), false, `Expected unsafe filename: ${JSON.stringify(bad)}`);
    assert.throws(() => joinLocalPath("C:\\Users\\dev", bad));
  }
  assert.equal(isSafeLocalFileName("firmware-v1.2.bin"), true);
  assert.equal(isSafeLocalFileName("my firmware.bin"), true);

  // Unified normalized path key & conflict detection (Windows case-insensitive, POSIX case-sensitive)
  assert.equal(normalizeLocalPathKey("C:/Demo/Firmware.BIN"), "c:\\demo\\firmware.bin");
  assert.equal(normalizeLocalPathKey("/tmp/App.bin"), "/tmp/App.bin");
  assert.equal(
    findDownloadPathConflict({
      targetPath: "C:\\Demo\\FIRMWARE.BIN",
      localEntries: [{ name: "firmware.bin", path: "C:\\demo\\firmware.bin", is_dir: false }],
    })?.kind,
    "existing",
  );
  assert.equal(
    findDownloadPathConflict({
      targetPath: "/tmp/Firmware.bin",
      localEntries: [{ name: "firmware.bin", path: "/tmp/firmware.bin", is_dir: false }],
    }),
    null,
  );
  assert.equal(
    findDownloadPathConflict({
      targetPath: "c:\\demo\\app.bin",
      queueJobs: [{ transferId: "t1", direction: "download", status: "queued", localPath: "C:\\Demo\\APP.BIN" }],
    })?.kind,
    "queued",
  );

  // Local directory navigation guards (CR #387-1)
  assert.equal(shouldRefreshLocalAfterDownload({ localState: "ready", localDir: "C:\\dirA", inFlightCount: 0, targetLocalPath: "C:\\dirA\\a.bin" }), true);
  assert.equal(shouldRefreshLocalAfterDownload({ localState: "loading", localDir: "C:\\dirA", inFlightCount: 1, targetLocalPath: "C:\\dirA\\a.bin" }), false);
  assert.equal(shouldRefreshLocalAfterDownload({ localState: "error", localDir: "", inFlightCount: 0, targetLocalPath: "C:\\dirA\\a.bin" }), false);
  assert.equal(shouldRefreshLocalAfterDownload({ localState: "ready", localDir: "C:\\dirB", inFlightCount: 0, targetLocalPath: "C:\\dirA\\a.bin" }), false);
  assert.equal(shouldAutoLoadLocalOnShow({ localState: "idle", hasEntries: false }), true);
  assert.equal(shouldAutoLoadLocalOnShow({ localState: "loading", hasEntries: false }), false);
  assert.equal(shouldAutoLoadLocalOnShow({ localState: "error", hasEntries: false }), false);

  // Queue reservation: sequential enqueues to same case-folded Windows target path rejected while active, allowed once finished
  {
    let finishFirst;
    const rq = createFtpTransferQueue({
      runDownload: async () => {
        await new Promise((r) => { finishFirst = r; });
        return { bytes: 64 };
      },
    });
    const j1 = rq.enqueue({ direction: "download", sessionId: 5, name: "App.bin", localPath: "C:\\Demo\\App.bin", remotePath: "/App.bin" });
    await Promise.resolve();
    assert.throws(
      () => rq.enqueue({ direction: "download", sessionId: 5, name: "app.bin", localPath: "c:\\demo\\app.bin", remotePath: "/app.bin" }),
      /目标路径已有排队或传输中/,
    );
    finishFirst();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(rq.list().find((x) => x.transferId === j1.transferId).status, "done");
    const j2 = rq.enqueue({ direction: "download", sessionId: 5, name: "app.bin", localPath: "c:\\demo\\app.bin", remotePath: "/app.bin" });
    assert.ok(j2.transferId);
    finishFirst();
    await new Promise((r) => setTimeout(r, 10));
  }

  // Real createFilesPage local-nav anti-fallback regression (CR #387-1):
  // Hang dir B -> prior download to A completes -> B resolves OR rejects -> MUST NOT re-request A or fall back to A as ready!
  {
    const els = new Map();
    const makeEl = (id) => ({
      id, value: "", textContent: "", innerHTML: "", checked: false, hidden: false, disabled: false,
      dataset: {}, style: {}, options: [],
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute() {}, removeAttribute() {}, append() {}, appendChild() {}, replaceChildren() {}, querySelectorAll: () => [],
      addEventListener() {},
    });
    const $ = (id) => {
      if (!els.has(id)) els.set(id, makeEl(id));
      return els.get(id);
    };
    const prevLS = globalThis.localStorage;
    const prevDoc = globalThis.document;
    const lsMap = new Map();
    globalThis.localStorage = {
      getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
      setItem: (k, v) => lsMap.set(k, String(v)),
    };
    globalThis.document = {
      documentElement: { dataset: {} },
      createElement: (tag) => makeEl(tag),
      createDocumentFragment: () => makeEl("frag"),
    };
    const listCalls = [];
    const listResolvers = new Map();
    const getCalls = [];
    const getResolvers = new Map();
    const closeCalls = [];
    const toasts = [];
    let nextOpenId = 1;
    let listMode = "normal"; // "normal" | "throw" | "non-array" | "hang"
    let hangPreCheckResolver = null;
    try {
      $("fl-mode").value = "ftp";
      $("fl-net-host").value = "127.0.0.1";
      $("fl-net-port").value = "21";
      const fp = createFilesPage({
        $,
        invoke: async (cmd, args) => {
          if (cmd === "netfs_open") {
            const id = nextOpenId++;
            return { id, label: `FTP 127.0.0.1:21 (#${id})`, note: "" };
          }
          if (cmd === "netfs_close") {
            closeCalls.push(args.id);
            return null;
          }
          if (cmd === "netfs_list") return [];
          if (cmd === "netfs_local_list") {
            listCalls.push(args.path);
            if (listMode === "throw") throw new Error("io failure");
            if (listMode === "non-array") return { invalid: true };
            if (listMode === "hang") {
              return await new Promise((resolve) => { hangPreCheckResolver = resolve; });
            }
            if (args.path === "C:\\dirA") return [{ name: "old.txt", path: "C:\\dirA\\old.txt", size: 10, is_dir: false }];
            return await new Promise((resolve, reject) => listResolvers.set(args.path, { resolve, reject }));
          }
          if (cmd === "netfs_get") {
            getCalls.push(args);
            return await new Promise((resolve) => getResolvers.set(args.transferId, () => resolve({ bytes: 32, path: args.saveTo, crc32: 0, transferId: args.transferId })));
          }
          if (cmd === "netfs_cancel") return true;
          return null;
        },
        toast(m) { toasts.push(String(m)); },
        notify() {},
        en: (s) => s,
        readFile: async () => new Uint8Array(),
        dlgOpen: async () => null,
        dlgSave: async () => null,
        agDialog: async () => ({ ok: false }),
        agConfirm: async () => false,
        hex8: () => "00000000",
        switchMode() {},
        switchPaneMode() {},
        syncPaneCtl() {},
        setCurrentBaud() {},
        doOpen: async () => {},
        doClose: async () => {},
        refreshPorts() {},
        refreshStats() {},
      });

      // Open FTP session #1
      await $("fl-open").onclick();
      assert.equal(fp.netStatus().netId, 1);

      // Step 1: Load dir A -> ready
      await fp.listLocal("C:\\dirA");
      assert.deepEqual(fp.localState(), { state: "ready", dir: "C:\\dirA", inFlight: 0 });

      // Step 2: Enqueue download targeting C:\dirA\a.bin (overwriteConfirmed so pre-write check doesn't list C:\dirA)
      const q = fp.getTransferQueue();
      const jobA = q.enqueue({ direction: "download", sessionId: 1, name: "a.bin", localPath: "C:\\dirA\\a.bin", remotePath: "/a.bin", overwriteConfirmed: true });
      await Promise.resolve();

      // Step 3: Start navigation to dir B (hangs in-flight)
      const navB = fp.listLocal("C:\\dirB");
      assert.equal(fp.localState().state, "loading");
      assert.equal(fp.localState().dir, "");
      assert.equal(fp.localState().inFlight, 1);

      // Step 4: Prior download to A finishes WHILE B is pending -> MUST NOT re-request C:\dirA!
      const callsBefore = listCalls.length;
      getResolvers.get(jobA.transferId)();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(listCalls.length, callsBefore, "Completing download to A while B is loading must NOT re-request A");
      assert.equal(fp.localState().state, "loading");

      // Step 5a: B succeeds -> lands cleanly on C:\dirB (never fell back to A)
      listResolvers.get("C:\\dirB").resolve([{ name: "b.txt", path: "C:\\dirB\\b.txt", size: 5, is_dir: false }]);
      await navB;
      assert.deepEqual(fp.localState(), { state: "ready", dir: "C:\\dirB", inFlight: 0 });

      // Step 5b: Start download to B, hang nav to C, complete download to B, reject C -> stays error (never falls back to B!)
      const jobB = q.enqueue({ direction: "download", sessionId: 1, name: "b.bin", localPath: "C:\\dirB\\b.bin", remotePath: "/b.bin", overwriteConfirmed: true });
      await Promise.resolve();
      const navC = fp.listLocal("C:\\dirC");
      const callsBeforeC = listCalls.length;
      getResolvers.get(jobB.transferId)();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(listCalls.length, callsBeforeC, "Completing download to B while C is loading must NOT re-request B");
      listResolvers.get("C:\\dirC").reject(new Error("access denied"));
      await navC;
      assert.deepEqual(fp.localState(), { state: "error", dir: "", inFlight: 0 });

      // Step 6 (CR #404 R4): Strict fail-closed pre-write netfs_local_list checks -> netfs_get calls MUST stay 0!
      const getsBeforeFailClosed = getCalls.length;

      // 6a) netfs_local_list throws -> abort download, netfs_get not called
      listMode = "throw";
      const jThrow = q.enqueue({ direction: "download", sessionId: 1, name: "fail1.bin", localPath: "C:\\dirA\\fail1.bin", remotePath: "/fail1.bin", overwriteConfirmed: false });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(q.list().find((x) => x.transferId === jThrow.transferId).status, "error");
      assert.equal(getCalls.length, getsBeforeFailClosed, "Throwing netfs_local_list must fail-closed with 0 netfs_get calls");

      // 6b) netfs_local_list returns non-array -> abort download, netfs_get not called
      listMode = "non-array";
      const jBad = q.enqueue({ direction: "download", sessionId: 1, name: "fail2.bin", localPath: "C:\\dirA\\fail2.bin", remotePath: "/fail2.bin", overwriteConfirmed: false });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(q.list().find((x) => x.transferId === jBad.transferId).status, "error");
      assert.equal(getCalls.length, getsBeforeFailClosed, "Non-array netfs_local_list must fail-closed with 0 netfs_get calls");

      // 6c) Cancel during await netfs_local_list -> closes old sid=1 via netfs_close EXACTLY ONCE, 0 netfs_get calls!
      listMode = "hang";
      const jCancel = q.enqueue({ direction: "download", sessionId: 1, name: "cancel_pre.bin", localPath: "C:\\dirA\\cancel_pre.bin", remotePath: "/cancel_pre.bin", overwriteConfirmed: false });
      await new Promise((r) => setTimeout(r, 10));
      await q.cancel(jCancel.transferId);
      hangPreCheckResolver([]);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(q.list().find((x) => x.transferId === jCancel.transferId).status, "cancelled");
      assert.equal(getCalls.length, getsBeforeFailClosed, "Cancelling during pre-write await must invoke 0 netfs_get calls");
      assert.equal(fp.netStatus().netId, 0);
      assert.deepEqual(closeCalls, [1], "Pre-check cancel must close leaked FTP session #1 exactly once");

      // Reopen gets NEW session #2; manual disconnect + immediate reconnect to #3 while #2's pre-check was hung
      // MUST close #2 exactly once and MUST NEVER close new session #3!
      listMode = "hang";
      await $("fl-open").onclick();
      assert.equal(fp.netStatus().netId, 2);
      const jDisc = q.enqueue({ direction: "download", sessionId: 2, name: "disc_pre.bin", localPath: "C:\\dirA\\disc_pre.bin", remotePath: "/disc_pre.bin", overwriteConfirmed: false });
      await new Promise((r) => setTimeout(r, 10));
      const staleResolver = hangPreCheckResolver;
      await $("fl-close").onclick();
      await $("fl-open").onclick();
      assert.equal(fp.netStatus().netId, 3);
      staleResolver([]);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(q.list().find((x) => x.transferId === jDisc.transferId).status, "cancelled");
      assert.equal(getCalls.length, getsBeforeFailClosed, "Disconnecting during pre-write await must invoke 0 netfs_get calls");
      assert.deepEqual(closeCalls, [1, 2], "Manual disconnect + stale pre-check must close #2 once and NEVER close new #3");
      assert.equal(fp.netStatus().netId, 3, "New FTP session #3 must remain healthy and open");
    } finally {
      if (prevLS === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevLS;
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  }

  // 2a) FIFO queue + strict sessionId & transferId progress + multi-job cancel session retirement + reconnect
  const started = [];
  const cancelled = [];
  const retiredSessions = [];
  const resolvers = new Map();
  const q = createFtpTransferQueue({
    runUpload: async (job) => {
      started.push({ tid: job.transferId, sid: job.sessionId, name: job.name });
      await new Promise((r) => resolvers.set(job.transferId, r));
      return { bytes: job.totalBytes || 1024 };
    },
    runDownload: async (job) => {
      started.push({ tid: job.transferId, sid: job.sessionId, name: job.name });
      await new Promise((r) => resolvers.set(job.transferId, r));
      return { bytes: job.totalBytes || 2048 };
    },
    cancelRemote: async (sessionId, transferId) => {
      cancelled.push({ sessionId, transferId });
      return true;
    },
    onCancelledSession: (sid) => retiredSessions.push(sid),
  });
  const byId = (tid) => q.list().find((j) => j.transferId === tid);

  const a = q.enqueue({ direction: "upload", sessionId: 7, name: "a.bin", localPath: "C:\\a.bin", remotePath: "/a.bin", totalBytes: 1024 });
  const b = q.enqueue({ direction: "download", sessionId: 7, name: "b.bin", localPath: "C:\\b.bin", remotePath: "/b.bin", totalBytes: 2048 });
  await Promise.resolve();
  assert.equal(started.length, 1);
  assert.equal(byId(a.transferId).status, "running");
  assert.equal(byId(b.transferId).status, "queued");

  // Strict sessionId + transferId progress matching
  assert.equal(q.onProgress({ transferId: a.transferId, bytes: 100 }), false, "Missing session id must be ignored");
  assert.equal(q.onProgress({ id: 0, transferId: a.transferId, bytes: 100 }), false);
  assert.equal(q.onProgress({ id: 7, transferId: "wrong-id", bytes: 500 }), false);
  assert.equal(q.onProgress({ id: 99, transferId: a.transferId, bytes: 500 }), false);
  assert.equal(q.onProgress({ id: 7, transferId: a.transferId, bytes: 512 }), true);
  assert.equal(byId(a.transferId).doneBytes, 512);

  // Cancel running job A on session 7 -> job B (queued on session 7) MUST be cancelled and NEVER start on retired session 7!
  assert.equal(await q.cancel(a.transferId), true);
  assert.deepEqual(cancelled, [{ sessionId: 7, transferId: a.transferId }]);
  resolvers.get(a.transferId)();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(byId(a.transferId).status, "cancelled");
  assert.equal(byId(b.transferId).status, "cancelled");
  assert.equal(started.length, 1, "Queued job B must NEVER run on retired session 7");
  assert.deepEqual(retiredSessions, [7]);

  // Reconnect new session 8 -> job C runs and succeeds cleanly!
  const c = q.enqueue({ direction: "download", sessionId: 8, name: "c.bin", localPath: "C:\\c.bin", remotePath: "/c.bin", totalBytes: 512 });
  await Promise.resolve();
  assert.equal(started.length, 2);
  assert.equal(started[1].sid, 8);
  resolvers.get(c.transferId)();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(byId(c.transferId).status, "done");
  q.clearFinished();
  assert.equal(q.list().length, 0);

  // 2b) Rejected/throwing cancelRemote when transfer succeeds MUST settle as done & keep healthy session alive!
  for (const mode of ["false", "throw"]) {
    let retired = 0;
    let doneCount = 0;
    let finishJob;
    const q2 = createFtpTransferQueue({
      runDownload: async () => {
        await new Promise((r) => { finishJob = r; });
        return { bytes: 777 };
      },
      cancelRemote: async () => {
        if (mode === "throw") throw new Error("cancel rpc failed");
        return false;
      },
      onJobDone: () => { doneCount += 1; },
      onCancelledSession: () => { retired += 1; },
    });
    const j = q2.enqueue({ direction: "download", sessionId: 11, name: "ok.bin", localPath: "C:\\ok.bin", remotePath: "/ok.bin", totalBytes: 777 });
    await Promise.resolve();
    assert.equal(await q2.cancel(j.transferId), false);
    finishJob();
    await new Promise((r) => setTimeout(r, 10));
    const settled = q2.list().find((x) => x.transferId === j.transferId);
    assert.equal(settled.status, "done", `cancelRemote(${mode}) must not mark succeeded job cancelled`);
    assert.equal(doneCount, 1);
    assert.equal(retired, 0, `cancelRemote(${mode}) must not retire healthy session`);
  }
}

// ── 3) #45 Capture: Whole-alias credential rejection & no silent TLS downgrade ──
{
  assert.equal(sanitizeHistoryAlias("测试机 (Lab-01)"), "测试机 (Lab-01)");
  assert.equal(sanitizeHistoryAlias("admin:secret@host/path?token=1"), "", "Suspicious credential/URL alias must be rejected as a whole");
  assert.equal(sanitizeHistoryAlias("password=not-stored"), "");
  assert.equal(sanitizeHistoryAlias("rtsp://192.168.1.50/live"), "");
  assert.equal(sanitizeHistoryAlias("a".repeat(80)).length, 64);

  const vnc = extractRemoteHistoryTarget("vnc", { host: "Lab-Box.LOCAL", port: "5901", alias: "工控机 (1)" });
  assert.deepEqual(vnc, { host: "lab-box.local", port: 5901, mode: "vnc", alias: "工控机 (1)" });
  assert.deepEqual(Object.keys(vnc).sort(), ["alias", "host", "mode", "port"]);

  const vncBadAlias = extractRemoteHistoryTarget("vnc", { host: "192.168.1.2", port: 5900, alias: "user:pass@192.168.1.2" });
  assert.deepEqual(vncBadAlias, { host: "192.168.1.2", port: 5900, mode: "vnc", alias: "" });

  const vncV6 = extractRemoteHistoryTarget("vnc", { host: "[::1]", port: 5900 });
  assert.deepEqual(vncV6, { host: "::1", port: 5900, mode: "vnc", alias: "" });
  assert.equal(formatHistoryEndpoint(vncV6), "[::1]:5900");

  // Plaintext rtsp/rtmp/tcp strip credentials, path, and query tokens cleanly
  const rtsp = extractRemoteHistoryTarget("rtsp", {
    url: "rtsp://admin:supersecret@192.168.1.50:8554/live/ch1?token=xyz",
    alias: "Camera-1",
  });
  assert.deepEqual(rtsp, { host: "192.168.1.50", port: 8554, mode: "rtsp", alias: "Camera-1" });
  assert.equal(buildUrlFromHistoryTarget(rtsp), "rtsp://192.168.1.50:8554/");

  const rtspDefault = extractRemoteHistoryTarget("rtsp", { url: "rtsp://cam.local/stream" });
  assert.deepEqual(rtspDefault, { host: "cam.local", port: 554, mode: "rtsp", alias: "" });

  const rtmpDefault = extractRemoteHistoryTarget("rtmp", { url: "rtmp://10.0.0.5/live/app" });
  assert.deepEqual(rtmpDefault, { host: "10.0.0.5", port: 1935, mode: "rtmp", alias: "" });
  assert.equal(buildUrlFromHistoryTarget(rtmpDefault), "rtmp://10.0.0.5:1935/");

  const h264Tcp = extractRemoteHistoryTarget("h264", { url: "tcp://192.168.10.2:5000?listen=1" });
  assert.deepEqual(h264Tcp, { host: "192.168.10.2", port: 5000, mode: "h264", alias: "" });
  assert.equal(buildUrlFromHistoryTarget(h264Tcp), "tcp://192.168.10.2:5000");

  // Secure/non-lossless stream schemes MUST be skipped (forbid silent TLS -> plaintext downgrade!)
  assert.equal(extractRemoteHistoryTarget("rtsp", { url: "rtsps://cam.local:322/live" }), null);
  assert.equal(extractRemoteHistoryTarget("rtmp", { url: "rtmps://live.example.com:443/app" }), null);
  assert.equal(extractRemoteHistoryTarget("h264", { url: "https://media.example.com:443/stream" }), null);
  assert.equal(extractRemoteHistoryTarget("h264", { url: "wss://media.example.com:443/ws" }), null);
  assert.equal(extractRemoteHistoryTarget("h264", { url: "udp://192.168.1.5:5000" }), null);

  // Desktop, local files, and malformed inputs return null
  assert.equal(extractRemoteHistoryTarget("desktop", {}), null);
  assert.equal(extractRemoteHistoryTarget("h264", { url: "D:\\recordings\\demo.h264" }), null);
  assert.equal(extractRemoteHistoryTarget("h264", { url: "/tmp/demo.h264" }), null);
  assert.equal(extractRemoteHistoryTarget("vnc", { host: "vnc://host", port: 5900 }), null);
  assert.equal(extractRemoteHistoryTarget("vnc", { host: "host", port: 0 }), null);
  assert.equal(extractRemoteHistoryTarget("vnc", { host: "host", port: 70000 }), null);
}

// ── 4) REQ-20 OCR: Clipboard priority, unified paste epoch, delayed native & leave-return invalidation ──
{
  const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const blob = base64PngToBlob(PNG_B64);
  assert.equal(blob.type, "image/png");
  assert.equal(blob.size, 68);
  assert.throws(() => base64PngToBlob(""));
  assert.throws(() => base64PngToBlob("not-base64!!!"));

  let active = true;
  const backendCalls = [];
  const nativeFiles = [];
  const base64Loaded = [];
  let emptyHits = 0;
  let pendingResolve = null;
  let nextCustomId = "";

  const ctrl = createOcrClipboardController({
    invoke: async (cmd, args) => {
      backendCalls.push([cmd, args]);
      if (args.requestId.startsWith("req-slow")) {
        return await new Promise((r) => { pendingResolve = r; });
      }
      if (args.requestId === "req-empty") {
        return { requestId: args.requestId, dataBase64: null };
      }
      if (args.requestId === "req-mismatch") {
        return { requestId: "other-id", dataBase64: PNG_B64 };
      }
      return { requestId: args.requestId, dataBase64: PNG_B64 };
    },
    isPageActive: () => active,
    onNativeFile: (f) => nativeFiles.push(f),
    onBase64Image: (b64, id) => base64Loaded.push({ b64, id }),
    onEmpty: () => { emptyHits += 1; },
    makeRequestId: (n) => nextCustomId || `req-${n}`,
    fallbackDelayMs: 15,
  });

  // 4a) Native paste image priority
  const fakeImgFile = { type: "image/png", size: 68 };
  let prevented = false;
  assert.equal(
    ctrl.handlePaste({
      defaultPrevented: false,
      clipboardData: { files: [fakeImgFile] },
      preventDefault() { prevented = true; },
    }),
    "native",
  );
  assert.equal(prevented, true);
  assert.equal(nativeFiles.length, 1);
  assert.equal(backendCalls.length, 0);

  // 4b) Plain text paste inside textarea passes through untouched
  let textPrevented = false;
  assert.equal(
    ctrl.handlePaste({
      defaultPrevented: false,
      target: { tagName: "TEXTAREA" },
      clipboardData: { files: [], items: [], types: ["text/plain"], getData: () => "hello" },
      preventDefault() { textPrevented = true; },
    }),
    "text-passthrough",
  );
  assert.equal(textPrevented, false);
  assert.equal(backendCalls.length, 0);

  // 4c) Keydown Ctrl+V followed by paste -> strictly 1 backend call
  assert.equal(ctrl.handleKeydown({ ctrlKey: true, key: "v", target: { tagName: "DIV" } }), "scheduled");
  assert.equal(
    ctrl.handlePaste({
      defaultPrevented: false,
      target: { tagName: "DIV" },
      clipboardData: { files: [], items: [] },
      preventDefault() {},
    }),
    "backend",
  );
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(backendCalls.length, 1);
  assert.equal(base64Loaded.length, 1);

  // 4d) Suppressed paste -> keydown fallback triggers once
  assert.equal(ctrl.handleKeydown({ ctrlKey: true, key: "v", target: { tagName: "DIV" } }), "scheduled");
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(backendCalls.length, 2);
  assert.equal(base64Loaded.length, 2);

  // 4e) Re-entrancy lock & duplicate/stale/empty checks
  nextCustomId = "req-slow-1";
  const firstRun = ctrl.pasteFromBackend("button");
  assert.equal(ctrl.isBusy(), true);
  assert.equal((await ctrl.pasteFromBackend("button")).status, "ignored");
  pendingResolve({ requestId: "req-slow-1", dataBase64: PNG_B64 });
  assert.equal((await firstRun).status, "loaded");
  assert.equal((await ctrl.pasteFromBackend("button")).status, "duplicate");
  nextCustomId = "req-mismatch";
  assert.equal((await ctrl.pasteFromBackend("button")).status, "stale");
  nextCustomId = "req-empty";
  assert.equal((await ctrl.pasteFromBackend("button")).status, "empty");
  assert.equal(emptyHits, 1);

  // 4f) Delayed native paste arriving while backend fallback is in-flight -> supersedes & discards stale backend response!
  const beforeLoaded = base64Loaded.length;
  nextCustomId = "req-slow-native-race";
  const slowFallback = ctrl.pasteFromBackend("keydown");
  assert.equal(ctrl.isBusy(), true);
  assert.equal(
    ctrl.handlePaste({
      defaultPrevented: false,
      clipboardData: { files: [fakeImgFile] },
      preventDefault() {},
    }),
    "native",
  );
  assert.equal(nativeFiles.length, 2);
  pendingResolve({ requestId: "req-slow-native-race", dataBase64: PNG_B64 });
  assert.equal((await slowFallback).status, "stale");
  assert.equal(base64Loaded.length, beforeLoaded, "Stale backend response must not overwrite delayed native paste");

  // 4g) Tab leave-and-return (invalidate) while in-flight -> old response discarded even after returning to OCR!
  nextCustomId = "req-slow-return";
  const leavePromise = ctrl.pasteFromBackend("button");
  active = false;
  ctrl.invalidate();
  active = true; // User returns to OCR BEFORE old IPC resolves!
  pendingResolve({ requestId: "req-slow-return", dataBase64: PNG_B64 });
  assert.equal((await leavePromise).status, "stale", "Leaving and returning must invalidate prior in-flight paste");
  assert.equal(base64Loaded.length, beforeLoaded);

  // After returning, a fresh explicit paste works immediately!
  nextCustomId = "req-fresh-after-return";
  assert.equal((await ctrl.pasteFromBackend("button")).status, "loaded");
  assert.equal(base64Loaded.length, beforeLoaded + 1);

  ctrl.destroy();
}

console.log(JSON.stringify({ ok: true, suite: "v5-wave3a-pages.unit" }));
