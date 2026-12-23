const queryTerms = query => [...new Set(String(query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean))];

export function helpMatches(text, query) {
  const haystack = String(text).toLowerCase();
  return queryTerms(query).every(word => haystack.includes(word));
}

export function highlightHelp(root, query) {
  if (!root) return;
  const doc = root.ownerDocument;
  for (const hit of root.querySelectorAll("mark[data-help-hit]")) {
    const parent = hit.parentNode;
    hit.replaceWith(doc.createTextNode(hit.textContent));
    parent.normalize();
  }
  const terms = queryTerms(query).filter(word => word.length <= 128).slice(0, 12);
  if (!terms.length) return;
  const escaped = terms.sort((a, b) => b.length - a.length).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(escaped.join("|"), "giu");
  const walker = doc.createTreeWalker(root, 4); // SHOW_TEXT
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  let remaining = 500;
  for (const node of nodes) {
    const text = node.nodeValue;
    const content = doc.createDocumentFragment();
    let end = 0;
    for (const hit of text.matchAll(pattern)) {
      content.append(text.slice(end, hit.index));
      const mark = doc.createElement("mark");
      mark.dataset.helpHit = "";
      mark.textContent = hit[0];
      mark.style.background = "hsl(var(--warning) / 0.32)";
      mark.style.color = "inherit";
      content.append(mark);
      end = hit.index + hit[0].length;
      if (--remaining === 0) break;
    }
    if (end) {
      content.append(text.slice(end));
      node.replaceWith(content);
    }
    if (!remaining) break;
  }
}

/** Page-oriented help renderer. Loaded with the help content, not in the
 *  initial app bundle. */
export function createHelpRenderer({
  groups,
  getLang,
  translate,
  titleOf,
  textOf,
  onSelectGroup,
  onOpenItem,
  doc = document,
}) {
  const $ = (id) => doc.getElementById(id);
  const lang = () => getLang() === "en" ? "en" : "zh";
  const pageCountText = (count) =>
    lang() === "en" ? `${count} ${count === 1 ? "page" : "pages"}` : `${count} 页`;
  const topicCountText = (count) =>
    lang() === "en" ? `${count} ${count === 1 ? "topic" : "topics"}` : `${count} 个主题`;
  const padIndex = (index) => String(index + 1).padStart(2, "0");
  const normalize = (value) => String(value || "").trim().toLocaleLowerCase();

  const groupIndex = (title) =>
    Math.max(0, groups.findIndex((group) => group.title === title));

  const groupForItem = (id) => {
    for (const [index, group] of groups.entries()) {
      const item = group.items.find((entry) => entry.id === id);
      if (item) return { group, item, index };
    }
    return null;
  };

  const setActiveGroup = (groupTitle) => {
    for (const button of doc.querySelectorAll("#help-nav .helppagebtn")) {
      const active = button.dataset.helpGroup === groupTitle;
      button.classList.toggle("active", active);
      button.setAttribute("aria-current", active ? "page" : "false");
    }
  };

  const filterNav = (query) => {
    const nav = $("help-nav");
    if (!nav) return;
    const wanted = normalize(query);
    let visible = 0;
    for (const button of nav.querySelectorAll(".helppagebtn")) {
      const match = !wanted || helpMatches(button.dataset.search || "", wanted);
      button.hidden = !match;
      if (match) visible += 1;
    }
    const count = $("help-page-count");
    if (count) {
      count.textContent = wanted ? `${visible} / ${groups.length}` : pageCountText(groups.length);
    }
    const empty = $("help-nav-empty");
    if (empty) empty.hidden = visible !== 0;
    highlightHelp(nav, wanted);
    highlightHelp($("help-body"), wanted);
  };

  const renderNav = (nav, activeGroup = "") => {
    if (!nav) return;
    nav.innerHTML = "";
    groups.forEach((group, index) => {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "helppagebtn";
      button.dataset.helpGroup = group.title;
      button.dataset.search = [
        group.title,
        translate(group.title),
        ...group.items.flatMap((item) => [item.title, titleOf(item), item.zh, item.en]),
      ].join(" ").toLocaleLowerCase();
      button.title = group.items.map(titleOf).join(" · ");

      const number = doc.createElement("span");
      number.className = "helppagebtn-index";
      number.textContent = padIndex(index);
      const copy = doc.createElement("span");
      copy.className = "helppagebtn-copy";
      const title = doc.createElement("b");
      title.textContent = translate(group.title);
      const count = doc.createElement("small");
      count.textContent = topicCountText(group.items.length);
      copy.append(title, count);
      button.append(number, copy);
      button.onclick = () => onSelectGroup(group.title);
      nav.appendChild(button);
    });
    filterNav($("help-search")?.value || "");
    setActiveGroup(activeGroup);
  };

  const renderIndex = (box) => {
    if (!box) return;
    box.innerHTML = "";
    for (const group of groups) {
      const button = doc.createElement("button");
      button.type = "button";
      button.dataset.help = group.items[0]?.id || "";
      const title = doc.createElement("span");
      title.textContent = translate(group.title);
      const detail = doc.createElement("small");
      detail.textContent =
        `${topicCountText(group.items.length)} · ${group.items.map(titleOf).join(" · ")}`;
      button.append(title, detail);
      button.onclick = () => onOpenItem(group.items[0]?.id);
      box.appendChild(button);
    }
  };

  const appendInline = (parent, text) => {
    const parts = String(text || "").split(/(`[^`\n]+`)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.length >= 2 && part.startsWith("`") && part.endsWith("`")) {
        const code = doc.createElement("code");
        code.textContent = part.slice(1, -1);
        parent.appendChild(code);
      } else {
        parent.appendChild(doc.createTextNode(part));
      }
    }
  };

  const renderText = (item, container) => {
    let list = null;
    let listTag = "";
    let subsection = null;
    let inCode = false;
    let codeLines = [];
    const host = () => subsection || container;
    const flushCode = () => {
      if (!inCode) return;
      const pre = doc.createElement("pre");
      pre.className = "helpcode";
      const code = doc.createElement("code");
      code.textContent = codeLines.join("\n");
      pre.appendChild(code);
      host().appendChild(pre);
      inCode = false;
      codeLines = [];
    };
    for (const raw of textOf(item).split("\n")) {
      const trimmed = raw.trim();
      if (trimmed.startsWith("```")) {
        list = null;
        listTag = "";
        if (inCode) {
          flushCode();
        } else {
          inCode = true;
          codeLines = [];
        }
        continue;
      }
      if (inCode) {
        codeLines.push(raw);
        continue;
      }
      if (!trimmed) continue;
      if (trimmed.startsWith("### ")) {
        list = null;
        listTag = "";
        subsection = doc.createElement("div");
        subsection.className = "helpsub";
        const heading = trimmed.slice(4);
        if (/^(联动|Relationships?|Relationship)$/i.test(heading)) {
          subsection.classList.add("help-related");
        }
        const h4 = doc.createElement("h4");
        h4.textContent = heading;
        subsection.appendChild(h4);
        container.appendChild(subsection);
      } else if (trimmed.startsWith("- ")) {
        if (!list || listTag !== "ul") {
          list = doc.createElement("ul");
          listTag = "ul";
          host().appendChild(list);
        }
        const li = doc.createElement("li");
        appendInline(li, trimmed.slice(2));
        list.appendChild(li);
      } else if (/^\d+\.\s+/.test(trimmed)) {
        if (!list || listTag !== "ol") {
          list = doc.createElement("ol");
          listTag = "ol";
          host().appendChild(list);
        }
        const li = doc.createElement("li");
        appendInline(li, trimmed.replace(/^\d+\.\s+/, ""));
        list.appendChild(li);
      } else {
        list = null;
        listTag = "";
        const p = doc.createElement("p");
        appendInline(p, trimmed);
        host().appendChild(p);
      }
    }
    flushCode();
  };

  const updatePager = (index) => {
    const previous = groups[index - 1];
    const next = groups[index + 1];
    const previousButton = $("help-prev");
    const nextButton = $("help-next");
    if (previousButton) {
      previousButton.disabled = !previous;
      previousButton.onclick = previous ? () => onSelectGroup(previous.title) : null;
    }
    if (nextButton) {
      nextButton.disabled = !next;
      nextButton.onclick = next ? () => onSelectGroup(next.title) : null;
    }
    const previousTitle = $("help-prev-title");
    const nextTitle = $("help-next-title");
    if (previousTitle) previousTitle.textContent = previous ? translate(previous.title) : "—";
    if (nextTitle) nextTitle.textContent = next ? translate(next.title) : "—";
    const position = $("help-position");
    if (position) position.textContent = `${index + 1} / ${groups.length}`;
  };

  const renderPage = (index, anchorId = "", focusAnchor = false) => {
    const safeIndex = Math.max(0, Math.min(index, groups.length - 1));
    const group = groups[safeIndex];
    if (!group) return null;
    setActiveGroup(group.title);
    const escSel = (v) => (typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(String(v))
      : String(v).replace(/["\\]/g, "\\$&"));
    const active = doc.querySelector(
      `#help-nav .helppagebtn[data-help-group="${escSel(group.title)}"]`,
    );
    if (active?.scrollIntoView) active.scrollIntoView({ block: "nearest" });

    const crumb = $("help-crumb");
    if (crumb) crumb.textContent = `${translate("帮助中心")} / ${translate(group.title)}`;
    const label = $("help-page-label");
    if (label) label.textContent = `${translate(group.title)} · ${topicCountText(group.items.length)}`;

    const body = $("help-body");
    if (!body) return { group, currentId: anchorId || group.items[0]?.id || "" };
    body.innerHTML = "";
    const heading = doc.createElement("h2");
    heading.textContent = translate(group.title);
    const lead = doc.createElement("p");
    lead.className = "helpdoclead";
    lead.textContent = lang() === "en"
      ? `${group.items.length} topics on this page. Search the sidebar or use Previous / Next (Alt+← / Alt+→) to switch pages.`
      : `本页共 ${group.items.length} 个主题，可搜索左侧页面或使用底部上一页 / 下一页（Alt+← / Alt+→）切换。`;
    body.append(heading, lead);

    const scrollHost = body.closest(".helpdoc");
    const scrollToItem = (id) => {
      if (!id || !scrollHost) return;
      const target = body.querySelector(`[data-help-item="${escSel(id)}"]`);
      if (!target) return;
      // DOM rectangles include UI zoom, scrollTop is in logical pixels.
      const scale = scrollHost.getBoundingClientRect().height / scrollHost.offsetHeight || 1;
      scrollHost.scrollTop +=
        (target.getBoundingClientRect().top - scrollHost.getBoundingClientRect().top) / scale - 18;
      target.classList.add("target");
      setTimeout(() => target.classList.remove("target"), 900);
    };

    if (group.items.length >= 2) {
      const toc = doc.createElement("div");
      toc.className = "helptoc";
      toc.setAttribute("role", "navigation");
      toc.setAttribute("aria-label", lang() === "en" ? "On this page" : "页内目录");
      group.items.forEach((item, itemIndex) => {
        const chip = doc.createElement("button");
        chip.type = "button";
        chip.className = "helptoc-chip";
        chip.textContent = `${padIndex(itemIndex)} ${titleOf(item)}`;
        chip.onclick = () => scrollToItem(item.id);
        toc.appendChild(chip);
      });
      body.appendChild(toc);
    }

    group.items.forEach((item, itemIndex) => {
      const section = doc.createElement("section");
      section.className = "helpitem";
      section.id = item.id;
      section.dataset.helpItem = item.id;
      const head = doc.createElement("div");
      head.className = "helpitem-head";
      const number = doc.createElement("span");
      number.className = "helpitem-index";
      number.textContent = padIndex(itemIndex);
      const title = doc.createElement("h3");
      title.textContent = titleOf(item);
      head.append(number, title);
      const content = doc.createElement("div");
      content.className = "helpitem-body";
      renderText(item, content);
      for (const block of content.querySelectorAll(".helpsub")) {
        if (!/^(排障速查|Troubleshooting)$/.test(block.querySelector("h4")?.textContent || "")) continue;
        block.style.borderInlineStart = "3px solid hsl(var(--warning))";
        block.style.paddingInlineStart = "12px";
      }
      section.append(head, content);
      body.appendChild(section);
    });
    updatePager(safeIndex);
    highlightHelp(body, $("help-search")?.value || "");

    if (scrollHost) scrollHost.scrollTop = 0;
    let resolvedAnchor = anchorId;
    let shouldFocus = focusAnchor;
    if (!shouldFocus) {
      const q = normalize($("help-search")?.value || "");
      if (q) {
        const matched = group.items.find((item) =>
          helpMatches([item.title, titleOf(item), item.zh, item.en].join(" "), q),
        );
        if (matched && matched.id !== group.items[0]?.id) {
          resolvedAnchor = matched.id;
          shouldFocus = true;
        }
      }
    }
    if (shouldFocus && resolvedAnchor && scrollHost) {
      requestAnimationFrame(() => scrollToItem(resolvedAnchor));
    }
    return { group, currentId: resolvedAnchor || group.items[0]?.id || "" };
  };

  return {
    filterNav,
    groupForItem,
    groupIndex,
    renderIndex,
    renderNav,
    renderPage,
  };
}
