import { markText } from "./search-content.js";

// Both surfaces render the same presentation data. Never interpret snippets as HTML.
export function bindSearchView(prefix, dispatch) {
  const input = document.getElementById(prefix + "-search");
  const clearBtn = document.getElementById(prefix + "-search-clear");
  const list = document.getElementById(prefix + "-results");
  const local = prefix === "settings";
  const scopes = document.createElement("div");
  scopes.className = "search-scopes";
  scopes.hidden = true;
  list.before(scopes);
  input.maxLength = 240;
  let current = -1, rows = [];
  const syncClear = () => {
    if (clearBtn) clearBtn.hidden = !input.value.length;
  };
  if (clearBtn) {
    clearBtn.addEventListener("mousedown", (e) => e.preventDefault());
    clearBtn.onclick = () => {
      input.value = "";
      syncClear();
      dispatch({ type: "query", query: "" });
      input.focus();
    };
  }

  function highlight(index) {
    list.children[current]?.setAttribute("aria-selected", "false");
    current = index;
    const option = list.children[index];
    if (!option || !rows[index]) { input.removeAttribute("aria-activedescendant"); return; }
    option.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({block:"nearest"});
  }

  function paint(data) {
    if (!data) {
      input.setAttribute("aria-expanded","false");
      input.removeAttribute("aria-activedescendant");
      input.value = "";
      syncClear();
      list.hidden = scopes.hidden = true;
      list.replaceChildren();
      current = -1;
      rows = [];
      return;
    }
    syncClear();
    const {terms, keep, scope, filters, status} = data;
    const prior = keep && rows[current]?.id;
    const scroll = keep ? list.scrollTop : 0;
    rows = data.rows;
    current = -1;
    list.hidden = false;
    input.setAttribute("aria-expanded","true");
    scopes.hidden = !terms.length || !filters.length;
    scopes.replaceChildren(...filters.map(({kind,label}) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.dataset.scope = kind;
      btn.textContent = label;
      btn.setAttribute("aria-pressed",String(kind === scope));
      btn.onclick = () => { dispatch({type:"scope", kind}); input.focus(); };
      return btn;
    }));
    list.replaceChildren();
    rows.forEach((row,i) => {
      const option = document.createElement("div");
      option.id = prefix + "-result-" + (row.section || i);
      option.setAttribute("role","option");
      option.dataset.kind = row.kind;
      if (!terms.length) {
        const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
        const use = document.createElementNS(svg.namespaceURI,"use");
        svg.setAttribute("class","modalnavico");
        svg.setAttribute("aria-hidden","true");
        use.setAttribute("href",row.icon);
        svg.append(use);
        const detail = document.createElement("small");
        detail.textContent = row.path;
        option.append(svg,row.label,detail);
      } else {
        const category = document.createElement("span");
        category.className = "search-kind";
        category.textContent = row.category;
        const copy = document.createElement("span");
        copy.className = "search-copy";
        const label = document.createElement("b");
        if (row.match) {
          const [start,end] = row.match;
          const mark = document.createElement("mark");
          mark.textContent = row.label.slice(start,end);
          label.append(row.label.slice(0,start),mark,row.label.slice(end));
        } else markText(label,row.label,terms,row.ranges);
        copy.append(label);
        if (!row.more) {
          const source = document.createElement("small");
          if (row.match) source.textContent = row.path;
          else markText(source,row.path,terms,row.sourceRanges);
          copy.append(source);
          option.title = row.label + "\n" + row.path;
        }
        option.append(category,copy);
      }
      list.append(option);
    });
    if (status) {
      const note = document.createElement("div");
      note.className = "search-note";
      note.setAttribute("role","status");
      note.textContent = status;
      list.append(note);
    }
    const selected = rows.findIndex(row => row.id === prior);
    highlight(rows.length ? Math.min(rows.length - 1, data.select ?? Math.max(0,selected)) : -1);
    if (data.select == null) list.scrollTop = scroll;
  }

  function choose(index) {
    const row = rows[index];
    if (row) dispatch({type:"choose", id:row.id});
  }
  for (const el of [scopes,list]) el.addEventListener("mousedown", e => e.preventDefault());
  list.addEventListener("click", e => {
    const option = e.target.closest('[role="option"]');
    if (option) choose([...list.children].indexOf(option));
  });
  if (local) {
    input.addEventListener("focus", () => dispatch({type:"begin", query:input.value}));
    input.addEventListener("blur", () => dispatch({type:"close"}));
    input.disabled = false;
  }
  input.addEventListener("input", event => {
    syncClear();
    if (!event.isComposing) dispatch({type:"query",query:input.value});
  });
  input.addEventListener("compositionend", () => {
    syncClear();
    dispatch({type:"query",query:input.value});
  });
  input.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dispatch({type:"close"});
      if (local) document.querySelector("#settings-modal .modaltab.active").focus({preventScroll:true});
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(current);
    } else if (["ArrowUp","ArrowDown"].includes(event.key) && rows.length) {
      event.preventDefault();
      highlight((current + rows.length + (event.key === "ArrowUp" ? -1 : 1)) % rows.length);
    }
  });
  return {input, paint, syncClear};
}
