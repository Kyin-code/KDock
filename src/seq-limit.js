export const DEFAULT_SEQ_STEPS = 400;
const KEY = "kdock_seq_steps";

export function parseStepLimit(value) {
  const n = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(n) && n > 0 ? n : null;
}

// Keep the limit local so importing a workflow cannot silently disable it.
export function bindSeqLimit() {
  const toggle = document.getElementById("sq-limit-enabled");
  const field = document.getElementById("sq-max-steps");
  const off = document.getElementById("sq-unlimited");
  const error = document.getElementById("sq-limit-error");
  const counter = document.getElementById("sq-progress");
  const hint = document.getElementById("sq-limit-hint");
  const explain = () => {
    if (!hint) return;
    const english = document.documentElement.dataset.lang === "en";
    hint.textContent = toggle.checked
      ? english
        ? "Each node counts across all branches. Default: 400. For long loops, enter a higher limit such as 4000."
        : "每执行一个节点计一步，所有分支合计。默认 400 步，长循环可先提高到 4000 步。"
      : english
        ? "Unlimited. A loop can keep sending until you press Stop. Timing depends on the device and system."
        : "不限步数。循环可能持续发送，请用停止按钮结束。实际间隔取决于设备和系统。";
  };
  let saved;
  try { saved = JSON.parse(localStorage.getItem(KEY)); } catch {}
  let lastValid = parseStepLimit(saved?.steps) ?? DEFAULT_SEQ_STEPS;
  toggle.checked = saved?.enabled !== false;
  field.value = String(lastValid);

  function validate() {
    const invalid = toggle.checked && !parseStepLimit(field.value);
    field.setAttribute("aria-invalid", String(invalid));
    error.hidden = !invalid;
    return !invalid;
  }
  function lock(running) {
    toggle.disabled = running;
    field.disabled = running || !toggle.checked;
    field.hidden = !toggle.checked;
    off.hidden = toggle.checked;
    explain();
  }
  function update() {
    if (toggle.disabled) return;
    if (!toggle.checked) field.value = String(lastValid);
    lock(false);
    if (validate()) lastValid = Number(field.value);
    try { localStorage.setItem(KEY, JSON.stringify({ enabled: toggle.checked, steps: lastValid })); } catch {}
    counter.hidden = true;
  }
  toggle.onchange = update;
  field.oninput = update;
  globalThis.window?.kdockOnLang?.(explain);
  lock(false);

  let frame, count, limit;
  function paint() {
    frame = null;
    counter.textContent = count + " / " + (limit ?? "∞");
  }
  return {
    validate,
    focus: () => field.focus(),
    start() {
      if (!validate()) throw new RangeError(error.textContent);
      lock(true);
      limit = toggle.checked ? parseStepLimit(field.value) : null;
      count = 0;
      counter.hidden = false;
      paint();
      return limit;
    },
    progress(steps) {
      count = steps;
      if (frame == null) frame = requestAnimationFrame(paint);
    },
    finish() {
      if (frame != null) cancelAnimationFrame(frame);
      paint();
      lock(false);
    },
  };
}
