/**
 * Safe, zero-innerHTML lightweight Markdown parser & DOM renderer for Agent Talk.
 *
 * Design guarantees:
 * - Never parses raw HTML tags: `<script>`, `<img onerror=...>`, `<b>` render literally as text.
 * - Preserves exact server-computed `mentionSpans` (`[start, end, id]`) inside prose,
 *   headings, blockquotes, list items, and bold spans without leaking into code blocks.
 * - Linear-time scanning (no catastrophic regex backtracking).
 * - Only `http:` / `https:` URLs are rendered as clickable links (`rel="noopener noreferrer"`).
 */

function normalizeSpans(spans, textLen) {
  if (!Array.isArray(spans) || !spans.length) return [];
  const clean = [];
  for (const entry of spans) {
    if (!Array.isArray(entry) || entry.length < 3) continue;
    const start = Math.max(0, Math.min(textLen, Number(entry[0]) || 0));
    const end = Math.max(start, Math.min(textLen, Number(entry[1]) || 0));
    if (end <= start) continue;
    clean.push([start, end, entry[2]]);
  }
  clean.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const dedup = [];
  let cursor = 0;
  for (const span of clean) {
    if (span[0] < cursor) continue;
    dedup.push(span);
    cursor = span[1];
  }
  return dedup;
}

function findUnescapedClose(src, start, marker) {
  const len = marker.length;
  for (let i = start; i <= src.length - len; i++) {
    if (src[i] === "\\") {
      i++;
      continue;
    }
    if (src.startsWith(marker, i)) return i;
  }
  return -1;
}

function parseSafeLinkAt(src, i) {
  if (src[i] !== "[") return null;
  const closeBracket = src.indexOf("]", i + 1);
  if (closeBracket <= i + 1 || src[closeBracket + 1] !== "(") return null;
  const closeParen = src.indexOf(")", closeBracket + 2);
  if (closeParen <= closeBracket + 2) return null;
  const label = src.slice(i + 1, closeBracket);
  const href = src.slice(closeBracket + 2, closeParen).trim();
  if (!/^https?:\/\/[^\s<>"]+$/i.test(href)) return null;
  return { label, href, end: closeParen + 1 };
}

/**
 * Parse inline markdown on `slice` whose start index in the full message is `baseOffset`.
 */
function parseInlineRange(fullText, baseOffset, length, spans, allowNesting = true) {
  const endOffset = baseOffset + length;
  const tokens = [];
  const relevantSpans = spans.filter(([s, e]) => s >= baseOffset && e <= endOffset);
  let spanIdx = 0;
  let i = baseOffset;
  let buf = "";

  const flush = () => {
    if (buf) {
      tokens.push({ type: "text", value: buf });
      buf = "";
    }
  };

  while (i < endOffset) {
    while (spanIdx < relevantSpans.length && relevantSpans[spanIdx][1] <= i) spanIdx++;
    const nextSpan = relevantSpans[spanIdx];
    if (nextSpan && nextSpan[0] === i) {
      flush();
      tokens.push({
        type: "mention",
        id: nextSpan[2],
        raw: fullText.slice(nextSpan[0], nextSpan[1]),
      });
      i = nextSpan[1];
      spanIdx++;
      continue;
    }

    const ch = fullText[i];

    // Inline code: `code` (takes priority; mentions inside inline code remain literal code)
    if (ch === "`") {
      const close = fullText.indexOf("`", i + 1);
      if (close > i + 1 && close < endOffset) {
        flush();
        tokens.push({ type: "code", value: fullText.slice(i + 1, close) });
        i = close + 1;
        continue;
      }
    }

    // Bold: **text** (must have non-empty, non-space-bounded content)
    if (allowNesting && ch === "*" && fullText[i + 1] === "*" && fullText[i + 2] && !/\s/.test(fullText[i + 2])) {
      const localSlice = fullText.slice(0, endOffset);
      const close = findUnescapedClose(localSlice, i + 2, "**");
      if (close > i + 2 && !/\s/.test(fullText[close - 1])) {
        flush();
        const children = parseInlineRange(fullText, i + 2, close - (i + 2), relevantSpans, false);
        tokens.push({ type: "strong", children });
        i = close + 2;
        continue;
      }
    }

    // Strikethrough: ~~text~~
    if (allowNesting && ch === "~" && fullText[i + 1] === "~" && fullText[i + 2] && !/\s/.test(fullText[i + 2])) {
      const localSlice = fullText.slice(0, endOffset);
      const close = findUnescapedClose(localSlice, i + 2, "~~");
      if (close > i + 2 && !/\s/.test(fullText[close - 1])) {
        flush();
        const children = parseInlineRange(fullText, i + 2, close - (i + 2), relevantSpans, false);
        tokens.push({ type: "del", children });
        i = close + 2;
        continue;
      }
    }

    // Safe http/https markdown link: [label](https://...)
    if (ch === "[") {
      const localSlice = fullText.slice(0, endOffset);
      const link = parseSafeLinkAt(localSlice, i);
      if (link && (!nextSpan || link.end <= nextSpan[0])) {
        flush();
        tokens.push({ type: "link", label: link.label, href: link.href });
        i = link.end;
        continue;
      }
    }

    buf += ch;
    i++;
  }
  flush();
  return tokens;
}

function splitLinesWithOffsets(text) {
  const lines = [];
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text[i] === "\n") {
      const hasCr = i > start && text[i - 1] === "\r";
      const end = hasCr ? i - 1 : i;
      lines.push({
        raw: text.slice(start, end),
        start,
        end,
      });
      start = i + 1;
    }
  }
  return lines;
}

const FENCE_OPEN_RE = /^\s*(`{3,})\s*([A-Za-z0-9_+#.-]*)\s*$/;
const HEADING_RE = /^(#{1,4})\s+(.+)$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;
const UL_RE = /^(\s*)(?:[-*•])\s+(.+)$/;
const OL_RE = /^(\s*)(\d+)[.)]\s+(.+)$/;

const MENTION_BOUNDARY_RE = /[\s,.;:!?()[\]{}"'，。；：！？、）】》]/;

function buildMemberMentionSpans(text, members, existingSpans) {
  if (!Array.isArray(members) || !members.length || !text) return existingSpans;
  const sorted = members
    .filter((m) => m && m.name)
    .map((m) => ({ id: m.id, name: String(m.name), lower: String(m.name).toLowerCase() }))
    .sort((a, b) => b.name.length - a.name.length);
  if (!sorted.length) return existingSpans;

  const covered = (start, end) => existingSpans.some(([s, e]) => start < e && end > s);
  const extra = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== "@" && ch !== "＠") continue;
    if (i > 0 && !MENTION_BOUNDARY_RE.test(text[i - 1])) continue;
    const restLower = text.slice(i + 1).toLowerCase();
    for (const m of sorted) {
      if (!restLower.startsWith(m.lower)) continue;
      const end = i + 1 + m.name.length;
      const nextChar = text[end];
      if (!nextChar || MENTION_BOUNDARY_RE.test(nextChar) || nextChar === "@" || nextChar === "＠") {
        if (!covered(i, end)) {
          extra.push([i, end, m.id]);
        }
        i = end - 1;
        break;
      }
    }
  }
  if (!extra.length) return existingSpans;
  return normalizeSpans([...existingSpans, ...extra], text.length);
}

/**
 * Pure block + inline Markdown AST builder for Agent Talk messages.
 * Optionally augments server `mentionSpans` via longest-prefix matching against
 * real room `members` (e.g. names containing `/` like `@UI/UX龙娘`), while
 * never half-coloring unknown or absent names.
 */
export function parseTalkMarkdown(rawText, mentionSpans = [], { members = null } = {}) {
  const text = String(rawText ?? "");
  if (!text) return [];
  const baseSpans = normalizeSpans(mentionSpans, text.length);
  const spans = Array.isArray(members) && members.length
    ? buildMemberMentionSpans(text, members, baseSpans)
    : baseSpans;
  const lines = splitLinesWithOffsets(text);
  const blocks = [];
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx];
    const trimmed = line.raw.trim();

    if (!trimmed) {
      idx++;
      continue;
    }

    // Fenced code block (``` or ````)
    const fenceOpen = line.raw.match(FENCE_OPEN_RE);
    if (fenceOpen) {
      const ticks = fenceOpen[1];
      const lang = (fenceOpen[2] || "").trim();
      const closeRe = new RegExp(`^\\s*\`{${ticks.length},}\\s*$`);
      const codeLines = [];
      idx++;
      while (idx < lines.length && !closeRe.test(lines[idx].raw)) {
        codeLines.push(lines[idx].raw);
        idx++;
      }
      if (idx < lines.length) idx++; // skip closing fence
      blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    // Heading (# .. ####)
    const headingMatch = line.raw.match(HEADING_RE);
    if (headingMatch) {
      const prefixLen = line.raw.length - headingMatch[2].length;
      blocks.push({
        type: "heading",
        level: headingMatch[1].length,
        tokens: parseInlineRange(text, line.start + prefixLen, headingMatch[2].length, spans),
      });
      idx++;
      continue;
    }

    // Blockquote (> ...)
    if (QUOTE_RE.test(line.raw)) {
      const quoteLines = [];
      while (idx < lines.length && QUOTE_RE.test(lines[idx].raw)) {
        const m = lines[idx].raw.match(QUOTE_RE);
        const contentOffset = lines[idx].start + (lines[idx].raw.length - m[1].length);
        quoteLines.push(parseInlineRange(text, contentOffset, m[1].length, spans));
        idx++;
      }
      blocks.push({ type: "quote", lines: quoteLines });
      continue;
    }

    // Unordered list (- / * / •)
    if (UL_RE.test(line.raw)) {
      const items = [];
      while (idx < lines.length) {
        const m = lines[idx].raw.match(UL_RE);
        if (!m) break;
        const contentOffset = lines[idx].start + (lines[idx].raw.length - m[2].length);
        items.push({
          indent: Math.min(2, Math.floor(m[1].length / 2)),
          tokens: parseInlineRange(text, contentOffset, m[2].length, spans),
        });
        idx++;
      }
      blocks.push({ type: "list", ordered: false, start: 1, items });
      continue;
    }

    // Ordered list (1. / 1))
    if (OL_RE.test(line.raw)) {
      const firstMatch = line.raw.match(OL_RE);
      const start = Math.max(1, Number(firstMatch[2]) || 1);
      const items = [];
      while (idx < lines.length) {
        const m = lines[idx].raw.match(OL_RE);
        if (!m) break;
        const contentOffset = lines[idx].start + (lines[idx].raw.length - m[3].length);
        items.push({
          indent: Math.min(2, Math.floor(m[1].length / 2)),
          tokens: parseInlineRange(text, contentOffset, m[3].length, spans),
        });
        idx++;
      }
      blocks.push({ type: "list", ordered: true, start, items });
      continue;
    }

    // Paragraph (consecutive non-blank, non-block lines; preserves single newlines via <br>)
    const paraLines = [];
    while (idx < lines.length) {
      const cur = lines[idx];
      if (!cur.raw.trim()) break;
      if (
        paraLines.length > 0 &&
        (FENCE_OPEN_RE.test(cur.raw) ||
          HEADING_RE.test(cur.raw) ||
          QUOTE_RE.test(cur.raw) ||
          UL_RE.test(cur.raw) ||
          OL_RE.test(cur.raw))
      ) {
        break;
      }
      paraLines.push(parseInlineRange(text, cur.start, cur.end - cur.start, spans));
      idx++;
    }
    blocks.push({ type: "paragraph", lines: paraLines });
  }

  return blocks;
}

function appendInlineNodes(parent, tokens, { members = [], doc = document } = {}) {
  for (const tok of tokens) {
    if (tok.type === "text") {
      parent.append(doc.createTextNode(tok.value));
    } else if (tok.type === "mention") {
      const m = members.find((person) => person.id === tok.id);
      const label = tok.id && m ? "@" + m.name : tok.raw;
      const mark = doc.createElement("mark");
      mark.className = tok.id === 1 || !tok.id ? "talk-mention talk-to-me" : "talk-mention";
      mark.textContent = label;
      if (label !== tok.raw) mark.title = tok.raw;
      parent.append(mark);
    } else if (tok.type === "code") {
      const code = doc.createElement("code");
      code.className = "talk-md-inline";
      code.textContent = tok.value;
      parent.append(code);
    } else if (tok.type === "strong") {
      const strong = doc.createElement("strong");
      appendInlineNodes(strong, tok.children, { members, doc });
      parent.append(strong);
    } else if (tok.type === "del") {
      const del = doc.createElement("del");
      appendInlineNodes(del, tok.children, { members, doc });
      parent.append(del);
    } else if (tok.type === "link") {
      const a = doc.createElement("a");
      a.className = "talk-md-link";
      a.href = tok.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = tok.label;
      parent.append(a);
    }
  }
}

/**
 * Render an Agent Talk message into a safe DOM container (`.talk-md`).
 */
export function renderTalkMarkdown(msg, { members = [], doc = document } = {}) {
  const wrap = doc.createElement("div");
  wrap.className = "talk-md";
  const text = String(msg?.text ?? "");
  const blocks = parseTalkMarkdown(text, msg?.mentionSpans || [], { members });

  if (!blocks.length) {
    const p = doc.createElement("p");
    p.className = "talk-md-p";
    p.textContent = text;
    wrap.append(p);
    return wrap;
  }

  for (const block of blocks) {
    if (block.type === "paragraph") {
      const p = doc.createElement("p");
      p.className = "talk-md-p";
      block.lines.forEach((lineTokens, li) => {
        if (li > 0) p.append(doc.createElement("br"));
        appendInlineNodes(p, lineTokens, { members, doc });
      });
      wrap.append(p);
    } else if (block.type === "heading") {
      const h = doc.createElement("div");
      h.className = "talk-md-h";
      h.dataset.level = String(block.level);
      appendInlineNodes(h, block.tokens, { members, doc });
      wrap.append(h);
    } else if (block.type === "quote") {
      const bq = doc.createElement("blockquote");
      bq.className = "talk-md-quote";
      block.lines.forEach((lineTokens, li) => {
        if (li > 0) bq.append(doc.createElement("br"));
        appendInlineNodes(bq, lineTokens, { members, doc });
      });
      wrap.append(bq);
    } else if (block.type === "list") {
      const list = doc.createElement(block.ordered ? "ol" : "ul");
      list.className = "talk-md-list";
      if (block.ordered && block.start > 1) list.start = block.start;
      for (const item of block.items) {
        const li = doc.createElement("li");
        if (item.indent > 0) li.dataset.indent = String(item.indent);
        appendInlineNodes(li, item.tokens, { members, doc });
        list.append(li);
      }
      wrap.append(list);
    } else if (block.type === "code") {
      const pre = doc.createElement("pre");
      pre.className = "talk-md-pre";
      if (block.lang) pre.dataset.lang = block.lang;
      const code = doc.createElement("code");
      code.className = "talk-md-code";
      code.textContent = block.code;
      pre.append(code);
      wrap.append(pre);
    }
  }

  return wrap;
}
