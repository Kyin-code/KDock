// Local, text-only syntax display. Tokens never enter an HTML parser.
export const MAX_CODE_TOKENS = 4096;
const c = "auto break case char const continue default do double else enum extern float for goto if inline int long register return short signed sizeof static struct switch typedef union unsigned void volatile while bool true false";
export const keywords = {
  c: c + " restrict _Atomic NULL define include",
  cpp: c + " alignas class constexpr consteval decltype delete explicit final friend namespace new noexcept nullptr operator override private protected public template this throw try catch typename using virtual",
  python: "and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case",
  rust: "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while",
  js: "as async await break case catch class const continue debugger default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while with yield",
  json: "true false null",
  shell: "case do done elif else esac export fi for function if in local return set then until while echo exit source read cd",
  text: "",
};
const words = new Map(Object.entries(keywords).map(([k,v]) => [k,new Set(v.split(" "))]));
const aliases = new Map(Object.entries({
  h:"c", hpp:"cpp", cc:"cpp", cxx:"cpp", hh:"cpp", "c++":"cpp", py:"python", pyw:"python",
  rs:"rust", javascript:"js", ts:"js", mjs:"js", jsx:"js", bash:"shell", sh:"shell", zsh:"shell",
}));

export function detectLanguage(name = "", text = "") {
  const ext = String(name).split(/[./\\]/).pop().toLowerCase();
  if (words.has(ext)) return ext;
  if (aliases.has(ext)) return aliases.get(ext);
  const sample = text.slice(0, 12000);
  if (/^\s*(?:(?:pub\s+)?(?:async\s+)?fn\s|impl\b|use\s+\w+::|trait\s|let\s+mut\s)/m.test(sample)) return "rust";
  if (/^[ \t]*(?:(?:async[ \t]+)?def[ \t]+|from[ \t]+\w+[ \t]+import|import[ \t]+\w+[ \t]*$|#![^\r\n]*python)/m.test(sample)
      || /^[ \t]*class[ \t]+[A-Za-z_]\w*(?:[ \t]*\([^)\r\n]{0,240}\))?[ \t]*:/m.test(sample)) return "python";
  if (/\b(?:namespace|template|class)\s+\w+|std::|#include\s*<iostream>/.test(sample)) return "cpp";
  if (/^\s*(?:#\s*(?:include|define)|(?:static\s+)?(?:int|void|char|float|struct|typedef|u?int\d+_t)\b)/m.test(sample)) return "c";
  if (/^\s*(?:#!.*sh\b|export\s+\w+=|echo\s)/m.test(sample)) return "shell";
  if (/^\s*(?:\{|\[)\s*(?:"|\{|\d|\]|})/.test(sample)) return "json";
  if (/\b(?:function|const|let|var|export)\s+\w+|=>/.test(sample)) return "js";
  return "text";
}

export function tokenizeLine(line, language, state = {}) {
  const tokens = [];
  const add = (kind, text) => {
    if (!text) return;
    if (tokens.at(-1)?.kind === kind) tokens.at(-1).text += text;
    else tokens.push({kind, text});
  };
  if (language === "text" || !words.has(language)) return [{ kind:"", text:line }];
  const hash = language === "python" || language === "shell";
  const slash = !hash && language !== "json";
  const word = /[A-Za-z_$][\w$]*|(?:0[xX][0-9a-fA-F_]+|0b[01_]+|\d[\d_]*(?:\.\d+)?(?:[Ee][+-]?\d+)?)|\s+/y;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (state.end) {
      const start = i, end = state.end;
      while (i < line.length && !line.startsWith(end, i)) {
        i += line[i] === "\\" && state.kind === "string" ? 2 : 1;
      }
      if (i < line.length) { i += end.length; state.end = ""; }
      add(state.kind, line.slice(start, i));
    } else if ((hash && ch === "#") || (slash && line.startsWith("//", i))) {
      add("comment", line.slice(i));
      break;
    } else if (slash && line.startsWith("/*", i)) {
      state.kind = "comment";
      state.end = "*/";
      add("comment", "/*");
      i += 2;
    } else if (language === "rust" && ch === "'" && /^'[a-zA-Z_]\w*\b(?!')/.test(line.slice(i, i + 100))) {
      add("type", ch);
      i++;
    } else if (ch === '"' || ch === "'" || (language === "js" && ch === "\x60")) {
      state.kind = "string";
      state.end = language === "python" && line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      add("string", state.end);
      i += state.end.length;
    } else {
      word.lastIndex = i;
      const value = word.exec(line)?.[0] || ch;
      add(words.get(language).has(value) ? "keyword" : /^\d/.test(value) ? "number"
        : /^(?:[A-Z]\w*|[ui](?:8|16|32|64|128|size)|\w+_t)$/.test(value) ? "type" : "", value);
      i += value.length;
    }
  }
  if (state.end === '"' || state.end === "'") state.end = "";
  return tokens;
}

export function codeNode(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text != null) el.textContent = text;
  return el;
}
export function codeButton(label, onClick) {
  const btn = codeNode("button", "btn small", label);
  btn.type = "button";
  btn.onclick = onClick;
  return btn;
}

export function createCodeBlock({ text = "", name = "", language = detectLanguage(name,text),
  english = false, copy = value => navigator.clipboard.writeText(value), onLine } = {}) {
  const t = (zh, en) => english ? en : zh;
  const root = codeNode("section", "code-block");
  const bar = codeNode("div", "code-toolbar");
  const pre = codeNode("pre", "code-lines");
  const lines = text.split(/\r\n?|\n/);
  const size = 250, checkpoints = new Map([[0, {}]]);
  const status = codeNode("span", "code-range");
  const prev = codeButton("‹", () => show(start - size));
  const next = codeButton("›", () => show(start + size));
  prev.title = prev.ariaLabel = t("上一页","Previous page");
  next.title = next.ariaLabel = t("下一页","Next page");
  const wrap = codeButton(t("换行","Wrap"), () => {
    wrap.setAttribute("aria-pressed", String(pre.classList.toggle("code-wrap")));
  });
  const fold = codeButton(t("折叠","Fold"), () => {
    pre.hidden = !pre.hidden;
    fold.textContent = pre.hidden ? t("展开","Expand") : t("折叠","Fold");
    fold.setAttribute("aria-expanded", String(!pre.hidden));
  });
  const clipboard = codeButton(t("复制","Copy"), async () => {
    try { await copy(text); clipboard.textContent = t("已复制","Copied"); }
    catch { clipboard.textContent = t("复制失败","Copy failed"); }
  });
  bar.append(codeNode("strong","code-lang",language.toUpperCase()),prev,status,next,wrap,fold,clipboard);
  root.append(bar,pre);
  let start = 0;
  const lex = (line, state) => line.length > 20000 ? [{kind:"", text:line}] : tokenizeLine(line,language,state);
  function show(offset) {
    start = Math.max(0, Math.min(offset, lines.length - 1));
    const end = Math.min(start + size, lines.length);
    prev.disabled = !start;
    next.disabled = end >= lines.length;
    status.textContent = (start + 1) + "–" + end + " / " + lines.length;
    const frag = document.createDocumentFragment();
    let checkpoint = start;
    while (checkpoint > 0 && !checkpoints.has(checkpoint)) checkpoint -= size;
    const state = { ...checkpoints.get(checkpoint) };
    let budget = MAX_CODE_TOKENS;
    for (let i = checkpoint; i < end; i++) {
      const tokens = budget ? lex(lines[i],state) : null;
      if (tokens && (i + 1) % size === 0) checkpoints.set(i + 1, { ...state });
      if (i < start) continue;
      const row = codeNode("span","code-line");
      row.dataset.line = String(i + 1);
      const number = codeNode(onLine ? "button" : "span","code-no",i + 1);
      number.style.userSelect = "none";
      if (onLine) {
        number.type = "button";
        number.onclick = () => onLine(i + 1);
      }
      const code = codeNode("code","");
      if (!tokens || tokens.length > budget) {
        budget = 0;
        code.textContent = lines[i];
      } else {
        budget -= tokens.length;
        for (const part of tokens) code.append(part.kind ? codeNode("span","tok-" + part.kind,part.text) : part.text);
      }
      row.append(number, code);
      frag.append(row);
    }
    if (!budget) status.textContent += t(" · 部分纯文本"," · Partial plain text");
    pre.replaceChildren(frag);
    pre.scrollTop = 0;
  }
  function jump(line) {
    if (!Number.isInteger(line) || line < 1 || line > lines.length) return;
    if (pre.hidden) fold.click();
    if (line <= start || line > start + size) show(Math.floor((line - 1) / size) * size);
    pre.querySelector(".active")?.classList.remove("active");
    const row = pre.children[line - 1 - start];
    row.classList.add("active");
    row.scrollIntoView({block:"nearest",inline:"nearest"});
  }
  show(0);
  return { root, jump };
}
