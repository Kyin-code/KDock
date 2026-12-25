/**
 * Code-parser style live composer highlighting shared by Agent (#ag-input)
 * and Agent Talk (#talk-message).
 *
 * Highlights inline code spans, URLs, /slash commands, @mentions (including
 * CJK names and slash names like @UI/UX龙娘), file paths (Windows & POSIX),
 * and key engineering tokens without mutating textarea.value or interfering
 * with IME composition.
 *
 * When `knownMentions` is supplied (e.g. live Talk room member names), `@`
 * mentions use longest-prefix matching against the known roster with strict
 * token boundaries: known full names (including `/` and spaces) highlight in
 * full, while unknown names or unmatched prefixes NEVER get half-colored.
 */

const MENTION_BOUNDARY_RE = /[\s,.;:!?()[\]{}"'，。；：！？、）】》]/;

const TOKEN_RE = new RegExp(
  [
    // 1. Inline code spans
    "(?<code>`[^`\\n]+`)",
    // 2. HTTP(S) URLs
    "(?<url>https?:\\/\\/[^\\s<>()\"'`\\u3000-\\u303F\\uFF00-\\uFFEF]+)",
    // 3. Windows or POSIX file paths (must contain a separator + extension or known folder prefix)
    "(?<path>(?:[A-Za-z]:\\\\|\\.\\.?[\\/\\\\]|(?:src|tests|docs|scripts|release|src-tauri)\\/)[\\w.\\-\\/\\\\:@+]+)",
    // 4. /slash commands at line start or after whitespace
    "(?<slash>(?:^|(?<=\\s))\\/[a-zA-Z][\\w-]{0,31}(?=\\s|$|[.,;:!?]))",
    // 5. Generic @mentions when no explicit known roster is provided (supports CJK & `/`)
    "(?<mention>(?:^|(?<=\\s))@[\\p{L}\\p{N}_\\-./]{1,40})",
    // 6. Engineering / issue / protocol keywords
    "(?<keyword>(?:^|(?<=[\\s(\\[{\"'`]))(?:REQ-\\d+|#\\d{1,5}|(?:TODO|FIXME|BUG|NOTE|BLOCKED|DONE|WORKING|GET|POST|PUT|DELETE|PATCH|JSON|YAML|HEX|UART|SPI|I2C|CAN|SSH|ADB|USB|TCP|UDP|HTTP|HTTPS|MQTT|SCPI|ELF|BIN|OTA|LQFP-\\d+|QFN-\\d+|BGA-\\d+|SOIC-\\d+|DIP-\\d+))(?=$|[\\s)\\]}\"'`.,;:!?]))",
  ].join("|"),
  "gu",
);

const TOKEN_NO_GENERIC_MENTION_RE = new RegExp(
  [
    "(?<code>`[^`\\n]+`)",
    "(?<url>https?:\\/\\/[^\\s<>()\"'`\\u3000-\\u303F\\uFF00-\\uFFEF]+)",
    "(?<path>(?:[A-Za-z]:\\\\|\\.\\.?[\\/\\\\]|(?:src|tests|docs|scripts|release|src-tauri)\\/)[\\w.\\-\\/\\\\:@+]+)",
    "(?<slash>(?:^|(?<=\\s))\\/[a-zA-Z][\\w-]{0,31}(?=\\s|$|[.,;:!?]))",
    "(?<keyword>(?:^|(?<=[\\s(\\[{\"'`]))(?:REQ-\\d+|#\\d{1,5}|(?:TODO|FIXME|BUG|NOTE|BLOCKED|DONE|WORKING|GET|POST|PUT|DELETE|PATCH|JSON|YAML|HEX|UART|SPI|I2C|CAN|SSH|ADB|USB|TCP|UDP|HTTP|HTTPS|MQTT|SCPI|ELF|BIN|OTA|LQFP-\\d+|QFN-\\d+|BGA-\\d+|SOIC-\\d+|DIP-\\d+))(?=$|[\\s)\\]}\"'`.,;:!?]))",
  ].join("|"),
  "gu",
);

function normalizeKnownNames(knownMentions) {
  if (!Array.isArray(knownMentions)) return null;
  const uniq = new Map();
  for (const raw of knownMentions) {
    const name = String(raw || "").trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (!uniq.has(key) || name.length > uniq.get(key).length) uniq.set(key, name);
  }
  return [...uniq.values()].sort((a, b) => b.length - a.length);
}

/**
 * Longest-prefix known-member `@` matcher with strict boundary checks so
 * `@UI/UX龙娘` matches in full while unknown `@UI/未知` is never half-colored.
 */
export function matchKnownMentionAt(src, atIndex, sortedNames) {
  if (!sortedNames || !sortedNames.length) return null;
  if (src[atIndex] !== "@" && src[atIndex] !== "＠") return null;
  if (atIndex > 0 && !MENTION_BOUNDARY_RE.test(src[atIndex - 1])) return null;
  const restLower = src.slice(atIndex + 1).toLowerCase();
  for (const name of sortedNames) {
    const targetLower = name.toLowerCase();
    if (!restLower.startsWith(targetLower)) continue;
    const end = atIndex + 1 + name.length;
    const nextChar = src[end];
    if (!nextChar || MENTION_BOUNDARY_RE.test(nextChar) || nextChar === "@" || nextChar === "＠") {
      return { start: atIndex, end, name, text: src.slice(atIndex, end) };
    }
  }
  return null;
}

function tokenizePlainWithKnownMentions(src, sortedNames) {
  const out = [];
  let lastIndex = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch !== "@" && ch !== "＠") continue;
    const matched = matchKnownMentionAt(src, i, sortedNames);
    if (matched) {
      if (i > lastIndex) out.push({ type: "plain", text: src.slice(lastIndex, i) });
      out.push({ type: "mention", text: matched.text });
      lastIndex = matched.end;
      i = matched.end - 1;
    } else if (i === 0 || MENTION_BOUNDARY_RE.test(src[i - 1])) {
      // Skip the entire unknown @token up to whitespace so its trailing segment
      // (e.g. `/UX` inside `@UI/UX`) is never misinterpreted as a `/slash` command or path.
      let end = i + 1;
      while (end < src.length && !MENTION_BOUNDARY_RE.test(src[end])) end++;
      i = end - 1;
    }
  }
  if (lastIndex < src.length) out.push({ type: "plain", text: src.slice(lastIndex) });
  return out;
}

/**
 * Pure tokenizer returning ordered non-overlapping segments that concatenate
 * back to the exact original `text`.
 */
export function tokenizeComposerInput(text, options = null) {
  const src = String(text ?? "");
  if (!src) return [];
  const sortedNames = normalizeKnownNames(options?.knownMentions);
  const re = sortedNames ? TOKEN_NO_GENERIC_MENTION_RE : TOKEN_RE;

  if (sortedNames) {
    // First find protected code/url/path/slash/keyword ranges, while letting known
    // `@mentions` (which may contain `/` or spaces) take priority before slash/path.
    const out = [];
    let cursor = 0;
    while (cursor < src.length) {
      const ch = src[cursor];
      if ((ch === "@" || ch === "＠") && (cursor === 0 || MENTION_BOUNDARY_RE.test(src[cursor - 1]))) {
        const matched = matchKnownMentionAt(src, cursor, sortedNames);
        if (matched) {
          out.push({ type: "mention", text: matched.text });
          cursor = matched.end;
          continue;
        }
        // Unknown @name: keep entire contiguous token plain (no half-coloring, no stray /slash)
        let end = cursor + 1;
        while (end < src.length && !MENTION_BOUNDARY_RE.test(src[end])) end++;
        out.push({ type: "plain", text: src.slice(cursor, end) });
        cursor = end;
        continue;
      }

      re.lastIndex = cursor;
      const match = re.exec(src);
      // Also locate next `@` candidate before `match`
      let nextAt = -1;
      for (let i = cursor; i < (match ? match.index : src.length); i++) {
        if ((src[i] === "@" || src[i] === "＠") && (i === 0 || MENTION_BOUNDARY_RE.test(src[i - 1]))) {
          nextAt = i;
          break;
        }
      }
      if (nextAt >= 0) {
        if (nextAt > cursor) out.push({ type: "plain", text: src.slice(cursor, nextAt) });
        cursor = nextAt;
        continue;
      }
      if (!match) {
        out.push({ type: "plain", text: src.slice(cursor) });
        break;
      }
      if (match.index > cursor) {
        out.push({ type: "plain", text: src.slice(cursor, match.index) });
      }
      const g = match.groups || {};
      const type = g.code ? "code"
        : g.url ? "url"
        : g.path ? "path"
        : g.slash ? "slash"
        : g.keyword ? "keyword"
        : "plain";
      out.push({ type, text: match[0] });
      cursor = match.index + match[0].length;
    }
    // Coalesce adjacent plain tokens for clean output
    const merged = [];
    for (const tok of out) {
      if (tok.type === "plain" && merged.length && merged[merged.length - 1].type === "plain") {
        merged[merged.length - 1].text += tok.text;
      } else {
        merged.push(tok);
      }
    }
    return merged;
  }

  const out = [];
  let lastIndex = 0;
  re.lastIndex = 0;
  let match;
  while ((match = re.exec(src)) !== null) {
    const start = match.index;
    const value = match[0];
    if (!value) {
      re.lastIndex += 1;
      continue;
    }
    if (start > lastIndex) {
      out.push({ type: "plain", text: src.slice(lastIndex, start) });
    }
    const g = match.groups || {};
    const type = g.code ? "code"
      : g.url ? "url"
      : g.path ? "path"
      : g.slash ? "slash"
      : g.mention ? "mention"
      : g.keyword ? "keyword"
      : "plain";
    out.push({ type, text: value });
    lastIndex = start + value.length;
  }
  if (lastIndex < src.length) {
    out.push({ type: "plain", text: src.slice(lastIndex) });
  }
  return out;
}

function renderTokensToFragment(text, options = null) {
  const frag = document.createDocumentFragment();
  const tokens = tokenizeComposerInput(text, options);
  for (const tok of tokens) {
    if (tok.type === "plain") {
      frag.appendChild(document.createTextNode(tok.text));
    } else {
      const span = document.createElement("span");
      span.className = `kd-hl-tok kd-hl-${tok.type}`;
      span.textContent = tok.text;
      frag.appendChild(span);
    }
  }
  // Trailing newline needs a zero-width spacer so scrollHeight matches textarea exactly.
  if (text.endsWith("\n")) frag.appendChild(document.createTextNode("\u200B"));
  return frag;
}

/**
 * Mounts a transparent-text backdrop highlight layer synced to `textarea`.
 * Safe to call repeatedly; returns an existing handle if already mounted.
 */
export function mountComposerHighlight(textarea, { hostClass = "kd-hl-host", getKnownMentions = null } = {}) {
  if (!textarea || typeof document === "undefined") return { sync() {}, destroy() {} };
  if (textarea.__kdHighlightApi) {
    textarea.__kdHighlightApi.sync();
    return textarea.__kdHighlightApi;
  }
  const host = textarea.parentElement;
  if (!host) return { sync() {}, destroy() {} };

  host.classList.add(hostClass);
  const backdrop = document.createElement("div");
  backdrop.className = "kd-hl-backdrop";
  backdrop.setAttribute("aria-hidden", "true");
  const content = document.createElement("div");
  content.className = "kd-hl-content";
  backdrop.appendChild(content);
  host.insertBefore(backdrop, textarea);
  textarea.classList.add("kd-hl-input");

  let lastKey = null;
  let rafId = 0;

  const syncGeometry = () => {
    const cs = getComputedStyle(textarea);
    backdrop.style.top = `${textarea.offsetTop}px`;
    backdrop.style.left = `${textarea.offsetLeft}px`;
    backdrop.style.width = `${textarea.clientWidth}px`;
    backdrop.style.height = `${textarea.clientHeight}px`;
    content.style.fontFamily = cs.fontFamily;
    content.style.fontSize = cs.fontSize;
    content.style.fontWeight = cs.fontWeight;
    content.style.lineHeight = cs.lineHeight;
    content.style.letterSpacing = cs.letterSpacing;
    content.style.paddingTop = cs.paddingTop;
    content.style.paddingRight = cs.paddingRight;
    content.style.paddingBottom = cs.paddingBottom;
    content.style.paddingLeft = cs.paddingLeft;
    content.style.tabSize = cs.tabSize || "4";
    backdrop.scrollTop = textarea.scrollTop;
    backdrop.scrollLeft = textarea.scrollLeft;
  };

  const sync = () => {
    const val = textarea.value || "";
    const knownMentions = typeof getKnownMentions === "function" ? getKnownMentions() : null;
    const key = val + "\u0000" + (Array.isArray(knownMentions) ? knownMentions.join("\u0001") : "");
    if (key !== lastKey) {
      lastKey = key;
      content.replaceChildren(renderTokensToFragment(val, knownMentions ? { knownMentions } : null));
      backdrop.dataset.hasTokens = content.querySelector(".kd-hl-tok") ? "1" : "0";
    }
    syncGeometry();
  };

  const scheduleSync = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      sync();
    });
  };

  const onScroll = () => {
    backdrop.scrollTop = textarea.scrollTop;
    backdrop.scrollLeft = textarea.scrollLeft;
  };

  textarea.addEventListener("input", sync);
  textarea.addEventListener("scroll", onScroll, { passive: true });
  textarea.addEventListener("change", sync);
  textarea.addEventListener("focus", scheduleSync);

  let ro = null;
  if (typeof ResizeObserver === "function") {
    ro = new ResizeObserver(scheduleSync);
    ro.observe(textarea);
  }

  // Observe value setter mutations cleanly via prototype interception on this instance only
  const protoDesc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  if (protoDesc && protoDesc.get && protoDesc.set) {
    Object.defineProperty(textarea, "value", {
      configurable: true,
      get() { return protoDesc.get.call(this); },
      set(next) {
        protoDesc.set.call(this, next);
        sync();
      },
    });
  }

  sync();

  const api = {
    backdrop,
    sync,
    destroy() {
      if (rafId) cancelAnimationFrame(rafId);
      ro?.disconnect();
      textarea.removeEventListener("input", sync);
      textarea.removeEventListener("scroll", onScroll);
      textarea.removeEventListener("change", sync);
      textarea.removeEventListener("focus", scheduleSync);
      delete textarea.value;
      textarea.classList.remove("kd-hl-input");
      backdrop.remove();
      delete textarea.__kdHighlightApi;
    },
  };
  textarea.__kdHighlightApi = api;
  return api;
}
