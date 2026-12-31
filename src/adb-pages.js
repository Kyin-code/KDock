export const ADB_PAGES = ["connect", "mirror", "tools", "logs"];

export function showAdbPage(name, root = document, storage = localStorage) {
  const page = ADB_PAGES.includes(name) ? name : "connect";
  root.querySelectorAll(".adbtab").forEach((button) => {
    const active = button.dataset.adbp === page;
    button.classList.toggle("active", active);
    button.setAttribute?.("aria-selected", String(active));
  });
  root.querySelectorAll(".adbpage").forEach((pane) => {
    pane.hidden = pane.dataset.adbpage !== page;
  });
  try {
    storage.setItem("kdock_adb_page", page);
  } catch (_) {}
  return page;
}

// 单次并发探测共享结果。未找到工具或探测出错时释放缓存，重进页面即可重试。
export function createAdbReady(init, onReady) {
  let pending = null, ready = false, revision = 0;
  function ensure(refresh = false) {
    if (pending) return pending;
    const current = revision;
    pending = Promise.resolve().then(() => {
      if (current !== revision) return false;
      const isCurrent = () => current === revision;
      return ready ? onReady?.(isCurrent, refresh) : init(isCurrent);
    }).then((result) => {
      if (revision !== current) return false;
      ready = result !== false;
      return ready;
    }).catch((error) => {
      if (revision === current) ready = false;
      throw error;
    }).finally(() => {
      if (revision === current) pending = null;
    });
    return pending;
  }
  ensure.invalidate = () => { revision++; pending = null; ready = false; };
  return ensure;
}

export function assertAdbResult(result) {
  const detail = (typeof result === "string" ? result
    : [result?.stderr, result?.text, result?.stdout, result?.error].filter(Boolean).join("\n")).trim();
  const failed = !result || result.ok === false || result.success === false || result.error
    || (result.code != null && Number(result.code) !== 0)
    || /^\s*(?:adb(?:\.exe)?:\s*)?(?:failure\b|failed\b|error:|permission denied|device (?:offline|unauthorized)|no devices\/emulators found|more than one device\/emulator)/im.test(detail);
  if (failed) throw new Error(detail || "ADB · " + (result?.code ?? "No result"));
  return result;
}

const connectionButtons = ["mdns", "pair", "connect", "disconnect"];
const deviceButtons = [
  "mir", "scrcpy", "key-back", "key-home", "key-apps", "key-power", "text-send",
  "push", "pull", "shot-save", "apk-go", "pkg-list", "pkg-rm", "run",
];

// adb 可用时即允许配对。设备操作只认当前目标，不能回退到列表中另一台已授权设备。
export function adbAccess(available, devices, serial, english = false, reason = "missing") {
  const device = serial && devices.find((item) => item.serial === serial);
  const ready = !!available && device?.state === "device";
  const tr = (zh, en) => english ? en : zh;
  let hint = "";
  if (!available) {
    switch (reason) {
      case "timeout": hint = tr("ADB 检测超时", "ADB check timed out"); break;
      case "launch_failed": hint = tr("无法启动 ADB", "Cannot start ADB"); break;
      case "version_failed": hint = tr("ADB 版本检测失败", "ADB version check failed"); break;
      case "invalid_version": hint = tr("ADB 版本信息无效", "Invalid ADB version"); break;
      case "devices_failed": hint = tr("读取设备失败", "Device scan failed"); break;
      case "missing": hint = tr("未安装 Android Platform Tools", "Android Platform Tools missing"); break;
      default: hint = tr("ADB 不可用", "ADB unavailable");
    }
  }
  else if (!device) hint = tr("请连接并选择一台调试设备。", "Connect and select a device.");
  else if (device.state === "unauthorized") hint = tr("请在设备上允许 USB 调试，再刷新设备。", "Allow USB debugging on the device, then refresh.");
  else if (!ready) hint = tr("设备离线，请重新连接并刷新设备。", "Device offline. Reconnect and refresh.");
  return { available: !!available, ready, hint };
}

// 手势归属开始时的设备和投屏会话。切机、掉授权或重启投屏都使未完成的手势失效。
function bindMirrorInput({ get, access, serial, getSession, remoteXY, invoke, report, tr }) {
  const view = get("view");
  const control = get("ctl");
  let pending = null, session = null, down = null;

  function reset() {
    pending = session = down = null;
    control.disabled = true;
  }
  function valid() {
    return session && session.serial === serial() && access().ready && getSession() === session.id;
  }
  function refresh() {
    if (pending && (pending.serial !== serial() || !access().ready)) pending = null;
    if (session && !valid()) reset();
    control.disabled = !valid();
  }
  function begin() {
    reset();
    if (!access().ready) return null;
    pending = { serial: serial() };
    return pending;
  }
  function activate(ticket, id) {
    if (!ticket || pending !== ticket || !id || ticket.serial !== serial() || !access().ready) return false;
    pending = null;
    session = { serial: ticket.serial, id };
    refresh();
    return !!session;
  }
  const enabled = () => !control.disabled && control.checked && valid();
  const cancel = () => { down = null; };
  control.addEventListener("change", cancel);
  view.addEventListener("mouseleave", cancel);
  view.addEventListener("pointercancel", cancel);
  view.addEventListener("mousedown", (event) => {
    cancel();
    if (event.button !== 0 || !enabled()) return;
    const point = remoteXY(event);
    if (!point) return;
    down = { ...point, session, time: Date.now() };
    event.preventDefault();
  });
  view.addEventListener("mouseup", async (event) => {
    const start = down;
    cancel();
    if (!start || event.button !== 0 || start.session !== session || !enabled()) return;
    const end = remoteXY(event);
    if (!end) return;
    const swipe = Math.hypot(end.x - start.x, end.y - start.y) > 12;
    const input = swipe
      ? { kind: "swipe", a: start.x, b: start.y, c: end.x, d: end.y, duration: Math.max(120, Date.now() - start.time) }
      : { kind: "tap", a: end.x, b: end.y };
    try {
      await invoke("adb_input", { serial: start.session.serial, ...input });
      report(input.kind + " " + input.a + "," + input.b + (swipe ? " → " + end.x + "," + end.y : ""));
    } catch (error) {
      report(tr("输入失败：", "Input failed: ") + String(error));
    }
  });
  return { begin, activate, reset, refresh };
}

/** bindAdb 初始化一次，adb_status / adb_devices 完成后调用 update。 */
export function bindAdbControls({
  root = document, openEnvironment, save, invoke, dialog, log, toast,
  getSession = () => 0, remoteXY = () => null, onUninstalled = null,
}) {
  const get = (name) => root.getElementById("adb-" + name);
  const english = () => root.documentElement.dataset.lang === "en";
  const tr = (zh, en) => english() ? en : zh;
  const serial = () => get("dev").value;
  const pkg = () => get("pkg").value.trim();
  let available = false, devices = [], revision = 0, lastSerial = serial();
  let reason = "missing";
  const access = () => adbAccess(available, devices, serial(), english(), reason);
  const hint = get("hint");
  const setup = root.createElement("button");
  setup.type = "button";
  setup.className = "btn small";
  setup.onclick = () => openEnvironment("adb");
  hint.after(setup);
  hint.setAttribute?.("role", "status");
  const refresh = get("refresh");
  const originalRefresh = refresh.textContent;
  const originalTip = refresh.title;

  const mirror = bindMirrorInput({ get, access, serial, getSession, remoteXY, invoke, report: log, tr });
  const busy = new Set();
  function clearPkgBinding() {
    const pkgEl = get("pkg");
    if (pkgEl && pkgEl.value) pkgEl.value = "";
  }
  function render() {
    const state = access();
    mirror.refresh();
    for (const id of connectionButtons) get(id).disabled = !state.available;
    for (const id of deviceButtons) {
      get(id).disabled = !state.ready || busy.has(id) || (id === "pkg-rm" && !pkg());
    }
    // “刷新”兼作安装后的重试入口。保留停止投屏、结束进程与本地文件选择。
    setup.hidden = state.available;
    get("side-summary").hidden = !state.available;
    get("dev").hidden = !state.available;
    setup.textContent = tr("环境配置", "Environment");
    refresh.textContent = state.available ? (english() ? "Refresh devices" : originalRefresh) : tr("重试检测", "Retry ADB");
    refresh.title = state.available ? (english() ? "Scan connected devices" : originalTip) : tr("重新检测 ADB 和设备", "Check ADB and devices again");
    hint.textContent = state.hint || tr("已授权设备", "Authorized device") + " · " + serial();
    hint.title = hint.textContent;
    if (hint.style) {
      hint.style.whiteSpace = "nowrap";
      hint.style.minWidth = "0";
      hint.style.overflow = "hidden";
      hint.style.textOverflow = "ellipsis";
    }
  }

  function report(text, error = false) {
    log(text);
    toast(text, error);
  }

  async function withDevice(id, action) {
    if (!access().ready || busy.has(id)) return;
    const target = serial(), selected = revision;
    busy.add(id);
    render();
    try {
      await action(target, () => selected === revision && serial() === target && access().ready);
    } catch (error) {
      const prefix = id === "shot-save" ? tr("截图失败：", "Screenshot failed: ")
        : id === "run" ? tr("执行失败：", "Command failed: ") : tr("卸载失败：", "Uninstall failed: ");
      report(prefix + String(error), true);
    } finally {
      busy.delete(id);
      render();
    }
  }

  const changed = () => report(tr("目标已变化，操作已取消。", "Target changed. Operation cancelled."), true);
  get("run").onclick = () => withDevice("run", async (target, valid) => {
    const cmd = get("cmd").value.trim();
    if (!cmd) return;
    if (/(?:^|[\s;&|/'"(`])reboot(?:$|[\s;&|'"()`])/i.test(cmd)) {
      const answer = await dialog({
        title: tr("确认重启设备", "Restart device?"), danger: true, okText: tr("重启", "Restart"),
        text: tr(`设备 ${target} 会断开连接。确定执行 ${cmd}？`, `Device ${target} will disconnect. Run ${cmd}?`),
      });
      if (!answer.ok) return;
      if (!valid() || cmd !== get("cmd").value.trim()) return changed();
    }
    log("$ " + cmd);
    const result = assertAdbResult(await invoke("adb_shell", { serial: target, cmd }));
    if (result.stdout) log(result.stdout.trimEnd());
    if (result.stderr) log("[stderr] " + result.stderr.trim());
    log(tr("退出码 ", "Exit code ") + result.code);
  });

  get("shot-save").onclick = () => withDevice("shot-save", async (target, valid) => {
    const saveTo = await save({
      title: tr("把设备截图存到本机", "Save device screenshot"), defaultPath: "android-shot.png",
      filters: [{ name: "PNG", extensions: ["png"] }],
    });
    if (!saveTo) return;
    if (!valid()) return changed();
    const result = assertAdbResult(await invoke("adb_screenshot", { serial: target, saveTo }));
    if (!(result.bytes > 0)) throw new Error(tr("截图为空", "Empty screenshot"));
    const bytes = result.bytes == null ? "" : " · " + result.bytes + " B";
    report(tr("截图已保存：", "Screenshot saved: ") + (result.path || saveTo) + bytes);
  });

  get("pkg-rm").onclick = () => withDevice("pkg-rm", async (target, valid) => {
    const name = pkg();
    if (!name) return toast(tr("先填包名", "Enter a package name."), true);
    const first = await dialog({
      title: tr("卸载应用", "Uninstall app"), danger: true, okText: tr("继续", "Continue"),
      text: tr(`从设备 ${target} 卸载 ${name}？`, `Uninstall ${name} from ${target}?`),
    });
    if (!first.ok) return;
    if (!valid() || name !== pkg()) return changed();
    const last = await dialog({
      title: tr("确认永久卸载", "Confirm uninstall"), danger: true, okText: tr("卸载", "Uninstall"),
      text: tr(`设备 ${target} 上的 ${name} 及其应用数据将被删除，无法撤销。确定卸载？`,
        `Remove ${name} and its data from ${target}? This cannot be undone.`),
    });
    if (!last.ok) return;
    if (!valid() || name !== pkg()) return changed();
    const result = assertAdbResult(await invoke("adb_uninstall", { serial: target, pkg: name }));
    if (!/^Success\b/im.test(result.text || "")) throw new Error(result.text || tr("设备未确认卸载", "Uninstall not confirmed"));
    clearPkgBinding();
    report(name + " · " + result.text);
    onUninstalled?.(target, name);
  });

  get("pkg")?.addEventListener?.("input", render);
  get("dev").addEventListener("change", () => {
    const next = serial();
    if (next !== lastSerial || !access().ready) clearPkgBinding();
    lastSerial = next;
    revision++;
    mirror.reset();
    render();
  });
  render();
  return {
    render, mirror,
    update(ok, list = [], failure = "missing") {
      reason = ok ? "ready" : failure;
      available = ok;
      devices = ok ? list : [];
      const next = serial();
      if (next !== lastSerial || !access().ready) {
        clearPkgBinding();
        revision++;
      }
      lastSerial = next;
      render();
    },
  };
}
