import { codeNode, codeButton, createCodeBlock, detectLanguage, keywords, tokenizeLine } from "./code-block.js";

// A bounded lexical index for local navigation. Ignore braces and declarations in comments/strings.
function declaration(s, lang) {
  let m;
  if ((m = /^#\s*define\s+(\w+)/.exec(s))) return ["macro",m[1]];
  if (lang === "python") {
    if ((m = /^(?:async\s+)?(class|def)\s+([_\p{L}][\p{L}\p{N}_]*)/u.exec(s)))
      return [m[1] === "def" ? "function" : "class",m[2]];
    if ((m = /^([_\p{L}][\p{L}\p{N}_]*)(?:\s*:[^=]+)?\s*=(?!=)/u.exec(s))) return ["variable",m[1]];
    return;
  }
  if (lang === "rust") {
    s = s.replace(/^(?:pub(?:\([^)]*\))?\s+)?(?:(?:unsafe|async|extern|const(?=\s+fn))\s+)*/, "");
    if ((m = /^macro_rules!\s*(\w+)/.exec(s))) return ["macro",m[1]];
    if ((m = /^impl(?:<[^>]+>)?\s+([^{]+)/.exec(s))) return ["impl",m[1].trim()];
    if ((m = /^(fn|struct|enum|trait|mod|union|type|let|static|const)\s+(?:mut\s+)?(\w+)/.exec(s))) {
      return [m[1] === "fn" ? "function" : /^(?:let|static|const)$/.test(m[1]) ? "variable" : m[1],m[2]];
    }
    return;
  }
  if (lang === "shell") {
    if ((m = /^(?:function\s+)?(\w+)\s*\(\s*\)/.exec(s))) return ["function",m[1]];
    if ((m = /^(?:export\s+)?(\w+)=/.exec(s))) return ["variable",m[1]];
    return;
  }
  if (lang === "text" || lang === "json") return;
  s = s.replace(/^(?:public|private|protected)\s*:\s*/, "").replace(/^template\s*<[^>]*>\s*/, "");
  if ((m = /^(?:export\s+)?(?:typedef\s+)?(class|struct|enum|union|namespace)\s+(?:class\s+)?(\w+)/.exec(s))
      && !/^\s+[*&]*\w+\s*[;=(]/.test(s.slice(m[0].length))) return [m[1],m[2]];
  if ((m = /^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=/.exec(s)))
    return [/=>|=\s*(?:async\s+)?function\b/.test(s) ? "function" : "variable",m[1]];
  if (/^(?:if|else|while|switch|case|for|return|do|throw|break|continue|goto|delete|sizeof|assert|catch|using|new|#)\b/.test(s)) return;
  const before = s.split(/[=;{]/,1)[0].trim();
  const paren = before.indexOf("(");
  if (paren > 0) {
    const head = before.slice(0,paren).trim();
    m = /((?:\w+::)*~?[\w$]+)$/.exec(head);
    if (m && !/[.>]\s*$/.test(head.slice(0,m.index)) &&
        (m.index > 0 || /\)\s*(?:const\s*)?\{/.test(s))) return ["function",m[1]];
  } else if (/[=;{]/.test(s) && (m = /(?:\s|[*&])([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?$/.exec(before))
      && /^[A-Za-z_][\w:\s,*&<>\[\]]*$/.test(before) && !before.includes("->")) return ["variable",m[1]];
}

export function parseOutline(text, language = detectLanguage("",text), limit = 3000) {
  const result = [], parents = [], state = {};
  let level = 0, pending = null;
  const lines = text.split(/\r\n?|\n/);
  for (let i = 0; i < lines.length && result.length < limit; i++) {
    const raw = lines[i];
    if (!raw.trim() || raw.length > 20000) continue;
    let s = tokenizeLine(raw,language,state).map(t => t.kind === "comment" || t.kind === "string" ? " " : t.text).join("");
    const indent = s.match(/^\s*/)[0].replace(/\t/g,"    ").length;
    s = s.trim();
    if (!s) continue;
    const python = language === "python";
    const depth = python ? indent : Math.max(0, level - (s.match(/^}+/)?.[0].length || 0));
    while (parents.length && parents.at(-1).depth >= depth) parents.pop();
    const match = declaration(s.slice(0,1024),language);
    let owner = pending;
    if (match) {
      const [kind,name] = match;
      const symbol = { kind, name, line:i + 1, parent:parents.at(-1)?.index ?? null, depth:parents.length };
      result.push(symbol);
      owner = ["variable","macro","type"].includes(kind) ? null : {index:result.length - 1,depth};
    }
    pending = null;
    if (python) {
      if (owner && s.includes(":")) parents.push(owner);
    } else if (!s.startsWith("#")) {
      level = Math.max(0,level + (s.match(/{/g)?.length || 0) - (s.match(/}/g)?.length || 0));
      if (owner && level > depth) parents.push(owner);
      else if (owner && !/[;{}]/.test(s)) pending = owner;
    }
  }
  return result;
}

export function suggestCode(prefix, symbols, language, limit = 8) {
  if (!prefix || !/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(prefix)) return [];
  const lower = prefix.toLowerCase(), found = new Set();
  for (const word of [...symbols.map(item => item.name), ...(keywords[language] || "").split(" ")]) {
    if (word !== prefix && word.toLowerCase().startsWith(lower) && !/\s/.test(word)) found.add(word);
    if (found.size >= limit) break;
  }
  return [...found];
}

export function createCodeWorkspace({text, name = "", english = false, onLine, copy, language = detectLanguage(name,text)}) {
  const t = (zh,en) => english ? en : zh;
  const root = codeNode("section","code-workspace");
  const bar = codeNode("div","code-toolbar"), body = codeNode("div","code-body");
  const aside = codeNode("aside","code-outline"), tree = codeNode("div","code-tree");
  const search = codeNode("input","code-filter");
  search.type = "search";
  search.placeholder = t("查找符号","Find symbol");
  search.setAttribute("aria-label",search.placeholder);
  const select = codeNode("select","code-language");
  select.setAttribute("aria-label",t("代码语言","Code language"));
  for (const key of Object.keys(keywords)) {
    const opt = codeNode("option","",key.toUpperCase());
    opt.value = key;
    select.append(opt);
  }
  select.value = language;
  const toggle = codeButton(t("结构大纲","Outline"), () => {
    aside.hidden = !aside.hidden;
    toggle.setAttribute("aria-expanded", String(!aside.hidden));
  });
  toggle.setAttribute("aria-expanded","true");
  bar.append(toggle,select);
  aside.append(search,tree);
  root.append(bar,body);
  let block, symbols;
  function drawTree() {
    const filter = search.value.trim().toLowerCase(), groups = new Map();
    const frag = document.createDocumentFragment();
    symbols.forEach((sym, i) => {
      if (!sym.name.toLowerCase().includes(filter)) return;
      const item = codeButton(sym.name, () => {
        tree.querySelector(".active")?.classList.remove("active");
        item.classList.add("active");
        block.jump(sym.line);
      });
      item.className = "code-symbol";
      item.title = sym.kind + " · " + sym.name + " · " + sym.line;
      item.prepend(codeNode("small","code-kind",sym.kind + " "));
      item.append(codeNode("small","code-location","  " + sym.line));
      const parent = filter ? frag : groups.get(sym.parent) || frag;
      if (!filter && symbols[i + 1]?.parent === i && sym.depth < 20) {
        const section = codeNode("details","code-group"), title = codeNode("summary","");
        section.open = true;
        title.append(item);
        section.append(title);
        parent.append(section);
        groups.set(i,section);
      } else parent.append(item);
    });
    tree.replaceChildren(frag);
    if (!tree.childElementCount) tree.textContent = t("未找到符号","No symbols found");
    if (symbols.length === 3000) tree.append(codeNode("small","",t("最多显示 3000 项","Limited to 3000 symbols")));
  }
  function render() {
    language = select.value;
    symbols = parseOutline(text,language);
    block = createCodeBlock({text, name, language, english, onLine, copy});
    body.replaceChildren(aside,block.root);
    drawTree();
  }
  search.oninput = drawTree;
  select.onchange = render;
  render();
  return {root, jump:line => block.jump(line)};
}

// An explicit preview keeps the editable source, IME and undo history in the native textarea.
export function bindCodePreview({editor, trigger, source = editor, name = () => "", english, batch = false}) {
  let preview;
  function close(line) {
    if (!preview) return;
    preview.remove();
    preview = null;
    source.hidden = false;
    trigger.setAttribute("aria-expanded","false");
    if (line) {
      const text = editor.value;
      let offset = 0;
      for (let i = 1; i < line; i++) offset = text.indexOf("\n",offset) + 1;
      editor.focus();
      const end = text.indexOf("\n",offset);
      editor.setSelectionRange(offset,end < 0 ? text.length : end);
      editor.scrollTop = Math.max(0,(line - 3) * (parseFloat(getComputedStyle(editor).lineHeight) || 18));
    }
  }
  trigger.onclick = () => {
    if (preview) return close();
    const view = createCodeWorkspace({text:editor.value,name:name(),english:english(),onLine:close});
    preview = view.root;
    if (batch) preview.classList.add("batch-code-drawer");
    source.after(preview);
    source.hidden = true;
    trigger.setAttribute("aria-expanded","true");
  };
  return { close };
}

export function bindCodeSuggestions(editor, name) {
  const list = codeNode("div","code-suggestions");
  list.hidden = true;
  editor.after(list);
  let timer, revision = 0;
  function hide() {
    clearTimeout(timer);
    revision++;
    list.hidden = true;
    list.replaceChildren();
  }
  function suggest(e) {
    hide();
    if (e.isComposing || editor.selectionStart !== editor.selectionEnd) return;
    const end = editor.selectionStart, key = revision;
    const prefix = editor.value.slice(Math.max(0,end - 100),end).match(/[\p{L}_$][\p{L}\p{N}_$]*$/u)?.[0];
    if (!prefix || prefix.length < 2) return;
    timer = setTimeout(() => {
      if (editor !== document.activeElement || key !== revision) return;
      const text = editor.value, lang = detectLanguage(name(),text);
      const fragment = text.slice(Math.max(0,end - 90000),end + 30000);
      for (const word of suggestCode(prefix,parseOutline(fragment,lang,800),lang)) {
        const button = codeButton(word, () => {
          if (key !== revision || editor.value !== text || editor.selectionStart !== end || editor.selectionEnd !== end) return hide();
          editor.setRangeText(word,end - prefix.length,end,"end");
          editor.focus();
          editor.dispatchEvent(new Event("input",{bubbles:true}));
          hide();
        });
        button.onmousedown = e => e.preventDefault();
        list.append(button);
      }
      list.hidden = !list.childElementCount;
    },160);
  }
  editor.addEventListener("input",suggest);
  editor.addEventListener("keydown",e => {
    if (e.key === "Escape" && !list.hidden) { hide(); e.stopPropagation(); }
    if (e.key === "ArrowDown" && !list.hidden && !e.isComposing) {
      e.preventDefault();
      list.firstElementChild.focus();
    }
  });
  list.onkeydown = e => { if (e.key === "Escape") { hide(); editor.focus(); } };
  editor.addEventListener("blur",e => { if (!list.contains(e.relatedTarget)) hide(); });
  list.onfocusout = e => { if (!list.contains(e.relatedTarget)) hide(); };
  return { hide, suggest };
}
