import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  shouldOfferUpdate,
  skipUpdate,
  remindUpdateLater,
  updateRemindAt,
  updateSuppressionReason,
  updateIdentity,
  UPDATE_REMIND_MS,
} from "../src/app-update.js";
import { createAppUpdateController } from "../src/app-update-controller.js";
import { createAppUpdateUi } from "../src/app-update-ui.js";
import { makeManifest } from "../scripts/release-manifest.mjs";
import { needsReleaseVersion } from "../scripts/tauri-entry.mjs";
import { verifyBuildEntry } from "../scripts/verify-tauri-build-entry.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

const info = {
  available: true,
  installerUrl: "mock-rolling",
  sha256: "Ab".repeat(32),
  latestVersion: "0.3.1",
  latestBuild: "abc123",
};
const storage = memoryStorage();
assert.equal(updateIdentity(info), "0.3.1|abc123");
assert.equal(shouldOfferUpdate(info, 1000, storage), true);
assert.equal(shouldOfferUpdate({ ...info, available: false }, 1000, storage), false);

skipUpdate(info, storage);
assert.equal(shouldOfferUpdate(info, 1000, storage), false);
assert.equal(shouldOfferUpdate({ ...info, latestBuild: "def456" }, 1000, storage), true);

const laterStorage = memoryStorage();
remindUpdateLater(info, 1000, laterStorage);
assert.equal(shouldOfferUpdate(info, 1000 + UPDATE_REMIND_MS - 1, laterStorage), false);
assert.equal(shouldOfferUpdate(info, 1000 + UPDATE_REMIND_MS + 1, laterStorage), true);
assert.equal(updateSuppressionReason(info, 1000 + 1, laterStorage), "deferred");
assert.ok(updateRemindAt(info, laterStorage) > 1000);
assert.equal(
  shouldOfferUpdate({ ...info, latestBuild: "newbuild" }, 1000 + 1, laterStorage),
  true,
  "deferring one build must not hide a newer build",
);

async function withUpdateControllerDom(run) {
  const status = { textContent: "", title: "", style: {} };
  const button = { disabled: false };
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  const oldSetInterval = globalThis.setInterval;
  globalThis.window = {
    addEventListener() {},
  };
  globalThis.document = {
    hidden: false,
    getElementById(id) {
      if (id === "set-update-status") return status;
      if (id === "set-check-update") return button;
      return null;
    },
    addEventListener() {},
  };
  globalThis.setInterval = () => 1;
  try {
    return await run(status, button);
  } finally {
    globalThis.window = oldWindow;
    globalThis.document = oldDocument;
    globalThis.setInterval = oldSetInterval;
  }
}

await withUpdateControllerDom(async () => {
  const controllerStorage = memoryStorage();
  const startupInfo = { ...info, latestVersion: "0.3.2", latestBuild: "startupbuild" };
  remindUpdateLater(startupInfo, Date.now(), controllerStorage);
  const prompts = [];
  const updates = [];
  let invokeCount = 0;
  const controller = createAppUpdateController({
    invoke: async () => {
      invokeCount += 1;
      return invokeCount > 1 ? { ...startupInfo, latestBuild: "newbuild" } : startupInfo;
    },
    showUpdate: (value, context) => updates.push({ value, context }),
    showPrompt: (value) => prompts.push(value),
    toast() {},
    translate: (value) => value,
    storage: controllerStorage,
  });

  await controller.check(false);
  assert.equal(prompts.length, 0, "startup checks must never open the update dialog");
  assert.equal(updates.length, 1, "startup checks must publish the title-bar update state");
  assert.equal(updates[0].context.reason, "deferred");
  await controller.check(false);
  assert.equal(prompts.length, 0, "new builds must still wait for the title-bar update button");
  assert.equal(updates.length, 2);
  assert.equal(updates[1].value.latestBuild, "newbuild");
  remindUpdateLater({ ...startupInfo, latestBuild: "newbuild" }, Date.now(), controllerStorage);
  await controller.check(true);
  assert.equal(prompts.length, 1, "manual checks must still show a deferred build");
  assert.equal(invokeCount, 3);
});

const manifestArgs = {
  version: "0.3.1",
  build: "abc123",
  installerUrl: "https://github.com/Kyin-code/KDock/releases/download/test-latest/KDock_0.3.1_x64-setup.exe",
  installerSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  portableUrl: "https://github.com/Kyin-code/KDock/releases/download/test-latest/KDock-0.3.1-test-abc123-win-x64.zip",
  releaseUrl: "https://github.com/Kyin-code/KDock/releases/tag/test-latest",
  notes: "fix build",
  publishedAt: "2026-11-02T00:00:00.000Z",
};
const releaseManifest = makeManifest(manifestArgs);
assert.equal(releaseManifest.version, "0.3.1");
assert.equal(releaseManifest.build, "abc123");
assert.equal(releaseManifest.sha256, "a".repeat(64));
assert.throws(() => makeManifest({
  ...manifestArgs,
  installerUrl: "https://example.com/setup.exe",
}), /outside the KDock release/);
assert.throws(() => makeManifest({
  ...manifestArgs,
  installerSha256: "bad",
}), /invalid installer SHA-256/);

const [main, html] = await Promise.all([
  readFile(resolve(root, "src/main.js"), "utf8"),
  readFile(resolve(root, "index.html"), "utf8"),
]);
const [pkg, tauriConf, tauriEntry, ciWorkflow, appUpdateRust, appUpdateController, appUpdateUi] = await Promise.all([
  readFile(resolve(root, "package.json"), "utf8").then(JSON.parse),
  readFile(resolve(root, "src-tauri/tauri.conf.json"), "utf8").then(JSON.parse),
  readFile(resolve(root, "scripts/tauri-entry.mjs"), "utf8"),
  readFile(resolve(root, ".github/workflows/ci.yml"), "utf8"),
  readFile(resolve(root, "src-tauri/src/app_update.rs"), "utf8"),
  readFile(resolve(root, "src/app-update-controller.js"), "utf8"),
  readFile(resolve(root, "src/app-update-ui.js"), "utf8"),
]);
assert.match(main, /setTimeout\(checkAppUpdateOnStartup, 8000\)/);
assert.match(main, /checkAppUpdateOnStartup\(true\)/);
assert.match(main, /import\("\.\/app-update-controller\.js"\)/);
assert.match(main, /import\("\.\/app-update-ui\.js"\)/);
assert.match(appUpdateController, /showUpdate\?\.\(info/);
assert.match(appUpdateController, /updateSuppressionReason\(info/);
assert.match(appUpdateController, /const attempts = manual \? 1 : 3/);
assert.match(appUpdateController, /kdock_update_last_error/);
assert.match(appUpdateController, /setInterval\(/);
assert.match(appUpdateController, /addEventListener\("online"/);
assert.match(main, /set-check-update/);
assert.match(appUpdateRust, /AutoConfigURL/);
assert.match(appUpdateRust, /WinHttpGetProxyForUrl/);
assert.match(appUpdateUi, /invoke\("app_update_download"/);
assert.match(appUpdateUi, /invoke\("app_update_launch"/);
assert.doesNotMatch(main, /openExternal\(info\.installerUrl\)/);
assert.match(appUpdateUi, /安装包下载完成，请点击“启动安装程序”/);
assert.match(appUpdateUi, /pendingAppUpdateSilent/);
assert.match(appUpdateUi, /silent,\s*\}/);
assert.match(appUpdateUi, /readyText.*可从右上角更新按钮继续/);
assert.match(html, /id="app-update-skip"/);
assert.match(html, /id="app-update-later"/);
assert.match(html, /id="app-update-manual"/);
assert.match(html, /id="app-update-download"/);
assert.match(html, /id="app-update-progress"/);
assert.match(html, /id="tb-update"/);
assert.match(html, /id="set-check-update"/);
assert.match(html, /id="set-update-status"/);
assert.match(appUpdateUi, /APP_UPDATE_READY_KEY/);
assert.match(main, /showUpdate: updateUi\.showForCheck/);
assert.match(appUpdateUi, /function hide\(\) \{[\s\S]{0,180}box\.hidden = true/);
assert.doesNotMatch(appUpdateUi, /function hide\(\) \{[\s\S]{0,220}pendingAppUpdate = null/);
assert.match(appUpdateUi, /hide\(\);\s*toast\(en\("更新正在后台下载"\)\)/);
assert.match(appUpdateUi, /storage\.setItem\(APP_UPDATE_READY_KEY/);
assert.equal(pkg.scripts.tauri, "node scripts/tauri-entry.mjs");
assert.equal(pkg.scripts["build:tauri"], "node scripts/verify-tauri-build-entry.mjs && npm run build");
assert.equal(tauriConf.build.beforeBuildCommand, "npm run build:tauri");
assert.equal(tauriConf.bundle.windows.nsis.installMode, "currentUser");
assert.equal(needsReleaseVersion(["build"], {}), false, "local builds must not bump the official version");
assert.equal(
  needsReleaseVersion(["build"], { KDOCK_RELEASE_BUILD: "1" }),
  true,
  "official CI builds must prepare a Semifold version",
);
assert.equal(
  needsReleaseVersion(["build"], { KDOCK_RELEASE_BUILD: "1", KDOCK_VERSION_PREPARED: "1" }),
  false,
  "tag builds must use their already validated version",
);
assert.equal(needsReleaseVersion(["--version"], { KDOCK_RELEASE_BUILD: "1" }), false);
assert.doesNotThrow(() => verifyBuildEntry({ KDOCK_TAURI_BUILD_ENTRY: "1" }));
assert.throws(
  () => verifyBuildEntry({}),
  /must start with `npm run tauri build`/,
  "direct Tauri builds must remain blocked",
);
assert.throws(
  () => verifyBuildEntry({ KDOCK_TAURI_BUILD_ENTRY: "1", KDOCK_RELEASE_BUILD: "1" }),
  /must prepare the Semifold version/,
);
assert.doesNotThrow(() => verifyBuildEntry({
  KDOCK_TAURI_BUILD_ENTRY: "1",
  KDOCK_RELEASE_BUILD: "1",
  KDOCK_VERSION_PREPARED: "1",
}));
assert.match(tauriEntry, /process\.env\.KDOCK_TAURI_BUILD_ENTRY = "1"/);
assert.ok(
  tauriEntry.indexOf("semfold-version.ps1") < tauriEntry.indexOf("@tauri-apps/cli/tauri.js"),
  "Semifold must finish before Tauri reads tauri.conf.json",
);
assert.ok(
  ciWorkflow.includes("KDOCK_RELEASE_BUILD: ${{ github.event_name != 'pull_request' && '1' || '0' }}"),
  "CI must reserve version bumps for non-PR release builds",
);
const buildJobStart = ciWorkflow.indexOf("\n  build:");
assert.ok(buildJobStart >= 0, "CI has no release build job");
const buildJob = ciWorkflow.slice(buildJobStart);
assert.match(
  buildJob,
  /runs-on: \[ self-hosted, windows, kdock \]/,
  "release builds must use the dedicated self-hosted runner",
);
assert.match(buildJob, /CARGO_TARGET_DIR: D:\/CI\/cargo-target\/kdock/);
assert.match(buildJob, /VerifiedAndReputablePolicyState/);
const cleanIndex = buildJob.indexOf("Remove-Item -LiteralPath $nsis -Recurse -Force");
const buildIndex = buildJob.indexOf("npm run tauri build");
assert.ok(cleanIndex >= 0 && cleanIndex < buildIndex, "CI must clear stale NSIS output before building");
assert.match(
  ciWorkflow,
  /Get-ChildItem -LiteralPath \$nsis -Filter \$name -File/,
  "CI must stage only the installer matching the current Semifold version",
);
assert.match(ciWorkflow, /Get-FileHash -LiteralPath \$setup\.FullName -Algorithm SHA256/);
assert.match(ciWorkflow, /--installer-sha256 \$installerSha256/);
// Atomic rolling release publish order: installer & zip MUST upload before kdock-update.json,
// and obsolete old-version assets MUST be deleted only after uploads succeed.
const setupUploadPos = ciWorkflow.indexOf("Get-ChildItem release -Filter *setup.exe");
const manifestUploadPos = ciWorkflow.indexOf('"release/kdock-update.json"');
const obsoleteDeletePos = ciWorkflow.indexOf("removed obsolete asset");
assert.ok(
  setupUploadPos > 0 && manifestUploadPos > setupUploadPos,
  "CI must upload the NSIS installer before kdock-update.json to avoid a 404 race window",
);
assert.ok(
  obsoleteDeletePos > manifestUploadPos,
  "CI must remove obsolete rolling assets only after uploading the new release artifacts",
);
assert.match(
  appUpdateRust,
  /\.set\("Cache-Control", "no-cache"\)/,
  "Manifest fetch must bypass proxy caching",
);
assert.match(
  appUpdateUi,
  /refreshManifestForRetry/,
  "Update UI must refresh the rolling manifest when a download hits 404 or retries",
);

// The manual and primary install actions share a lock, including during a pending native reply.
{
  const oldDocument = globalThis.document;
  const nodes = new Map(), handlers = {};
  const get = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      style: { setProperty() {} }, dataset: {}, classList: { toggle() {} },
      querySelector: () => null, setAttribute() {}, removeAttribute() {}, focus() {},
    });
    return nodes.get(id);
  };
  let nested = true, launches = 0, finish, fail;
  globalThis.document = {
    getElementById: get, querySelectorAll: () => [],
    querySelector: (selector) => nested && selector === "dialog[open]" ? {} : null,
    addEventListener: (event, handler) => { handlers[event] = handler; },
  };
  try {
    const store = memoryStorage();
    store.setItem("kdock_update_ready", JSON.stringify({
      identity: updateIdentity(info), url: info.installerUrl, sha256: info.sha256.toLowerCase(),
      path: "mock-installer", silentUpdate: true, verified: true,
    }));
    const ui = createAppUpdateUi({
      storage: store, translate: String, listen() {}, toast() {},
      invoke(cmd, args) {
        assert.equal(cmd, "app_update_launch");
        assert.equal(args.path, "mock-installer");
        launches++;
        return new Promise((resolve, reject) => { finish = resolve; fail = reject; });
      },
    });
    ui.bind();
    ui.open(info);
    handlers.keydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
    assert.equal(get("app-update-dlg").hidden, false);
    nested = false;
    const first = get("app-update-download").onclick();
    await get("app-update-manual").onclick();
    assert.equal(launches, 1);
    assert.ok(get("app-update-download").disabled && get("app-update-manual").disabled);
    const newer = { ...info, latestVersion: "0.3.2", latestBuild: "def456" };
    const trySwitch = () => {
      ui.open(newer);
      ui.showForCheck(newer, { manual: true });
      assert.equal(get("app-update-latest").textContent, "v0.3.1");
      assert.equal(get("app-update-dlg").dataset.state, "ready");
    };
    trySwitch();
    finish();
    await first;
    assert.equal(get("app-update-dlg").hidden, true);
    assert.equal(get("app-update-manual").disabled, false);
    assert.equal(get("app-update-latest").textContent, "v0.3.1");

    ui.open(info);
    const second = get("app-update-manual").onclick();
    trySwitch();
    fail(new Error("native launch failed"));
    await second;
    assert.equal(launches, 2);
    assert.equal(get("app-update-latest").textContent, "v0.3.1");
    assert.equal(get("app-update-dlg").dataset.state, "error");
    assert.equal(get("app-update-dlg").hidden, false);
    assert.equal(get("app-update-download").disabled, false);
    ui.open(newer);
    assert.equal(get("app-update-latest").textContent, "v0.3.2");
    assert.equal(get("app-update-dlg").dataset.state, "idle");

    // Resolve native state reads out of order, including a shared rolling URL.
    const A = { ...info, installerUrl: "mock-rolling" };
    const B = { ...newer, installerUrl: "mock-rolling" };
    const calls = [], requests = [];
    const cache = memoryStorage();
    const delayed = createAppUpdateUi({
      storage: cache, translate: String, listen() {}, toast() {},
      invoke(command, args) {
        if (command === "app_update_state") return new Promise(resolve => requests.push(resolve));
        calls.push({ command, args });
        return Promise.resolve({ path: "unexpected" });
      },
    });
    delayed.bind();
    const saved = () => JSON.parse(cache.getItem("kdock_update_ready") || "null");
    const reply = async (payload) => {
      requests.shift()({ url: A.installerUrl, sha256: A.sha256, ...payload,
        ...(payload.downloaded && {
          downloaded: { verified: true, sha256: A.sha256, ...payload.downloaded },
        }),
      });
      await Promise.resolve();
      await Promise.resolve();
    };
    delayed.showForCheck(A);
    delayed.open(B);
    await reply({ downloaded: { path: "installer-A" } });
    assert.equal(saved(), null, "A cannot persist its installer under B's identity");
    assert.equal(get("app-update-dlg").dataset.state, "idle");
    assert.equal(get("app-update-latest").textContent, "v0.3.2");

    delayed.showForCheck(A);
    delayed.showForCheck(B);
    delayed.open(B);
    await reply({ active: true, phase: "download", pct: 65 });
    assert.deepEqual(calls, [], "stale active state cannot start a download");
    assert.equal(get("app-update-dlg").dataset.state, "idle");
    await reply({ downloaded: { path: "installer-B", verified: true } });
    assert.equal(saved().identity, updateIdentity(B));
    assert.equal(saved().path, "installer-B");
    assert.equal(get("app-update-dlg").dataset.state, "ready");

    delayed.showForCheck(B);
    delayed.open({ ...B, installerUrl: "mock-replaced" });
    await reply({ active: true });
    assert.equal(get("app-update-dlg").dataset.state, "idle", "a changed URL invalidates ready state");
    assert.deepEqual(calls, []);
    delayed.showForCheck(A);
    delayed.open(B);
    delayed.open(A);
    await reply({ active: true });
    assert.deepEqual(calls, [], "returning to A must not revive a stale request");

    delayed.showForCheck(A);
    delayed.showForCheck(A);
    await reply({ downloaded: { path: "stale-A" } });
    assert.equal(saved().path, "installer-B", "the older of two identical checks was ignored");
    await reply({ downloaded: { path: "current-A" } });
    assert.equal(saved().path, "current-A");
    delayed.showForCheck(A);
    await get("app-update-manual").onclick();
    await reply({ active: true });
    assert.deepEqual(calls, [{ command: "app_update_launch", args: { path: "current-A", silent: false } }]);
    delayed.showForCheck(B);
    delayed.showForCheck({ available: false });
    delayed.open(B);
    await reply({ downloaded: { path: "obsolete-B" } });
    assert.equal(saved().path, "current-A", "reset invalidated the pending B state");
    assert.equal(requests.length, 0);

    // Only the current manifest can authorize a transfer or a ready record.
    const good = {
      identity: updateIdentity(A), url: A.installerUrl, path: "verified-installer",
      sha256: A.sha256.toLowerCase(), verified: true, silentUpdate: true,
    };
    const replaced = { ...A, sha256: "6".repeat(64) };
    const primary = get("app-update-download");
    const manual = get("app-update-manual");
    const dialogState = () => get("app-update-dlg").dataset.state;
    const settleUi = () => new Promise(resolve => setImmediate(resolve));
    function updateScenario({ saved, download, state, refresh } = {}) {
      const storage = memoryStorage();
      const history = [];
      if (saved) storage.setItem("kdock_update_ready", JSON.stringify(saved));
      const view = createAppUpdateUi({
        storage, translate: String, listen() {}, toast() {},
        async invoke(command, args) {
          history.push({ command, args });
          if (command === "app_update_state") return state;
          if (command === "app_update_check") {
            if (refresh instanceof Error) throw refresh;
            return refresh;
          }
          if (command === "app_update_download") return download?.(args);
        },
      });
      view.bind();
      return { view, history, record: () => JSON.parse(storage.getItem("kdock_update_ready")) };
    }
    for (const sha256 of [null, undefined, "", "g".repeat(64), "a".repeat(63), "b".repeat(65),
      A.sha256 + "\n", " " + A.sha256, [A.sha256]]) {
      const { view, history, record } = updateScenario({ saved: good });
      const invalid = { ...A, sha256 };
      view.showForCheck(invalid);
      view.open(invalid);
      assert.equal(dialogState(), "error");
      assert.match(get("app-update-detail").textContent, /SHA-256/);
      assert.ok(primary.disabled && manual.hidden && manual.disabled);
      await primary.onclick();
      await manual.onclick();
      assert.deepEqual(history, [], "invalid manifest cannot reach any download or install IPC");
      assert.equal(record(), null);
    }
    for (const bad of [{ sha256: undefined }, { sha256: replaced.sha256 }, { verified: false },
      { verified: "true" }, { path: " " }]) {
      const invalid = { ...good, ...bad };
      const { view, history, record } = updateScenario({ saved: invalid, download: () => invalid,
        state: { url: A.installerUrl, sha256: A.sha256, downloaded: invalid } });
      view.showForCheck(A);
      view.open(A);
      await settleUi();
      assert.equal(dialogState(), "idle", "cache and native restore need a matching verification");
      await manual.onclick();
      await primary.onclick();
      assert.equal(dialogState(), "error");
      assert.equal(record(), null);
      await manual.onclick();
      assert.deepEqual(history.map(c => c.command), ["app_update_state", "app_update_download"]);
    }
    {
      const { view, record, history } = updateScenario({ download: () => good });
      view.open(A);
      await primary.onclick();
      assert.equal(dialogState(), "ready");
      assert.equal(record().sha256, good.sha256);
      assert.deepEqual(history, [{ command: "app_update_download",
        args: { url: A.installerUrl, sha256: good.sha256 } }], "download never installs automatically");
      view.showForCheck(replaced);
      assert.equal(dialogState(), "idle");
      assert.equal(record(), null);
      await manual.onclick();
      assert.equal(history.some(c => c.command === "app_update_launch"), false);
    }
    {
      const { view, history } = updateScenario({ state: {
        url: A.installerUrl, sha256: replaced.sha256, active: true, downloadId: 100,
      } });
      view.showForCheck(A);
      view.open(A);
      await settleUi();
      assert.deepEqual(history.map(c => c.command), ["app_update_state"]);
      assert.equal(dialogState(), "idle", "different digest cannot rejoin background transfer");
    }
    {
      let complete;
      const { view, record, history } = updateScenario({
        download: () => new Promise(resolve => { complete = resolve; }),
      });
      view.open(A);
      const pending = primary.onclick();
      view.showForCheck(replaced);
      complete(good);
      await pending;
      await manual.onclick();
      assert.equal(record(), null);
      assert.equal(dialogState(), "idle", "a late response cannot restore an obsolete installer");
      assert.deepEqual(history.map(c => c.command), ["app_update_download"]);
    }
    for (const refresh of [null, new Error("manifest unavailable")]) {
      const { view, history } = updateScenario({ refresh,
        download() { throw new Error("interrupted"); } });
      view.open(A);
      await primary.onclick();
      await primary.onclick();
      assert.deepEqual(history.map(c => c.command), ["app_update_download", "app_update_check"]);
      assert.equal(dialogState(), "error", "do not fall back to a previous manifest when refresh fails");
      assert.match(get("app-update-detail").textContent, /manifest unavailable|SHA-256/);
    }
    for (const stale of [true, false]) {
      const { view, history, record } = updateScenario({ refresh: { ...A, sha256: "" },
        download() { throw new Error(stale ? "HTTP 404" : "interrupted"); } });
      view.open(A);
      await primary.onclick();
      if (!stale) await primary.onclick();
      assert.ok(primary.disabled && manual.disabled);
      await primary.onclick();
      await manual.onclick();
      assert.deepEqual(history.map(c => c.command), ["app_update_download", "app_update_check"]);
      assert.equal(record(), null);
    }
    {
      const { view, history, record } = updateScenario({ refresh: replaced,
        download({ sha256 }) {
          if (sha256 === good.sha256) throw new Error("HTTP 410");
          return { ...good, sha256 };
        } });
      view.open(A);
      await primary.onclick();
      assert.deepEqual(history.map(c => c.command), ["app_update_download", "app_update_check", "app_update_download"]);
      assert.equal(record().sha256, replaced.sha256);
      assert.equal(dialogState(), "ready");
      await primary.onclick();
      assert.deepEqual(history.at(-1), { command: "app_update_launch",
        args: { path: good.path, silent: true } });
    }

    // Drive the actual registered progress handler before native state resolves.
    for (const outcome of ["complete", "failure", "already-ready"]) {
      const stateReads = [], transfers = [], installations = [];
      let notifyProgress;
      const resume = createAppUpdateUi({
        storage: memoryStorage(), translate: String, toast() {},
        listen(event, fn) {
          assert.equal(event, "app-update://progress");
          notifyProgress = fn;
        },
        invoke(cmd, args) {
          if (cmd === "app_update_state") return new Promise(resolve => stateReads.push(resolve));
          if (cmd === "app_update_download") return new Promise((resolve, reject) => transfers.push({ resolve, reject }));
          if (cmd === "app_update_check") return Promise.resolve(A);
          if (cmd === "app_update_launch") installations.push(args.path);
        },
      });
      const report = (downloadId, phase = "download") => notifyProgress({
        payload: { downloadId, url: A.installerUrl, phase, received: 3, total: 5, pct: 60 },
      });
      const settle = () => new Promise(resolve => setImmediate(resolve));
      const action = get("app-update-download");
      const state = () => get("app-update-dlg").dataset.state;
      resume.bind();
      if (outcome === "already-ready") {
        resume.open(A); // A progress event can initiate one check when no check is pending.
      } else {
        resume.showForCheck(A);
        resume.open(A);
      }
      report(11);
      report(11, "verify");
      assert.equal(stateReads.length, 1);
      assert.equal(transfers.length, 0);
      const ready = { path: "installer-11", verified: true, sha256: A.sha256.toLowerCase() };
      stateReads[0]({
        url: A.installerUrl, sha256: A.sha256, downloadId: 11,
        ...(outcome === "already-ready" ? { downloaded: ready } : { active: true, phase: "download" }),
      });
      await settle();
      if (outcome !== "already-ready") {
        assert.equal(transfers.length, 1, "join active background transfer exactly once");
        assert.equal(state(), "downloading");
        report(10, "verify");
        report(12, "verify");
        assert.equal(state(), "downloading", "another download cannot change this transfer");
        report(11, "verify");
        assert.equal(state(), "verify");
        if (outcome === "failure") transfers[0].reject(new Error("mock interrupted"));
        else transfers[0].resolve(ready);
        await settle();
      } else {
        assert.equal(transfers.length, 0);
      }
      report(10);
      report(11);
      assert.equal(stateReads.length, 1);
      assert.equal(action.disabled, false);
      if (outcome === "failure") {
        assert.equal(state(), "error");
        assert.equal(action.textContent, "重试下载");
        const retry = action.onclick();
        await settle();
        assert.equal(transfers.length, 2);
        report(10, "verify");
        assert.equal(state(), "downloading");
        transfers[1].resolve(ready);
        await retry;
      }
      assert.equal(state(), "ready");
      await action.onclick();
      assert.deepEqual(installations, [ready.path]);
    }
  } finally {
    globalThis.document = oldDocument;
  }
}

console.log(JSON.stringify({
  ok: true,
  identity: updateIdentity(info),
  remindMs: UPDATE_REMIND_MS,
  releaseManifest,
}, null, 2));
