/**
 * Agent Talk #3 — Main-window Read-Only Git Diff Drawer (lazy-loaded module).
 *
 * Design & Security Contract:
 * 1. Main-window only, strictly read-only (`data-readonly="1"`): zero editable inputs inside the
 *    diff body, zero transfer arrows (`≫`/`≪`), and zero worktree create/manage actions.
 * 2. Reuses `src/diff-engine.js` (CLion natural line rhythm, zero fake spacer rows, center-seam
 *    line numbers, 4 whitespace rules, 5 highlight granularities that never alter change counts,
 *    copy-safe `·`/`⇥` markers, Hunk Ribbons, and bidirectional piecewise-anchor sync scroll).
 * 3. Clicking any real left/right line number inserts `@<member> <path>:L<line> ` via
 *    `onInsertLineComment(snippet, meta)` (supporting `/` in member names and spaces in paths)
 *    WITHOUT ever auto-sending a message; pressing `Esc` closes cleanly without sending.
 * 4. Strict async race guards (`listGen`, `fileGen`, `roomId`, `isOpen`, `root`) prevent slow
 *    responses from overwriting newer selections, reopening closed drawers, or leaking across rooms.
 * 5. Special/error states (`binary`, `tooLarge`, `git: false`, `diffTimeout`, `diffGit`, `diffRoot`,
 *    `diffPath`, `diffRead`) immediately clear stale line numbers so stale rows can never be clicked.
 */
import { positionViewportOverlay } from "./viewport-overlay.js";
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import {
  buildSyncScrollModel,
  computeInlineSegments,
  computeUnifiedDiff,
  hunkRibbonPath,
  mapSideToVirtual,
  mapVirtualToSides,
  normalizeHighlightMode,
  normalizeWsRule,
  renderDiffLineContent,
} from "./diff-engine.js";

const TRANSFER_COMPARE_CSS_URL = new URL("./styles/transfer-compare.css", import.meta.url).href;
const TALK_DIFF_CSS_URL = new URL("./styles/agent-talk-diff.css", import.meta.url).href;

function ensureStyles(doc, onLoad) {
  if (!doc?.head) return;
  const links = [
    ["transfer-compare", TRANSFER_COMPARE_CSS_URL],
    ["agent-talk-diff", TALK_DIFF_CSS_URL],
  ];
  for (const [key, href] of links) {
    let link = doc.head.querySelector(`link[data-kdock-style="${key}"]`);
    if (!link) {
      link = doc.createElement("link");
      link.rel = "stylesheet";
      link.setAttribute("data-kdock-style", key);
      link.href = href;
      doc.head.appendChild(link);
    }
    if (typeof onLoad === "function" && !link.sheet) {
      link.addEventListener("load", onLoad, { once: true });
    }
  }
}

const STATUS_BADGES = Object.freeze({
  modified: { code: "M", cls: "mod", zh: "已修改", en: "Modified" },
  added: { code: "A", cls: "add", zh: "新增", en: "Added" },
  deleted: { code: "D", cls: "del", zh: "删除", en: "Deleted" },
  renamed: { code: "R", cls: "ren", zh: "重命名", en: "Renamed" },
  copied: { code: "C", cls: "ren", zh: "复制", en: "Copied" },
  untracked: { code: "?", cls: "add", zh: "未跟踪", en: "Untracked" },
  conflict: { code: "U", cls: "bad", zh: "冲突", en: "Conflict" },
  typeChanged: { code: "T", cls: "mod", zh: "类型变更", en: "Type changed" },
});

const KNOWN_ERROR_CODES = new Set([
  "diffTimeout",
  "diffGit",
  "diffRoot",
  "diffPath",
  "diffRead",
  "missing",
  "room",
]);

export function normalizeDiffErrorCode(err) {
  const raw = typeof err === "string"
    ? err.trim()
    : String(err?.code || err?.message || err || "").trim();
  if (KNOWN_ERROR_CODES.has(raw)) return raw;
  for (const code of KNOWN_ERROR_CODES) {
    if (raw.includes(code)) return code;
  }
  return raw || "diffGit";
}

export function describeDiffError(err, { isEnglish = false } = {}) {
  const code = normalizeDiffErrorCode(err);
  const pick = (zh, en) => (isEnglish ? en : zh);
  switch (code) {
    case "diffTimeout":
      return {
        code,
        title: pick("Git 差异查询超时", "Git diff timed out"),
        detail: pick("仓库改动较大或 Git 响应过慢，请缩小改动范围或点击重试。", "Git took too long to respond. Retry or inspect a smaller working tree."),
      };
    case "diffGit":
      return {
        code,
        title: pick("Git 仓库状态异常", "Git repository error"),
        detail: pick("无法读取当前仓库的 Git 状态或对象，请确认 Git 可用且仓库完整。", "Unable to read Git status or HEAD object for this workspace."),
      };
    case "diffRoot":
      return {
        code,
        title: pick("目录未授权或不是有效工作树", "Workspace root unavailable"),
        detail: pick("当前选中的目录不在讨论室允许的只读工作树范围内，或已不存在。", "Selected root is outside the room's permitted read-only worktrees or no longer exists."),
      };
    case "diffPath":
      return {
        code,
        title: pick("文件路径无效或受保护", "Invalid or protected path"),
        detail: pick("拒绝读取越界路径、符号链接或 .git 内部文件。", "Refused to read an out-of-scope path, symlink, or .git internal file."),
      };
    case "diffRead":
      return {
        code,
        title: pick("读取工作区文件失败", "Failed to read working file"),
        detail: pick("文件可能被占用、权限不足或已删除，请刷新文件列表。", "The file may be locked, unreadable, or removed. Refresh the file list."),
      };
    case "missing":
    case "room":
      return {
        code,
        title: pick("讨论室不可用", "Room unavailable"),
        detail: pick("当前讨论室已关闭或状态不可用。", "The active talk room is unavailable or closed."),
      };
    default:
      return {
        code,
        title: pick("读取差异失败", "Failed to load diff"),
        detail: String(err?.message || err || code),
      };
  }
}

/**
 * Format a Talk line-comment prefill snippet: `@<member> <path>:L<line> `
 * Preserves `/` inside member names (e.g. `@UI/UX龙娘`) and spaces inside file paths verbatim.
 */
export function formatTalkLineComment({ member = "", path = "", line = 1, side = "right", oldPath = "" } = {}) {
  const source = side === "left" ? oldPath || path : path;
  const cleanPath = String(source ?? "").replace(/[\r\n]+/g, " ").trim();
  const lineNo = Math.max(1, Math.floor(Number(line) || 1));
  if (!cleanPath) return "";
  const cleanMember = String(member ?? "").trim().replace(/^[@＠]+/, "").replace(/[\r\n]+/g, "");
  const prefix = cleanMember ? "@" + cleanMember + " " : "";
  return prefix + (side === "left" ? "HEAD:" : "") + cleanPath + ":L" + lineNo + " ";
}

export function resolveTargetMember(members, preferred = "") {
  const list = Array.isArray(members)
    ? members.filter((m) => m && String(m.name || "").trim())
    : [];
  if (!list.length) return "";
  const pref = String(preferred || "").trim();
  if (pref && list.some((m) => String(m.name).trim() === pref)) return pref;
  const nonHostOnline = list.find((m) => m.kind !== "host" && m.online !== false);
  if (nonHostOnline) return String(nonHostOnline.name).trim();
  const nonHost = list.find((m) => m.kind !== "host");
  if (nonHost) return String(nonHost.name).trim();
  return String(list[0].name).trim();
}

function splitPathParts(relPath) {
  const s = String(relPath || "");
  const idx = s.lastIndexOf("/");
  if (idx < 0) return { dir: "", base: s };
  return { dir: s.slice(0, idx), base: s.slice(idx + 1) };
}

function leafLabel(rootPath) {
  const clean = String(rootPath || "").trim().replace(/[\\/]+$/, "");
  if (!clean) return "";
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : clean;
}

function syncElTip(el, tip) {
  if (!el) return;
  if (el.hasAttribute?.("data-tip")) el.dataset.tip = tip;
  else el.title = tip;
}

export function createTalkDiffDrawer({
  mountEl,
  getRoomId = () => "",
  getMembers = () => [],
  onInsertLineComment = () => {},
  invoke = tauriInvoke,
  doc = typeof document !== "undefined" ? document : null,
  isEnglish = () => (doc?.documentElement?.dataset?.lang === "en"),
} = {}) {
  if (!mountEl || !doc) {
    return {
      open: async () => {},
      close: () => {},
      setRoom: () => {},
      refresh: async () => {},
      isOpen: () => false,
      getState: () => ({ isOpen: false }),
      destroy: () => {},
    };
  }

  ensureStyles(doc, () => {
    if (!destroyed && isOpen) {
      diffCtrl?.rebuildSync?.();
      diffCtrl?.schedule();
    }
  });
  const pick = (zh, en) => (isEnglish() ? en : zh);

  let isOpen = false;
  let destroyed = false;
  let currentRoomId = String(getRoomId?.() || "");
  let listGen = 0;
  let fileGen = 0;

  let activeRoot = "";
  let requestedRoot = "";
  let listInFlight = false;
  let listHasError = false;
  let roots = [];
  let branch = "";
  let files = [];
  let listTruncated = false;
  let isGit = true;
  let selectedFile = null; // { path, oldPath, status, ... }
  let activeFileData = null; // last successful text diffFile payload
  let activeDiff = null;
  let activeChangeIdx = -1;
  let selectedMember = "";
  let memberChoiceMode = "auto"; // "auto" | "explicit" (preserves explicit "" no-mention selection)
  let wsRule = "none";
  let highlightMode = "word";
  let showWhitespace = false;
  let wrapLines = false;
  let ignoreCase = false;
  let leftPercent = 50;
  let virtualU = 0;
  let hoveredChange = null;
  let diffCtrl = null;
  let statusNoticeTimer = 0;

  // Build persistent shell inside mountEl (hidden when closed)
  const drawer = doc.createElement("section");
  drawer.className = "atd-drawer";
  drawer.dataset.readonly = "1";
  drawer.setAttribute("role", "region");
  drawer.hidden = true;

  // Header bar: title + branch + read-only worktree selector + refresh + close
  const header = doc.createElement("header");
  header.className = "atd-header";

  const titleWrap = doc.createElement("div");
  titleWrap.className = "atd-title-wrap";
  const titleEl = doc.createElement("strong");
  titleEl.className = "atd-title";
  const roBadge = doc.createElement("span");
  roBadge.className = "atd-ro-badge";
  const branchBadge = doc.createElement("span");
  branchBadge.className = "atd-branch-badge";
  branchBadge.hidden = true;
  titleWrap.append(titleEl, roBadge, branchBadge);

  const headerActs = doc.createElement("div");
  headerActs.className = "atd-header-acts";

  const rootSel = doc.createElement("select");
  rootSel.className = "atd-select atd-root-select";
  rootSel.dataset.atdRoot = "1";
  rootSel.hidden = true;

  const refreshBtn = doc.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "atd-btn atd-icon-btn";
  refreshBtn.dataset.atdAct = "refresh";
  refreshBtn.textContent = "↻";

  const closeBtn = doc.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "atd-btn atd-close-btn";
  closeBtn.dataset.atdAct = "close";

  headerActs.append(rootSel, refreshBtn, closeBtn);
  header.append(titleWrap, headerActs);

  // Main split: left file sidebar + right diff viewer
  const workspace = doc.createElement("div");
  workspace.className = "atd-workspace";

  const sidebar = doc.createElement("aside");
  sidebar.className = "atd-sidebar";
  const sideHead = doc.createElement("div");
  sideHead.className = "atd-side-head";
  const sideCount = doc.createElement("span");
  sideCount.className = "atd-side-count";
  sideHead.appendChild(sideCount);
  const sideTruncNote = doc.createElement("div");
  sideTruncNote.className = "atd-side-trunc";
  sideTruncNote.hidden = true;
  const fileListEl = doc.createElement("div");
  fileListEl.className = "atd-file-list";
  fileListEl.setAttribute("role", "listbox");
  sidebar.append(sideHead, sideTruncNote, fileListEl);

  const viewer = doc.createElement("div");
  viewer.className = "atd-viewer";

  // Compact single-row diff toolbar (zero horizontal overflow at 1366/1440 zh & en)
  const toolbar = doc.createElement("div");
  toolbar.className = "atd-toolbar";

  const filePathEl = doc.createElement("span");
  filePathEl.className = "atd-file-crumb";

  const memberSel = doc.createElement("select");
  memberSel.className = "atd-select atd-member-select";
  memberSel.dataset.atdMember = "1";

  const wsSel = doc.createElement("select");
  wsSel.className = "atd-select atd-ws-select";
  wsSel.dataset.atdWs = "1";
  for (const val of ["none", "trim", "ignore-ws", "ignore-ws-empty"]) {
    const o = doc.createElement("option");
    o.value = val;
    wsSel.appendChild(o);
  }
  wsSel.value = wsRule;

  const hlSel = doc.createElement("select");
  hlSel.className = "atd-select atd-hl-select";
  hlSel.dataset.atdHl = "1";
  for (const val of ["word", "split", "char", "line", "none"]) {
    const o = doc.createElement("option");
    o.value = val;
    hlSel.appendChild(o);
  }
  hlSel.value = highlightMode;

  const moreDet = doc.createElement("details");
  moreDet.className = "atd-more-pop";
  const moreSum = doc.createElement("summary");
  moreSum.className = "atd-btn atd-more-trigger";
  const morePanel = doc.createElement("div");
  morePanel.className = "atd-more-panel";

  const wsShowBtn = doc.createElement("button");
  wsShowBtn.type = "button";
  wsShowBtn.className = "atd-pill";
  wsShowBtn.dataset.atdAct = "show-ws";
  wsShowBtn.setAttribute("aria-pressed", "false");

  const wrapBtn = doc.createElement("button");
  wrapBtn.type = "button";
  wrapBtn.className = "atd-pill";
  wrapBtn.dataset.atdAct = "wrap";
  wrapBtn.setAttribute("aria-pressed", "false");

  const icaseBtn = doc.createElement("button");
  icaseBtn.type = "button";
  icaseBtn.className = "atd-pill";
  icaseBtn.dataset.atdAct = "ignore-case";
  icaseBtn.setAttribute("aria-pressed", "false");

  morePanel.append(wsShowBtn, wrapBtn, icaseBtn);
  moreDet.append(moreSum, morePanel);

  const growSp = doc.createElement("span");
  growSp.className = "atd-grow";

  const statsEl = doc.createElement("div");
  statsEl.className = "atd-stats";

  const navEl = doc.createElement("div");
  navEl.className = "atd-nav";
  const posEl = doc.createElement("span");
  posEl.className = "atd-hunk-pos";
  posEl.textContent = "0 / 0";
  const prevBtn = doc.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "atd-btn atd-icon-btn";
  prevBtn.dataset.atdAct = "prev";
  prevBtn.textContent = "↑";
  prevBtn.disabled = true;
  const nextBtn = doc.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "atd-btn atd-icon-btn";
  nextBtn.dataset.atdAct = "next";
  nextBtn.textContent = "↓";
  nextBtn.disabled = true;
  navEl.append(posEl, prevBtn, nextBtn);

  toolbar.append(filePathEl, memberSel, wsSel, hlSel, moreDet, growSp, statsEl, navEl);

  // Subtle column header strip showing leftLabel (HEAD) vs rightLabel (Working Tree) + click hint
  const colHeads = doc.createElement("div");
  colHeads.className = "atd-colheads";
  const leftHeadEl = doc.createElement("span");
  leftHeadEl.className = "atd-colhead atd-colhead-l";
  const rightHeadEl = doc.createElement("span");
  rightHeadEl.className = "atd-colhead atd-colhead-r";
  colHeads.append(leftHeadEl, rightHeadEl);

  const diffBody = doc.createElement("div");
  diffBody.className = "atd-diff-body";

  const footerNotice = doc.createElement("div");
  footerNotice.className = "atd-footer-notice";
  footerNotice.setAttribute("role", "status");
  footerNotice.hidden = true;

  viewer.append(toolbar, colHeads, diffBody, footerNotice);
  workspace.append(sidebar, viewer);
  drawer.append(header, workspace);
  mountEl.appendChild(drawer);

  function showNotice(text) {
    clearTimeout(statusNoticeTimer);
    if (!text) {
      footerNotice.hidden = true;
      footerNotice.textContent = "";
      return;
    }
    footerNotice.textContent = text;
    footerNotice.hidden = false;
    statusNoticeTimer = setTimeout(() => {
      if (!destroyed) footerNotice.hidden = true;
    }, 2600);
  }

  function destroyDiffCtrl() {
    diffCtrl?.destroy();
    diffCtrl = null;
  }

  function clearDiffStage() {
    destroyDiffCtrl();
    activeFileData = null;
    activeDiff = null;
    activeChangeIdx = -1;
    hoveredChange = null;
    virtualU = 0;
    diffBody.replaceChildren();
    statsEl.replaceChildren();
    posEl.textContent = "0 / 0";
    prevBtn.disabled = true;
    nextBtn.disabled = true;
    leftHeadEl.textContent = "HEAD";
    rightHeadEl.textContent = pick("工作区", "Working Tree");
  }

  function renderStateCard({ stateKind, errorCode = "", title, detail, showRetry = false, onRetry = null }) {
    clearDiffStage();
    const card = doc.createElement("div");
    card.className = "atd-state-card";
    card.dataset.atdState = stateKind;
    if (errorCode) card.dataset.atdErr = errorCode;
    const h = doc.createElement("div");
    h.className = "atd-state-title";
    h.textContent = title;
    const p = doc.createElement("p");
    p.className = "atd-state-desc";
    p.textContent = detail;
    card.append(h, p);
    if (showRetry && typeof onRetry === "function") {
      const retry = doc.createElement("button");
      retry.type = "button";
      retry.className = "atd-btn";
      retry.dataset.atdAct = "retry";
      retry.textContent = pick("重试", "Retry");
      retry.onclick = () => onRetry();
      card.appendChild(retry);
    }
    diffBody.appendChild(card);
  }

  function syncMembersSelect() {
    const rawMembers = getMembers?.() || [];
    const list = Array.isArray(rawMembers)
      ? rawMembers.filter((m) => m && String(m.name || "").trim())
      : [];
    if (memberChoiceMode === "explicit") {
      // Preserve explicit "No @mention" ("") across highlight/ws/lang/member refreshes!
      if (selectedMember && !list.some((m) => String(m.name).trim() === selectedMember)) {
        selectedMember = resolveTargetMember(list, "");
        memberChoiceMode = "auto";
      }
    } else {
      selectedMember = resolveTargetMember(list, selectedMember);
    }
    memberSel.replaceChildren();
    if (!list.length) {
      const o = doc.createElement("option");
      o.value = "";
      o.textContent = pick("仅路径行号", "Path:line only");
      memberSel.appendChild(o);
      memberSel.value = "";
    } else {
      for (const m of list) {
        const name = String(m.name).trim();
        const o = doc.createElement("option");
        o.value = name;
        o.textContent = `@${name}`;
        if (name === selectedMember) o.selected = true;
        memberSel.appendChild(o);
      }
      const noneOpt = doc.createElement("option");
      noneOpt.value = "";
      noneOpt.textContent = pick("不附带 @成员", "No @mention");
      if (selectedMember === "") noneOpt.selected = true;
      memberSel.appendChild(noneOpt);
      memberSel.value = selectedMember;
    }
    const labelTxt = memberSel.options[memberSel.selectedIndex]?.textContent || "";
    memberSel.setAttribute("aria-label", pick("行评论目标成员", "Line comment target member"));
    const tipPrefix = selectedMember ? `${labelTxt} ` : "";
    syncElTip(memberSel, pick(`点击行号将插入 ${tipPrefix}<文件>:L<行号>（不自动发送）`, `Click any line number to insert ${tipPrefix}<file>:L<line> (never auto-sends)`));
  }

  function syncRootsSelect() {
    rootSel.replaceChildren();
    if (!roots.length) {
      rootSel.hidden = true;
      return;
    }
    rootSel.hidden = false;
    const currentSel = requestedRoot || activeRoot || roots[0];
    for (const r of roots) {
      const o = doc.createElement("option");
      o.value = r;
      o.textContent = leafLabel(r) || r;
      if (r === currentSel) o.selected = true;
      rootSel.appendChild(o);
    }
    rootSel.value = roots.includes(currentSel) ? currentSel : roots[0];
    rootSel.setAttribute("aria-label", pick("只读工作树切换", "Read-only worktree selector"));
    syncElTip(rootSel, rootSel.value || pick("只读切换工作树", "Switch worktree (read-only)"));
  }

  function syncToolbarLabels() {
    drawer.setAttribute("aria-label", pick("只读代码变更抽屉", "Read-only Git diff drawer"));
    titleEl.textContent = pick("代码变更 · HEAD ↔ 工作区", "Git Changes · HEAD ↔ Working tree");
    roBadge.textContent = pick("只读", "Read-only");
    syncElTip(refreshBtn, pick("刷新变更列表与当前文件", "Refresh changed files & active diff"));
    refreshBtn.setAttribute("aria-label", pick("刷新", "Refresh"));
    closeBtn.textContent = pick("关闭", "Close");
    syncElTip(closeBtn, pick("关闭变更抽屉 (Esc，不发送消息)", "Close diff drawer (Esc, does not send)"));

    const wsOpts = [
      ["none", pick("不忽略空白", "Exact whitespace")],
      ["trim", pick("修剪首尾空白", "Trim edge spaces")],
      ["ignore-ws", pick("忽略所有空白", "Ignore whitespace")],
      ["ignore-ws-empty", pick("忽略空白与空行", "Ignore WS & blanks")],
    ];
    wsSel.setAttribute("aria-label", pick("空白规则", "Whitespace rule"));
    wsOpts.forEach(([, txt], i) => { if (wsSel.options[i]) wsSel.options[i].textContent = txt; });
    const curWs = wsSel.options[wsSel.selectedIndex]?.textContent || "";
    syncElTip(wsSel, `${pick("空白规则", "Whitespace rule")}: ${curWs}`);

    const hlOpts = [
      ["word", pick("单词高亮", "Words")],
      ["split", pick("拆分更改", "Split changes")],
      ["char", pick("字符高亮", "Characters")],
      ["line", pick("仅整行", "Lines only")],
      ["none", pick("无高亮", "No highlight")],
    ];
    hlSel.setAttribute("aria-label", pick("高亮粒度", "Highlight granularity"));
    hlOpts.forEach(([, txt], i) => { if (hlSel.options[i]) hlSel.options[i].textContent = txt; });
    const curHl = hlSel.options[hlSel.selectedIndex]?.textContent || "";
    syncElTip(hlSel, `${pick("高亮粒度", "Highlight granularity")}: ${curHl}`);

    moreSum.textContent = pick("视图 ▾", "View ▾");
    syncElTip(moreSum, pick("空白标记、换行与大小写选项", "Whitespace markers, wrap & case options"));
    wsShowBtn.textContent = pick("·⇥ 显示空白", "·⇥ Show WS");
    wsShowBtn.classList.toggle("active", showWhitespace);
    wsShowBtn.setAttribute("aria-pressed", String(showWhitespace));
    wrapBtn.textContent = pick("自动换行", "Wrap lines");
    wrapBtn.classList.toggle("active", wrapLines);
    wrapBtn.setAttribute("aria-pressed", String(wrapLines));
    icaseBtn.textContent = pick("忽略大小写", "Ignore case");
    icaseBtn.classList.toggle("active", ignoreCase);
    icaseBtn.setAttribute("aria-pressed", String(ignoreCase));
    moreDet.classList.toggle("has-active", showWhitespace || wrapLines || ignoreCase);

    syncElTip(prevBtn, pick("上一处差异 (Shift+F7)", "Previous diff (Shift+F7)"));
    prevBtn.setAttribute("aria-label", pick("上一处差异", "Previous diff"));
    syncElTip(nextBtn, pick("下一处差异 (F7)", "Next diff (F7)"));
    nextBtn.setAttribute("aria-label", pick("下一处差异", "Next diff"));

    syncMembersSelect();
    syncRootsSelect();
  }

  function renderFileList() {
    sideCount.textContent = listInFlight
      ? pick("正在扫描变更…", "Scanning changes…")
      : pick(`${files.length} 个变更文件`, `${files.length} changed file(s)`);
    sideTruncNote.hidden = listInFlight || !listTruncated;
    if (!listInFlight && listTruncated) {
      sideTruncNote.textContent = pick("变更文件超过上限，仅显示前 300 项", "File list truncated to first 300 entries");
    }
    branchBadge.hidden = listInFlight || !branch;
    branchBadge.textContent = !listInFlight && branch ? `⎇ ${branch}` : "";

    fileListEl.replaceChildren();
    if (listInFlight) {
      const loading = doc.createElement("div");
      loading.className = "atd-file-empty";
      loading.textContent = pick("正在加载变更文件列表…", "Loading changed files…");
      fileListEl.appendChild(loading);
      return;
    }
    if (!files.length) {
      const empty = doc.createElement("div");
      empty.className = "atd-file-empty";
      empty.textContent = listHasError
        ? pick("未能读取当前目录的变更列表", "Failed to load changed files")
        : isGit
          ? pick("当前工作树暂无未提交变更", "Working tree is clean")
          : pick("当前目录不是 Git 仓库", "Not a Git repository");
      fileListEl.appendChild(empty);
      return;
    }

    const boundListGen = listGen;
    const boundRoot = activeRoot;
    const frag = doc.createDocumentFragment();
    for (const f of files) {
      const active = selectedFile && selectedFile.path === f.path && (selectedFile.oldPath || "") === (f.oldPath || "");
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "atd-file-item" + (active ? " active" : "");
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(Boolean(active)));
      btn.dataset.atdPath = f.path;
      if (f.oldPath) btn.dataset.atdOldPath = f.oldPath;
      btn.dataset.atdStatus = f.status || "modified";

      const meta = STATUS_BADGES[f.status] || STATUS_BADGES.modified;
      const badge = doc.createElement("span");
      badge.className = `atd-status-badge ${meta.cls}`;
      badge.textContent = meta.code;
      badge.title = pick(meta.zh, meta.en);

      const { dir, base } = splitPathParts(f.path);
      const nameWrap = doc.createElement("span");
      nameWrap.className = "atd-file-names";
      const baseEl = doc.createElement("span");
      baseEl.className = "atd-file-base";
      baseEl.textContent = base;
      nameWrap.appendChild(baseEl);
      if (f.oldPath) {
        const sub = doc.createElement("span");
        sub.className = "atd-file-dir";
        sub.textContent = `${f.oldPath} → ${f.path}`;
        nameWrap.appendChild(sub);
      } else if (dir) {
        const sub = doc.createElement("span");
        sub.className = "atd-file-dir";
        sub.textContent = dir;
        nameWrap.appendChild(sub);
      }

      const fullTip = f.oldPath ? `${f.oldPath} → ${f.path} (${pick(meta.zh, meta.en)})` : `${f.path} (${pick(meta.zh, meta.en)})`;
      syncElTip(btn, fullTip);
      btn.append(badge, nameWrap);
      btn.onclick = () => {
        void selectFile(f, { expectedListGen: boundListGen, expectedRoot: boundRoot });
      };
      frag.appendChild(btn);
    }
    fileListEl.appendChild(frag);
  }

  function handleLineNumberClick(side, lineNo) {
    if (!selectedFile?.path || !activeFileData || !isOpen || listInFlight) return;
    const targetMember = memberSel.value || "";
    if (targetMember && !(getMembers?.() || []).some(m => String(m.name).trim() === targetMember)) {
      syncMembersSelect();
      showNotice(pick("成员范围已变化，请重新选择。", "Members changed. Choose a recipient again."));
      return;
    }
    const oldPath = activeFileData.oldPath || selectedFile.oldPath || "";
    const snippet = formatTalkLineComment({
      member: targetMember, path: selectedFile.path, oldPath, line: lineNo, side,
    });
    if (!snippet) return;
    const inserted = onInsertLineComment?.(snippet, {
      path: selectedFile.path,
      oldPath: oldPath || null,
      line: lineNo,
      side,
      member: targetMember,
      root: activeRoot,
      roomId: currentRoomId,
    });
    if (inserted === false) return;
    showNotice(pick(`已插入行评论引用：${snippet.trim()}（请确认后手动发送）`, `Inserted line comment: ${snippet.trim()} (not sent automatically)`));
  }

  function renderActiveDiff({ reuseDiff = false, preserveScroll = false } = {}) {
    if (!activeFileData || !selectedFile) return;
    destroyDiffCtrl();

    const filePath = activeFileData.path || selectedFile.path;
    const oldPath = activeFileData.oldPath || selectedFile.oldPath || "";
    filePathEl.textContent = oldPath ? `${oldPath} → ${filePath}` : filePath;
    syncElTip(filePathEl, filePathEl.textContent);

    const leftText = String(activeFileData.leftText ?? "");
    const rightText = String(activeFileData.rightText ?? "");
    const diff = (reuseDiff && activeDiff)
      ? activeDiff
      : computeUnifiedDiff(leftText, rightText, {
        wsRule,
        ignoreCase,
        highlightMode,
        preserveExactLines: true,
        contextLines: 0,
      });
    activeDiff = diff;
    const changes = diff.changes || [];
    if (!changes.length) activeChangeIdx = -1;
    else if (activeChangeIdx < 0 || activeChangeIdx >= changes.length) activeChangeIdx = 0;

    drawer.classList.toggle("diff-show-ws", showWhitespace);
    drawer.dataset.diffHl = highlightMode;
    drawer.dataset.diffWs = wsRule;

    // Stats (strictly honors truncated state — never claims identical when truncated!)
    statsEl.replaceChildren();
    if (diff.identical && !diff.truncated) {
      const eq = doc.createElement("span");
      eq.className = "atd-stat-eq";
      eq.textContent = pick("一致", "Same");
      statsEl.appendChild(eq);
    } else if (diff.truncated) {
      const tr = doc.createElement("span");
      tr.className = "atd-stat-trunc";
      tr.textContent = pick("仅比前缀(截断)", "Prefix only") + (diff.byteTruncated ? " · 1 MiB" : "") + (changes.length ? " · " + changes.length : "");
      syncElTip(tr, pick("差异行数过多，仅比较前缀行，结果不完整", "Truncated: only prefix compared; result incomplete"));
      statsEl.appendChild(tr);
    } else {
      const mk = (cls, txt) => {
        const s = doc.createElement("span");
        s.className = cls;
        s.textContent = txt;
        return s;
      };
      statsEl.append(
        mk("atd-stat-add", `+${diff.added}`),
        mk("atd-stat-del", `−${diff.deleted}`),
        mk("atd-stat-mod", `~${diff.modified}`),
      );
    }

    posEl.textContent = changes.length ? `${activeChangeIdx + 1} / ${changes.length}` : "0 / 0";
    prevBtn.disabled = !changes.length;
    nextBtn.disabled = !changes.length;

    const lLines = diff.leftLines || [];
    const rLines = diff.rightLines || [];
    const renderL = Math.min(lLines.length, diff.renderedLeftCount ?? lLines.length);
    const renderR = Math.min(rLines.length, diff.renderedRightCount ?? rLines.length);

    leftHeadEl.textContent = `${activeFileData.leftLabel || "HEAD"} · ${lLines.length} ${pick("行", "lines")}${activeFileData.leftMissing ? pick("（新增）", " (new)") : ""}`;
    rightHeadEl.textContent = `${activeFileData.rightLabel || pick("工作区", "Working Tree")} · ${rLines.length} ${pick("行", "lines")}${activeFileData.rightMissing ? pick("（已删）", " (deleted)") : ""} · ${pick("点击行号插评论", "Click line # to comment")}`;

    const leftLineMeta = new Map();
    const rightLineMeta = new Map();
    const leftHairlinesBefore = new Map();
    const rightHairlinesBefore = new Map();

    for (const ch of changes) {
      if (ch.kind === "insert" && ch.leftStart <= renderL) {
        if (!leftHairlinesBefore.has(ch.leftStart)) leftHairlinesBefore.set(ch.leftStart, []);
        leftHairlinesBefore.get(ch.leftStart).push(ch);
      }
      if (ch.kind === "delete" && ch.rightStart <= renderR) {
        if (!rightHairlinesBefore.has(ch.rightStart)) rightHairlinesBefore.set(ch.rightStart, []);
        rightHairlinesBefore.get(ch.rightStart).push(ch);
      }
      for (const r of ch.rows) {
        if (r.leftNo != null && r.leftNo - 1 < renderL) leftLineMeta.set(r.leftNo - 1, { change: ch, row: r });
        if (r.rightNo != null && r.rightNo - 1 < renderR) rightLineMeta.set(r.rightNo - 1, { change: ch, row: r });
      }
    }

    const split = doc.createElement("div");
    split.className = "atd-split" + (wrapLines ? " atd-wrap" : "");
    split.style.setProperty("--atd-left", `${leftPercent}%`);

    const leftScroll = doc.createElement("div");
    leftScroll.className = "atd-scroll atd-left";
    const leftContent = doc.createElement("div");
    leftContent.className = "atd-content";
    leftScroll.appendChild(leftContent);

    const gutter = doc.createElement("div");
    gutter.className = "atd-gutter";
    const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "atd-ribbons");
    svg.setAttribute("aria-hidden", "true");
    const divider = doc.createElement("div");
    divider.className = "atd-divider";
    divider.tabIndex = 0;
    divider.setAttribute("role", "separator");
    divider.setAttribute("aria-orientation", "vertical");
    divider.setAttribute("aria-label", pick("对比列宽", "Diff split ratio"));
    divider.setAttribute("aria-valuemin", "20");
    divider.setAttribute("aria-valuemax", "80");
    divider.setAttribute("aria-valuenow", String(Math.round(leftPercent)));
    gutter.append(svg, divider);

    const rightScroll = doc.createElement("div");
    rightScroll.className = "atd-scroll atd-right";
    const rightContent = doc.createElement("div");
    rightContent.className = "atd-content";
    rightScroll.appendChild(rightContent);

    const makeHairline = (ch, side) => {
      const hl = doc.createElement("div");
      hl.className = `atd-hairline ${ch.kind === "insert" ? "add" : "del"}`;
      hl.dataset.changeIndex = String(ch.index);
      hl.dataset.side = side;
      return hl;
    };

    const makeSideRow = (side, lineIdx, text, meta) => {
      const rowEl = doc.createElement("div");
      const r = meta?.row;
      const ch = meta?.change;
      const kindCls = r ? (r.kind === "mod" ? "mod" : r.kind === "del" ? "del" : r.kind === "add" ? "add" : "") : "";
      rowEl.className = `atd-row atd-row-${side === "left" ? "l" : "r"}${kindCls ? " " + kindCls : ""}${r?.wsOnly ? " atd-ws-only" : ""}`;
      rowEl.dataset.lineIndex = String(lineIdx);
      rowEl.dataset.side = side;
      if (ch) rowEl.dataset.changeIndex = String(ch.index);

      const lineNo = lineIdx + 1;
      const lnBtn = doc.createElement("button");
      lnBtn.type = "button";
      lnBtn.className = "atd-ln";
      lnBtn.dataset.side = side;
      lnBtn.dataset.line = String(lineNo);
      lnBtn.textContent = String(lineNo);
      const linePath = side === "left" ? "HEAD:" + (oldPath || filePath) : filePath;
      syncElTip(lnBtn, pick(`点击插入 ${linePath}:L${lineNo} 行评论（不自动发送）`, `Click to insert ${linePath}:L${lineNo} comment (does not send)`));
      lnBtn.onclick = (ev) => {
        ev.stopPropagation();
        handleLineNumberClick(side, lineNo);
      };

      const code = doc.createElement("span");
      code.className = "atd-code";
      let segs = null;
      if (r && r.kind === "mod") {
        const [lSegs, rSegs] = computeInlineSegments(r.leftText, r.rightText, {
          highlightMode,
          wsRule,
          ignoreCase,
        });
        segs = side === "left" ? lSegs : rSegs;
      }
      renderDiffLineContent(code, segs, text, doc, {
        showWhitespace,
        highlightClass: "atd-hl",
        wsOnly: Boolean(r?.wsOnly),
      });

      // Center-seam line numbers: Left [code, ln] | Ribbon | Right [ln, code]
      if (side === "left") rowEl.append(code, lnBtn);
      else rowEl.append(lnBtn, code);
      return rowEl;
    };

    const leftFrag = doc.createDocumentFragment();
    for (let i = 0; i <= renderL; i++) {
      const hls = leftHairlinesBefore.get(i);
      if (hls) for (const ch of hls) leftFrag.appendChild(makeHairline(ch, "left"));
      if (i < renderL) leftFrag.appendChild(makeSideRow("left", i, lLines[i], leftLineMeta.get(i)));
    }
    if (diff.truncated) {
      const tr = doc.createElement("div");
      tr.className = "atd-truncated";
      tr.textContent = pick(`差异行数过多，已截断仅显示前 ${renderL} / ${lLines.length} 行`, `Truncated: showing first ${renderL} of ${lLines.length} lines`);
      leftFrag.appendChild(tr);
    }
    leftContent.appendChild(leftFrag);

    const rightFrag = doc.createDocumentFragment();
    for (let j = 0; j <= renderR; j++) {
      const hls = rightHairlinesBefore.get(j);
      if (hls) for (const ch of hls) rightFrag.appendChild(makeHairline(ch, "right"));
      if (j < renderR) rightFrag.appendChild(makeSideRow("right", j, rLines[j], rightLineMeta.get(j)));
    }
    if (diff.truncated) {
      const tr = doc.createElement("div");
      tr.className = "atd-truncated";
      tr.textContent = pick(`差异行数过多，已截断仅显示前 ${renderR} / ${rLines.length} 行`, `Truncated: showing first ${renderR} of ${rLines.length} lines`);
      rightFrag.appendChild(tr);
    }
    rightContent.appendChild(rightFrag);

    split.append(leftScroll, gutter, rightScroll);
    diffBody.replaceChildren(split);

    // Index change elements for Hunk Ribbon & bidirectional piecewise-anchor sync scroll
    const leftChangeEls = new Map();
    const rightChangeEls = new Map();
    for (const el of leftContent.querySelectorAll("[data-change-index]")) {
      const ci = Number(el.dataset.changeIndex);
      if (!leftChangeEls.has(ci)) leftChangeEls.set(ci, []);
      leftChangeEls.get(ci).push(el);
    }
    for (const el of rightContent.querySelectorAll("[data-change-index]")) {
      const ci = Number(el.dataset.changeIndex);
      if (!rightChangeEls.has(ci)) rightChangeEls.set(ci, []);
      rightChangeEls.get(ci).push(el);
    }

    let syncModel = buildSyncScrollModel([], 0, 0);
    let curU = preserveScroll ? virtualU : 0;
    let syncing = false;
    let frame = 0;

    const measureInContent = (els, contentEl) => {
      if (!els?.length) return null;
      const base = contentEl.getBoundingClientRect();
      const scale = contentEl.offsetHeight && base.height ? base.height / contentEl.offsetHeight : 1;
      const f = els[0].getBoundingClientRect();
      const l = els[els.length - 1].getBoundingClientRect();
      return { top: (f.top - base.top) / scale, bot: (l.bottom - base.top) / scale };
    };

    const rebuildSync = () => {
      const maxL = Math.max(0, leftScroll.scrollHeight - leftScroll.clientHeight);
      const maxR = Math.max(0, rightScroll.scrollHeight - rightScroll.clientHeight);
      const rawAnchors = [];
      for (const ch of changes) {
        const lR = measureInContent(leftChangeEls.get(ch.index), leftContent);
        const rR = measureInContent(rightChangeEls.get(ch.index), rightContent);
        if (!lR || !rR) continue;
        rawAnchors.push({ yL: lR.top, yR: rR.top, kind: "equal" });
        rawAnchors.push({ yL: lR.bot, yR: rR.bot, kind: "change" });
      }
      syncModel = buildSyncScrollModel(rawAnchors, maxL, maxR);
      curU = Math.max(0, Math.min(syncModel.totalU, curU));
    };

    const applyU = (nextU) => {
      const pos = mapVirtualToSides(syncModel, nextU);
      curU = pos.u;
      virtualU = curU;
      syncing = true;
      leftScroll.scrollTop = pos.left;
      rightScroll.scrollTop = pos.right;
      requestAnimationFrame(() => { syncing = false; });
    };

    const redrawRibbons = () => {
      frame = 0;
      if (!split.isConnected) return;
      const boxRect = svg.getBoundingClientRect();
      if (!boxRect.width || !boxRect.height) return;
      svg.setAttribute("viewBox", `0 0 ${boxRect.width} ${boxRect.height}`);
      svg.setAttribute("preserveAspectRatio", "none");

      const frag = doc.createDocumentFragment();
      const activeCi = hoveredChange ?? activeChangeIdx;
      for (const ch of changes) {
        const lEls = leftChangeEls.get(ch.index);
        const rEls = rightChangeEls.get(ch.index);
        if (!lEls?.length || !rEls?.length) continue;
        const lf = lEls[0].getBoundingClientRect();
        const ll = lEls[lEls.length - 1].getBoundingClientRect();
        const rf = rEls[0].getBoundingClientRect();
        const rl = rEls[rEls.length - 1].getBoundingClientRect();
        const lTop = lf.top - boxRect.top;
        const lBot = ll.bottom - boxRect.top;
        const rTop = rf.top - boxRect.top;
        const rBot = rl.bottom - boxRect.top;
        if (Math.max(lBot, rBot) < -24 || Math.min(lTop, rTop) > boxRect.height + 24) continue;

        const path = doc.createElementNS(svg.namespaceURI, "path");
        path.setAttribute(
          "class",
          `atd-ribbon ${ch.kind}${ch.wsOnly ? " ws-only" : ""}${ch.index === activeCi ? " active" : ""}`,
        );
        path.dataset.changeIndex = String(ch.index);
        path.setAttribute("d", hunkRibbonPath(boxRect.width, lTop, lBot, rTop, rBot));
        path.addEventListener("pointerenter", () => { hoveredChange = ch.index; schedule(); });
        path.addEventListener("pointerleave", () => { if (hoveredChange === ch.index) hoveredChange = null; schedule(); });
        path.addEventListener("click", () => { activeChangeIdx = ch.index; markActiveChange(false); });
        frag.appendChild(path);
      }
      svg.replaceChildren(frag);
    };

    const schedule = () => { if (!frame) frame = requestAnimationFrame(redrawRibbons); };

    const onWheel = (e) => {
      if (e.ctrlKey || e.shiftKey) return;
      if (Math.abs(e.deltaY) < 0.01 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      if (syncModel.totalU <= 0) return;
      e.preventDefault();
      const scale = e.deltaMode === 1 ? 20 : e.deltaMode === 2 ? leftScroll.clientHeight : 1;
      applyU(curU + e.deltaY * scale);
      schedule();
    };

    const onScrollSide = (side, scroller) => () => {
      if (syncing) { schedule(); return; }
      const nextU = mapSideToVirtual(syncModel, side, scroller.scrollTop, curU);
      const pos = mapVirtualToSides(syncModel, nextU);
      curU = pos.u;
      virtualU = curU;
      syncing = true;
      if (side === "left") rightScroll.scrollTop = pos.right;
      else leftScroll.scrollTop = pos.left;
      requestAnimationFrame(() => { syncing = false; });
      schedule();
    };

    const onLeftScroll = onScrollSide("left", leftScroll);
    const onRightScroll = onScrollSide("right", rightScroll);
    leftScroll.addEventListener("wheel", onWheel, { passive: false });
    rightScroll.addEventListener("wheel", onWheel, { passive: false });
    leftScroll.addEventListener("scroll", onLeftScroll, { passive: true });
    rightScroll.addEventListener("scroll", onRightScroll, { passive: true });

    const setRatio = (ratio) => {
      leftPercent = Math.min(80, Math.max(20, ratio));
      split.style.setProperty("--atd-left", `${leftPercent}%`);
      divider.setAttribute("aria-valuenow", String(Math.round(leftPercent)));
      rebuildSync();
      schedule();
    };
    let drag = null;
    divider.onpointerdown = (e) => {
      if (e.button !== 0 || drag) return;
      drag = { id: e.pointerId, x: e.clientX, ratio: leftPercent, width: split.getBoundingClientRect().width || 1 };
      divider.setPointerCapture(e.pointerId);
      divider.classList.add("dragging");
      e.preventDefault();
    };
    divider.onpointermove = (e) => {
      if (drag?.id === e.pointerId) setRatio(drag.ratio + (100 * (e.clientX - drag.x)) / drag.width);
    };
    divider.onlostpointercapture = divider.onpointerup = divider.onpointercancel = (e) => {
      if (drag?.id !== e.pointerId) return;
      if (e.type === "pointercancel") setRatio(drag.ratio);
      divider.classList.remove("dragging");
      drag = null;
    };
    divider.ondblclick = () => setRatio(50);
    divider.onkeydown = (e) => {
      const next = { ArrowLeft: leftPercent - 2, ArrowRight: leftPercent + 2, Home: 20, End: 80 }[e.key];
      if (next == null) return;
      e.preventDefault();
      setRatio(next);
    };

    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => { rebuildSync(); schedule(); }) : null;
    if (ro) { ro.observe(split); ro.observe(svg); ro.observe(leftContent); ro.observe(rightContent); }

    diffCtrl = {
      schedule,
      rebuildSync,
      scrollToChange(ci) {
        const lEl = leftChangeEls.get(ci)?.[0];
        const rEl = rightChangeEls.get(ci)?.[0];
        if (!lEl && !rEl) return;
        rebuildSync();
        if (lEl) applyU(mapSideToVirtual(syncModel, "left", Math.max(0, lEl.offsetTop - leftScroll.clientHeight * 0.32), null));
        else if (rEl) applyU(mapSideToVirtual(syncModel, "right", Math.max(0, rEl.offsetTop - rightScroll.clientHeight * 0.32), null));
        schedule();
      },
      destroy() {
        ro?.disconnect();
        cancelAnimationFrame(frame);
        leftScroll.removeEventListener("wheel", onWheel);
        rightScroll.removeEventListener("wheel", onWheel);
        leftScroll.removeEventListener("scroll", onLeftScroll);
        rightScroll.removeEventListener("scroll", onRightScroll);
      },
    };

    rebuildSync();
    if (preserveScroll && curU > 0 && syncModel.totalU > 0) applyU(curU);
    markActiveChange(false);
    schedule();
  }

  function markActiveChange(shouldScroll = true) {
    for (const el of diffBody.querySelectorAll(".cur")) el.classList.remove("cur");
    const changes = activeDiff?.changes || [];
    if (!changes.length || activeChangeIdx < 0 || activeChangeIdx >= changes.length) {
      posEl.textContent = "0 / 0";
      return;
    }
    const ch = changes[activeChangeIdx];
    posEl.textContent = `${activeChangeIdx + 1} / ${changes.length}`;
    for (const el of diffBody.querySelectorAll(`[data-change-index="${ch.index}"]`)) {
      el.classList.add("cur");
    }
    if (shouldScroll) diffCtrl?.scrollToChange(ch.index);
    else diffCtrl?.schedule();
  }

  function navigateChange(dir) {
    const changes = activeDiff?.changes || [];
    if (!changes.length) return;
    activeChangeIdx = ((activeChangeIdx + dir) % changes.length + changes.length) % changes.length;
    markActiveChange(true);
  }

  async function selectFile(file, { expectedListGen = listGen, expectedRoot = activeRoot } = {}) {
    if (!file || !file.path) return;
    if (destroyed || !isOpen || listInFlight || listHasError) return;
    if (expectedListGen !== listGen || expectedRoot !== activeRoot) return;
    selectedFile = file;
    renderFileList();

    const gen = ++fileGen;
    const reqListGen = listGen;
    const reqRoomId = currentRoomId;
    const reqRoot = activeRoot;
    const isStale = () => (
      destroyed
      || !isOpen
      || listInFlight
      || listHasError
      || gen !== fileGen
      || reqListGen !== listGen
      || currentRoomId !== reqRoomId
      || activeRoot !== reqRoot
      || requestedRoot !== reqRoot
    );

    filePathEl.textContent = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
    syncElTip(filePathEl, filePathEl.textContent);
    // Immediately clear stale line numbers while loading the next file
    renderStateCard({
      stateKind: "loading",
      title: pick("正在加载文件差异…", "Loading file diff…"),
      detail: file.path,
    });

    try {
      const request = { op: "diffFile", roomId: reqRoomId, path: file.path };
      if (reqRoot) request.root = reqRoot;
      if (file.oldPath) request.oldPath = file.oldPath;
      const res = await invoke("agent_talk", { request });
      if (isStale()) return;

      if (res?.binary) {
        renderStateCard({
          stateKind: "binary",
          title: pick("二进制文件，无法按文本展示差异", "Binary file cannot be diffed as text"),
          detail: file.path,
        });
        return;
      }
      if (res?.tooLarge) {
        renderStateCard({
          stateKind: "tooLarge",
          title: pick("文件过大（超过 1 MB 只读上限）", "File too large (> 1 MB read-only limit)"),
          detail: file.path,
        });
        return;
      }
      activeFileData = res || { path: file.path, leftText: "", rightText: "" };
      renderActiveDiff({ reuseDiff: false, preserveScroll: false });
    } catch (err) {
      if (isStale()) return;
      const info = describeDiffError(err, { isEnglish: isEnglish() });
      renderStateCard({
        stateKind: "error",
        errorCode: info.code,
        title: info.title,
        detail: info.detail,
        showRetry: true,
        onRetry: () => { void selectFile(file, { expectedListGen: reqListGen, expectedRoot: reqRoot }); },
      });
    }
  }

  async function loadList({ keepSelection = true, rootOverride = undefined } = {}) {
    const prevSelected = keepSelection && selectedFile
      ? { path: selectedFile.path, oldPath: selectedFile.oldPath || "" }
      : null;
    const gen = ++listGen;
    fileGen++; // invalidate any in-flight diffFile request
    const reqRoomId = currentRoomId;
    const targetRoot = rootOverride !== undefined
      ? String(rootOverride || "")
      : String(requestedRoot || activeRoot || "");
    requestedRoot = targetRoot;
    listInFlight = true;
    listHasError = false;
    const isStale = () => (
      destroyed
      || !isOpen
      || gen !== listGen
      || currentRoomId !== reqRoomId
      || requestedRoot !== targetRoot
    );

    // Immediately clear stale file buttons, branch badge, and crumb so old items cannot be clicked while loading
    files = [];
    selectedFile = null;
    branch = "";
    listTruncated = false;
    filePathEl.textContent = "";
    syncElTip(filePathEl, "");
    renderFileList();
    syncRootsSelect();

    if (!reqRoomId) {
      listInFlight = false;
      activeRoot = "";
      requestedRoot = "";
      roots = [];
      isGit = false;
      renderFileList();
      syncRootsSelect();
      renderStateCard({
        stateKind: "empty",
        title: pick("请先选择或创建讨论室", "Select or create a Talk room first"),
        detail: pick("绑定项目目录后即可在此只读查看 Git 变更。", "Bind a project workspace to inspect Git changes read-only."),
      });
      return;
    }

    renderStateCard({
      stateKind: "loading",
      title: pick("正在扫描 Git 变更…", "Scanning Git changes…"),
      detail: targetRoot || pick("当前讨论室项目目录", "Active room project workspace"),
    });

    try {
      const request = { op: "diffList", roomId: reqRoomId };
      if (targetRoot) request.root = targetRoot;
      const res = await invoke("agent_talk", { request });
      if (isStale()) return;

      listInFlight = false;
      listHasError = false;
      isGit = Boolean(res?.git);
      activeRoot = String(res?.root || "");
      requestedRoot = activeRoot;
      branch = String(res?.branch || "");
      roots = Array.isArray(res?.roots) ? res.roots.map(String).filter(Boolean) : [];
      files = Array.isArray(res?.files) ? res.files : [];
      listTruncated = Boolean(res?.truncated);

      syncRootsSelect();
      renderFileList();

      if (!isGit) {
        fileGen++;
        selectedFile = null;
        filePathEl.textContent = "";
        renderStateCard({
          stateKind: "non-git",
          title: pick("当前目录未初始化 Git 仓库", "Not a Git repository"),
          detail: pick("仅支持只读查看已绑定 Git 工作树的变更，不会自动初始化或修改仓库。", "Read-only diff requires an existing Git repository; no repository will be created."),
        });
        return;
      }

      if (!files.length) {
        fileGen++;
        selectedFile = null;
        filePathEl.textContent = "";
        renderStateCard({
          stateKind: "clean",
          title: pick("当前工作树暂无变更", "Working tree is clean"),
          detail: branch ? pick(`分支 ${branch} 没有未提交改动。`, `No uncommitted changes on branch ${branch}.`) : "",
        });
        return;
      }

      const nextFile = prevSelected
        ? (files.find((f) => f.path === prevSelected.path && (f.oldPath || "") === prevSelected.oldPath) || files[0])
        : files[0];
      await selectFile(nextFile, { expectedListGen: gen, expectedRoot: activeRoot });
    } catch (err) {
      if (isStale()) return;
      listInFlight = false;
      listHasError = true;
      fileGen++; // invalidate any in-flight diffFile on list failure
      files = [];
      selectedFile = null;
      branch = "";
      filePathEl.textContent = "";
      syncRootsSelect();
      renderFileList();
      const info = describeDiffError(err, { isEnglish: isEnglish() });
      renderStateCard({
        stateKind: "error",
        errorCode: info.code,
        title: info.title,
        detail: info.detail,
        showRetry: true,
        onRetry: () => { void loadList({ keepSelection: false, rootOverride: targetRoot }); },
      });
    }
  }

  // Event bindings
  rootSel.onchange = () => {
    const nextRoot = rootSel.value;
    if (nextRoot === requestedRoot && !listInFlight && !listHasError) return;
    selectedFile = null;
    void loadList({ keepSelection: false, rootOverride: nextRoot });
  };
  memberSel.onchange = () => {
    memberChoiceMode = "explicit";
    selectedMember = memberSel.value;
    syncMembersSelect();
  };
  wsSel.onchange = () => {
    wsRule = normalizeWsRule({ wsRule: wsSel.value });
    syncToolbarLabels();
    if (activeFileData) renderActiveDiff({ reuseDiff: false, preserveScroll: true });
  };
  hlSel.onchange = () => {
    highlightMode = normalizeHighlightMode(hlSel.value);
    syncToolbarLabels();
    // Highlight granularity MUST NOT alter diff count / changes!
    if (activeFileData) renderActiveDiff({ reuseDiff: true, preserveScroll: true });
  };
  wsShowBtn.onclick = () => {
    showWhitespace = !showWhitespace;
    syncToolbarLabels();
    if (activeFileData) renderActiveDiff({ reuseDiff: true, preserveScroll: true });
  };
  wrapBtn.onclick = () => {
    wrapLines = !wrapLines;
    syncToolbarLabels();
    if (activeFileData) renderActiveDiff({ reuseDiff: true, preserveScroll: true });
  };
  icaseBtn.onclick = () => {
    ignoreCase = !ignoreCase;
    syncToolbarLabels();
    if (activeFileData) renderActiveDiff({ reuseDiff: false, preserveScroll: true });
  };
  moreDet.addEventListener("toggle", () => {
    if (!moreDet.open) return;
    positionViewportOverlay(morePanel, moreSum, { preferredAlign: "end", gap: 4, margin: 8 });
  });
  refreshBtn.onclick = () => { void loadList({ keepSelection: true }); };
  closeBtn.onclick = () => close();
  prevBtn.onclick = () => navigateChange(-1);
  nextBtn.onclick = () => navigateChange(1);

  const onKeyDown = (e) => {
    if (destroyed || !isOpen || e.defaultPrevented || !drawer.getClientRects().length ||
        drawer.closest("[hidden], [inert]") || doc.querySelector("dialog[open]")) return;
    if (e.key === "Escape") {
      if (moreDet.open) {
        e.preventDefault();
        moreDet.open = false;
        return;
      }
      e.preventDefault();
      close();
      return;
    }
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (e.key === "F7" || e.key === "F8") {
      e.preventDefault();
      navigateChange(e.shiftKey ? -1 : 1);
    }
  };
  const onPointerDown = (e) => {
    if (moreDet.open && !moreDet.contains(e.target)) moreDet.open = false;
  };
  doc.addEventListener("keydown", onKeyDown);
  doc.addEventListener("pointerdown", onPointerDown);

  const offLang = typeof window !== "undefined" ? window.kdockOnLang?.(() => {
    if (destroyed) return;
    syncToolbarLabels();
    if (isOpen) {
      renderFileList();
      if (activeFileData) renderActiveDiff({ reuseDiff: true, preserveScroll: true });
    }
  }) : null;

  function open({ roomId = undefined, root = undefined } = {}) {
    if (destroyed) return Promise.resolve();
    const nextRoom = roomId !== undefined ? String(roomId || "") : String(getRoomId?.() || currentRoomId || "");
    if (nextRoom !== currentRoomId) {
      currentRoomId = nextRoom;
      activeRoot = "";
      requestedRoot = "";
      listInFlight = false;
      listHasError = false;
      roots = [];
      branch = "";
      files = [];
      selectedFile = null;
      memberChoiceMode = "auto";
      selectedMember = "";
      clearDiffStage();
    }
    isOpen = true;
    drawer.hidden = false;
    syncToolbarLabels();
    return loadList({ keepSelection: true, rootOverride: root });
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    listInFlight = false;
    listHasError = false;
    listGen++;
    fileGen++;
    moreDet.open = false;
    clearDiffStage();
    showNotice("");
    drawer.hidden = true;
  }

  function setRoom(roomId) {
    const nextRoom = String(roomId || "");
    if (nextRoom === currentRoomId) {
      syncMembersSelect();
      return;
    }
    currentRoomId = nextRoom;
    listGen++;
    fileGen++;
    activeRoot = "";
    requestedRoot = "";
    listInFlight = false;
    listHasError = false;
    roots = [];
    branch = "";
    files = [];
    listTruncated = false;
    selectedFile = null;
    memberChoiceMode = "auto";
    selectedMember = "";
    filePathEl.textContent = "";
    syncElTip(filePathEl, "");
    branchBadge.hidden = true;
    branchBadge.textContent = "";
    clearDiffStage();
    renderFileList();
    showNotice("");
    syncToolbarLabels();
    if (isOpen) void loadList({ keepSelection: false, rootOverride: "" });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    isOpen = false;
    listGen++;
    fileGen++;
    clearTimeout(statusNoticeTimer);
    destroyDiffCtrl();
    doc.removeEventListener("keydown", onKeyDown);
    doc.removeEventListener("pointerdown", onPointerDown);
    if (typeof offLang === "function") offLang();
    drawer.remove();
  }

  syncToolbarLabels();

  return {
    open,
    close,
    setRoom,
    refresh: () => (isOpen ? loadList({ keepSelection: true }) : Promise.resolve()),
    selectFile: (file) => (isOpen ? selectFile(file) : Promise.resolve()),
    isOpen: () => isOpen,
    getState: () => ({
      isOpen,
      roomId: currentRoomId,
      root: activeRoot,
      requestedRoot,
      roots: roots.slice(),
      branch,
      isGit,
      listInFlight,
      listHasError,
      files: files.slice(),
      selectedPath: selectedFile?.path || "",
      selectedMember,
      memberChoiceMode,
      wsRule,
      highlightMode,
      changeCount: activeDiff?.changes?.length ?? 0,
      truncated: Boolean(activeDiff?.truncated),
    }),
    destroy,
  };
}
