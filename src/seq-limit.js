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
  }
  function update() {
    if (!toggle.checked) field.value = String(lastValid);
    lock(false);
    if (validate()) lastValid = Number(field.value);
    localStorage.setItem(KEY, JSON.stringify({enabled:toggle.checked, steps:lastValid}));
    counter.hidden = true;
  }
  toggle.onchange = update;
  field.oninput = update;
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
