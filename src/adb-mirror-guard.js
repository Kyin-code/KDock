/**
 * Monotonic generation guard for Android ADB screen mirroring.
 * - Allocates a start generation BEFORE the first `await stopBackend()`.
 * - Drains any previous in-flight `startBackend` / `stopBackend` serially before
 *   starting a new device so a late-resolving old `startBackend(A)` can never
 *   invoke global `adb_mirror_stop` and kill a newly running device B.
 * - Leaving the ADB tab, clicking stop, changing `#adb-dev`, backend stop events,
 *   or refreshing the device list when the active/pending device disappears,
 *   implicitly switches to another device, or loses `"device"` authorization
 *   immediately invalidates the old generation, stops the mirror, and clears frames.
 */
export function createAdbMirrorCoordinator({
  getSelectedSerial,
  isOnAdbTab = () => true,
  isDeviceReady = () => true,
  beginControl = () => ({ serial: String(getSelectedSerial() || "") }),
  activateControl = () => true,
  resetControl = () => {},
  renderControls = () => {},
  mountImage = () => {},
  clearView = () => {},
  startBackend,
  stopBackend,
  onStartState = () => {},
  onStarted = () => {},
  onStopped = () => {},
  onError = () => {},
  onMissingSerial = () => {},
}) {
  let gen = 0;
  let starting = false;
  let startingGen = 0;
  let mirroring = false;
  let activeGen = 0;
  let activeSerial = "";
  let pendingSerial = "";
  let session = 0;
  let inFlightStart = null;
  let inFlightStop = null;
  let latestBackendStartGen = 0;

  const isCurrent = (myGen) => myGen === gen;

  function clearActiveState({ clear = true } = {}) {
    mirroring = false;
    activeGen = 0;
    activeSerial = "";
    session = 0;
    resetControl();
    if (clear) clearView();
  }

  function runStopBackend() {
    const prev = inFlightStop;
    let raw;
    try {
      raw = Promise.resolve(stopBackend());
    } catch (err) {
      raw = Promise.reject(err);
    }
    const settled = raw.catch(() => {});
    const combined = prev ? Promise.allSettled([prev, settled]).then(() => {}) : settled;
    inFlightStop = combined;
    combined.finally(() => {
      if (inFlightStop === combined) inFlightStop = null;
    });
    return combined;
  }

  async function drainPreviousBackend(myGen) {
    while (inFlightStart || inFlightStop) {
      const pending = [inFlightStart, inFlightStop].filter(Boolean);
      await Promise.allSettled(pending);
      if (!isCurrent(myGen)) return false;
    }
    return isCurrent(myGen);
  }

  async function stop(quiet = false, { clear = true } = {}) {
    gen += 1;
    const had = mirroring || starting;
    starting = false;
    startingGen = 0;
    pendingSerial = "";
    clearActiveState({ clear });
    onStartState(false);
    renderControls();
    await runStopBackend();
    if (had && !quiet) onStopped();
  }

  async function start(options = {}) {
    if (starting) return false;
    const serial = String(getSelectedSerial() || "");
    if (!serial) {
      onMissingSerial();
      return false;
    }
    const myGen = ++gen;
    starting = true;
    startingGen = myGen;
    pendingSerial = serial;
    clearActiveState({ clear: false });
    onStartState(true);
    try {
      if ((inFlightStart || inFlightStop) && !(await drainPreviousBackend(myGen))) return false;
      await runStopBackend();
      if (
        !isCurrent(myGen)
        || !isOnAdbTab()
        || String(getSelectedSerial() || "") !== serial
        || !isDeviceReady(serial)
      ) {
        if (isCurrent(myGen)) clearView();
        return false;
      }
      const ticket = beginControl();
      if (!ticket || !isCurrent(myGen) || ticket.serial !== serial) {
        if (isCurrent(myGen)) clearView();
        return false;
      }
      mountImage();
      mirroring = true;
      activeGen = myGen;
      activeSerial = ticket.serial;

      // Hold a drain gate across `startBackend` and any stale cleanup stop so a
      // newer `start(B)` waits serially and A can never stop B after B starts.
      let releaseStartGate;
      const startGate = new Promise((resolve) => { releaseStartGate = resolve; });
      inFlightStart = startGate;
      try {
        latestBackendStartGen = myGen;
        const sid = Number(await startBackend(ticket.serial, options)) || 0;
        const valid = isCurrent(myGen)
          && isOnAdbTab()
          && String(getSelectedSerial() || "") === ticket.serial
          && isDeviceReady(ticket.serial)
          && sid > 0;
        if (!valid) {
          if (activeGen === myGen || isCurrent(myGen)) clearActiveState({ clear: true });
          if (latestBackendStartGen === myGen) await runStopBackend();
          return false;
        }
        session = sid;
        if (!activateControl(ticket, sid)) {
          if (activeGen === myGen || isCurrent(myGen)) clearActiveState({ clear: true });
          if (latestBackendStartGen === myGen) await runStopBackend();
          return false;
        }
        onStarted(ticket.serial, sid);
        return true;
      } finally {
        if (inFlightStart === startGate) inFlightStart = null;
        releaseStartGate();
      }
    } catch (e) {
      if (isCurrent(myGen) || activeGen === myGen) {
        clearActiveState({ clear: true });
        onError(e);
      }
      return false;
    } finally {
      if (startingGen === myGen) {
        starting = false;
        startingGen = 0;
        pendingSerial = "";
        onStartState(false);
      }
      renderControls();
    }
  }

  function onDevicesUpdated(available, devices = []) {
    const tracked = activeSerial || pendingSerial;
    if (!tracked) return false;
    const selected = String(getSelectedSerial() || "");
    const stillAuthorized = Boolean(
      available
      && selected === tracked
      && Array.isArray(devices)
      && devices.some((d) => d && d.serial === tracked && d.state === "device"),
    );
    if (!stillAuthorized) {
      void stop(true, { clear: true });
      return true;
    }
    return false;
  }

  function onLeaveTab() {
    if (mirroring || starting) {
      void stop(true, { clear: true });
      return true;
    }
    return false;
  }

  function onDeviceSelectChange() {
    if (mirroring || starting) {
      void stop(true, { clear: true });
    } else {
      gen += 1;
      clearView();
      renderControls();
    }
  }

  function onBackendStopped(evSession) {
    if (session > 0 && Number(evSession) === session) {
      clearActiveState({ clear: true });
      renderControls();
      return true;
    }
    return false;
  }

  return {
    start,
    stop,
    onDevicesUpdated,
    onLeaveTab,
    onDeviceSelectChange,
    onBackendStopped,
    state: () => ({ gen, starting, mirroring, session, activeSerial, pendingSerial }),
    isMirroring: () => mirroring,
    getSession: () => (mirroring ? session : 0),
  };
}
