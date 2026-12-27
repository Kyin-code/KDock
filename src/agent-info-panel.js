/**
 * Lazy-loaded Agent Info Panel, Context Breakdown, Single-Currency Billing (#42),
 * Model Fingerprint / Manifest Match status, and Settings -> Tools manager.
 *
 * Kept out of the initial bundle so the initial entry chunk stays comfortably
 * under the 645 kB budget while centralizing all Agent billing & diagnostics.
 */

export const AG_PRICE_FLASH = {
  currency: "USD",
  peak_enabled: false,
  peak_hit: 0.006, peak_miss: 0.30, peak_out: 1.20,
  offpeak_hit: 0.003, offpeak_miss: 0.15, offpeak_out: 0.60,
};

export const AG_PRICE_V4_PRO = {
  currency: "USD",
  peak_enabled: false,
  peak_hit: 0.044, peak_miss: 1.32, peak_out: 3.96,
  offpeak_hit: 0.022, offpeak_miss: 0.66, offpeak_out: 1.98,
};

export const AG_PRICE_FIXED = {
  currency: "CNY",
  peak_enabled: false,
  peak_hit: 0.5, peak_miss: 2, peak_out: 8,
  offpeak_hit: 0.5, offpeak_miss: 2, offpeak_out: 8,
};

const AG_PEAK_WINDOWS = "09:00–12:00 / 14:00–18:00";

export function agPriceFallback(model) {
  const m = String(model || "").toLowerCase();
  if (/deepseek-v4-pro/.test(m)) return { ...AG_PRICE_V4_PRO };
  if (/deepseek/.test(m)) return { ...AG_PRICE_FLASH };
  return { ...AG_PRICE_FIXED };
}

export function agEffectivePricing(prov) {
  const saved = prov && prov.pricing;
  if (saved && Object.keys(saved).length) {
    return {
      currency: String(saved.currency || "CNY").toUpperCase(),
      peak_enabled: !!saved.peak_enabled,
      peak_hit: Number(saved.peak_hit) || 0,
      peak_miss: Number(saved.peak_miss) || 0,
      peak_out: Number(saved.peak_out) || 0,
      offpeak_hit: Number(saved.offpeak_hit) || 0,
      offpeak_miss: Number(saved.offpeak_miss) || 0,
      offpeak_out: Number(saved.offpeak_out) || 0,
    };
  }
  return agPriceFallback(prov && prov.model);
}

export function costBreakdownLines(summary, meta, english = false) {
  const rows = summary ? (Array.isArray(summary.breakdown) ? summary.breakdown : []) :
    Object.entries(meta?.cost_total || {}).map(([currency, amount]) => ({ currency, amount }));
  const subtotals = new Map();
  for (const row of rows) {
    const cur = String(row?.currency || "").trim().toUpperCase(), amount = Number(row?.amount);
    if (cur && Number.isFinite(amount) && amount > 0) subtotals.set(cur, (subtotals.get(cur) || 0) + amount);
  }
  const lines = Array.from(subtotals, ([cur, amount]) => cur + " · " + formatMoneyAmount(amount, cur));
  const target = String(summary?.displayCurrency || "").toUpperCase();
  if (target && [...subtotals.keys()].some(cur => cur !== target)) {
    lines.push(english ? "Multiply foreign subtotals by the configured rate to " + target + "."
      : "外币小计乘以设定汇率，折算为 " + target + "。");
    if (summary.hasUnconverted || summary.displayComplete === false) {
      lines.push(english ? "Amounts without a rate are excluded." : "缺少汇率的金额未计入合计。");
    }
  }
  return lines;
}

export function formatMoneyAmount(amount, currency) {
  const cur = String(currency || "CNY").toUpperCase();
  const sym = cur === "USD" ? "$" : cur === "CNY" ? "¥" : `${cur} `;
  const n = Number(amount);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n === 0) return sym + "0.00";
  if (n < 0.01) return sym + n.toFixed(4);
  if (n < 1) return sym + n.toFixed(3);
  return sym + n.toFixed(2);
}

/**
 * #42 Single-currency cost formatter.
 *
 * Guarantees:
 * - Never joins two currencies with " / " (e.g. never "¥0.082 / $0.08").
 * - Never fabricates "¥0" when pricing is missing (`displayAmount == null` or `unmatched`).
 * - Clearly distinguishes unpriced (`未定价` / `Unpriced`), unconverted (`暂无法换算` / `Unconverted`),
 *   partial conversion (`(含未换算)` / `(partial)`), and zero-usage idle (`—`).
 */
export function formatSingleCurrencyCost(summary, {
  isEnglish = false,
  meta = null,
  prov = null,
  peakStatus = null,
  hasUsage = false,
} = {}) {
  const t = (zh, enText) => (isEnglish ? enText : zh);
  const pricing = agEffectivePricing(prov);
  const peakActive = Boolean(pricing.peak_enabled && peakStatus);
  const peakClass = peakActive ? (peakStatus.peak ? "peak" : "offpeak") : "";
  const peakHint = peakActive
    ? `${t("北京时间", "Beijing time")} ${AG_PEAK_WINDOWS}；${t("周末与法定节假日为谷价", "Weekends & public holidays use off-peak rates")}`
    : "";

  const totalTokens = Number(meta?.total_prompt || 0) + Number(meta?.total_completion || 0);
  const usedAny = Boolean(hasUsage || totalTokens > 0);

  if (summary && typeof summary === "object") {
    const cur = summary.displayCurrency ? String(summary.displayCurrency).toUpperCase() : "";
    const rawAmt = summary.displayAmount;
    const amt = rawAmt == null ? null : Number(rawAmt);
    const complete = summary.displayComplete !== false;
    const hasUnconverted = Boolean(summary.hasUnconverted);
    const matchStatus = String(summary.matchStatus || "").toLowerCase();
    const breakdown = Array.isArray(summary.breakdown) ? summary.breakdown : [];
    const positiveRows = breakdown.filter((r) => r && Number(r.amount) > 0 && r.currency);

    if (amt != null && Number.isFinite(amt) && cur) {
      if (amt === 0 && !usedAny && !positiveRows.length && !hasUnconverted) {
        return { text: "—", title: "", currency: cur, amount: 0, partial: false, unpriced: false, unconverted: false, pillClass: "" };
      }
      if (amt === 0 && matchStatus === "unmatched" && !positiveRows.length) {
        return {
          text: t("未定价", "Unpriced"),
          title: t("当前模型未在定价清单中匹配，无法估算费用", "Model not matched in pricing manifest"),
          currency: null, amount: null, partial: false, unpriced: true, unconverted: false, pillClass: "",
        };
      }
      const formatted = formatMoneyAmount(amt, cur);
      const partial = !complete || hasUnconverted;
      const suffix = partial ? t("（含未换算）", " (partial)") : "";
      const titleParts = [];
      if (partial) {
        titleParts.push(t(
          `目标币种 ${cur}；部分币种未配置汇率，当前仅统计已换算部分`,
          `Target currency ${cur}; some currencies lack an exchange rate, showing converted portion only`,
        ));
      } else {
        titleParts.push(t(`计费币种：${cur}`, `Display currency: ${cur}`));
      }
      if (peakHint) titleParts.push(peakHint);
      return {
        text: `${formatted}${suffix}`,
        title: titleParts.join(" · "),
        currency: cur,
        amount: amt,
        partial,
        unpriced: false,
        unconverted: hasUnconverted,
        pillClass: peakClass,
      };
    }

    if (hasUnconverted) {
      return {
        text: t("暂无法换算", "Unconverted"),
        title: cur
          ? t(`缺少换算到 ${cur} 的汇率，暂不混合展示`, `Missing exchange rate to ${cur}; mixed currencies withheld`)
          : t("缺少目标币种汇率，暂不混合展示", "Missing conversion rate; mixed currencies withheld"),
        currency: null, amount: null, partial: true, unpriced: false, unconverted: true, pillClass: "",
      };
    }
    if (matchStatus === "unmatched" && usedAny) {
      return {
        text: t("未定价", "Unpriced"),
        title: t("当前模型未匹配定价清单，未展示伪造 0 元", "Model unmatched in pricing manifest"),
        currency: null, amount: null, partial: false, unpriced: true, unconverted: false, pillClass: "",
      };
    }
    return { text: "—", title: "", currency: cur || null, amount: null, partial: false, unpriced: false, unconverted: false, pillClass: "" };
  }

  // Legacy fallback before backend `agent_model_summary` responds:
  // pick ONE preferred currency only, NEVER join multiple currencies with " / ".
  const stored = (meta && meta.cost_total && typeof meta.cost_total === "object") ? meta.cost_total : {};
  const entries = Object.entries(stored)
    .map(([c, v]) => [String(c || "").toUpperCase(), Number(v)])
    .filter(([c, v]) => c && Number.isFinite(v) && v > 0);
  if (!entries.length) {
    return { text: "—", title: "", currency: null, amount: null, partial: false, unpriced: false, unconverted: false, pillClass: "" };
  }
  const preferredCur = String(pricing.currency || "CNY").toUpperCase();
  const primary = entries.find(([c]) => c === preferredCur) || entries[0];
  const hasOtherCurrencies = entries.length > 1;
  const text = formatMoneyAmount(primary[1], primary[0]) + (hasOtherCurrencies ? t("（含未换算）", " (partial)") : "");
  const title = hasOtherCurrencies
    ? t("存在其他未换算币种，已仅展示主币种避免混显", "Other currencies not converted; showing primary currency only")
    : peakHint;
  return {
    text,
    title,
    currency: primary[0],
    amount: primary[1],
    partial: hasOtherCurrencies,
    unpriced: false,
    unconverted: hasOtherCurrencies,
    pillClass: peakClass,
  };
}

/**
 * Format model fingerprint + manifest match source (#42).
 */
export function formatFingerprintSummary(summary, meta, prov, { isEnglish = false } = {}) {
  const t = (zh, enText) => (isEnglish ? enText : zh);
  const matchMap = {
    exact: t("精确匹配", "Exact"),
    wildcard: t("通配匹配", "Wildcard"),
    family: t("家族匹配", "Family"),
    unmatched: t("未命中清单", "Unmatched"),
  };
  const matchStatus = String(summary?.matchStatus || "").toLowerCase();
  const badgeText = matchMap[matchStatus] || "";
  const manifestVersion = Number(summary?.manifestVersion || 0);
  const summaryFp = String(summary?.fingerprint || "").trim();
  const metaFp = (prov && meta && meta.model_fingerprint &&
    (!meta.fingerprint_provider || meta.fingerprint_provider === prov.id))
    ? String(meta.model_fingerprint).trim()
    : "";
  const fp = summaryFp || metaFp;

  const titleParts = [];
  if (summary?.modelId) titleParts.push(String(summary.modelId));
  if (badgeText) {
    titleParts.push(manifestVersion > 0 ? `${badgeText} · manifest v${manifestVersion}` : badgeText);
  }
  if (meta?.fingerprint_family) {
    titleParts.push(
      `${meta.fingerprint_family}${meta.fingerprint_family_source ? ` (${meta.fingerprint_family_source})` : ""}`,
    );
  }
  if (meta?.fingerprint_model && meta.fingerprint_model !== summary?.modelId) titleParts.push(meta.fingerprint_model);
  if (meta?.fingerprint_system) titleParts.push(meta.fingerprint_system);

  if (!fp) {
    return {
      text: badgeText ? `${t("未采样", "Not sampled")} · ${badgeText}` : t("未采样", "Not sampled"),
      title: titleParts.join(" · "),
      matchStatus,
      badgeText,
      manifestVersion,
    };
  }
  return {
    text: badgeText ? `${fp} · ${badgeText}` : fp,
    title: titleParts.join(" · "),
    matchStatus,
    badgeText,
    manifestVersion,
  };
}

/**
 * Canonical `sid+pid` cache key for Agent info panel snapshots.
 */
export function makeSummaryKey(sessionId, providerId = "") {
  const sid = String(sessionId || "");
  if (!sid) return "";
  const pid = String(providerId || "");
  return pid ? `${sid}::${pid}` : sid;
}

/**
 * Merge a streaming `agent://usage` payload into the active session+provider model summary.
 * Strictly binds to `sid+pid` so neither another session (A->B) nor another provider (P->Q)
 * can ever leak breakdown, fingerprint, or manifest match fields.
 */
export function mergeUsageSummary(prevSummary, prevSummaryFor, sessionId, payload, providerId = "") {
  if (!sessionId || !payload || payload.session !== sessionId) {
    return { summary: prevSummary, summaryFor: prevSummaryFor, changed: false };
  }
  const payloadPid = String(payload.provider_id ?? payload.providerId ?? payload.provider ?? "");
  const activePid = String(providerId || "");
  if (payloadPid && activePid && payloadPid !== activePid) {
    return { summary: prevSummary, summaryFor: prevSummaryFor, changed: false };
  }
  const hasBillingFields =
    "displayCurrency" in payload ||
    "displayAmount" in payload ||
    "matchStatus" in payload ||
    "fingerprint" in payload;
  if (!hasBillingFields) {
    return { summary: prevSummary, summaryFor: prevSummaryFor, changed: false };
  }
  const targetKey = makeSummaryKey(sessionId, activePid || payloadPid);
  const base = prevSummaryFor === targetKey && prevSummary && typeof prevSummary === "object"
    ? prevSummary
    : null;
  const next = {
    ...(base || {}),
    displayCurrency: "displayCurrency" in payload ? (payload.displayCurrency ?? null) : (base?.displayCurrency ?? null),
    displayAmount: "displayAmount" in payload ? (payload.displayAmount ?? null) : (base?.displayAmount ?? null),
    displayComplete: "displayComplete" in payload ? payload.displayComplete !== false : (base?.displayComplete !== false),
    hasUnconverted: "hasUnconverted" in payload ? Boolean(payload.hasUnconverted) : Boolean(base?.hasUnconverted),
    breakdown: Array.isArray(payload.breakdown) ? payload.breakdown : (base?.breakdown || []),
    manifestVersion: payload.manifestVersion ?? base?.manifestVersion ?? 0,
    matchStatus: payload.matchStatus ?? base?.matchStatus ?? "",
    modelId: payload.modelId ?? base?.modelId ?? "",
    fingerprint: payload.fingerprint ?? base?.fingerprint ?? "",
  };
  return { summary: next, summaryFor: targetKey, changed: true };
}

const agK = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + "K" : String(n || 0));

import { createFingerprintPanel } from "./agent-fingerprint-panel.js";

export function createAgentInfoPanel(deps) {
  let renderRegistry;
  const {
    invoke,
    toast,
    en,
    escapeHtml,
    getMeta,
    getCfg,
    getLang,
    getSpeed,
    fmtTps,
    reasoningName,
    reasoningOptions = [],
    reasoningNames = {},
    trName = (s) => String(s || ""),
    useProvider,
    loadConfig,
    ensurePresets,
    mdEnsure,
    mdRenderPick,
    mdAddModel,
    mdSetQuery,
    dlgOpen,
    dlgSave,
    readFile,
    writeTextFile,
    agConfirm,
    langWalk,
    getSkills,
    reloadSkills,
    openSession,
    loadToolDescriptions,
  } = deps;

  const agEl = (id) => document.getElementById(id);

  let agGit = null;
  let agGitFor = "";
  const agBalanceCache = new Map(); // providerId -> { text, at }
  let agBalanceSeq = 0;
  let agPricingStatus = null;
  let agPricingAt = 0;
  let agBreak = null;
  let agBreakFor = "";
  let agBreakRequest = 0;
  let agModelSummary = null;
  let agModelSummaryFor = "";
  let agModelSummaryClearedKey = "";
  let agModelSummarySeq = 0;

  const resolveActiveProviderId = (agMeta, agCfg) =>
    (agMeta && agMeta.provider_id) || (agCfg && agCfg.activeId) || "";

  const currentSnapshot = () => {
    const agMeta = getMeta();
    const agCfg = getCfg();
    const sid = agMeta?.id || "";
    const pid = resolveActiveProviderId(agMeta, agCfg);
    return { agMeta, agCfg, sid, pid, key: makeSummaryKey(sid, pid) };
  };

  function invalidateSnapshot() {
    const { key } = currentSnapshot();
    agModelSummary = null;
    agModelSummaryFor = "";
    agModelSummaryClearedKey = key;
    agModelSummarySeq++;
    agBreak = null;
    agBreakFor = "";
    agBreakRequest++;
    renderInfo();
    renderBreakdown();
  }

  let agToolRows = [];
  let agToolsState = "idle";
  let agToolsErr = "";
  let agToolsReqSeq = 0;

  function renderInfo() {
    const box = agEl("ag-info");
    if (!box) return;
    const isEnglish = getLang() === "en";
    const { agMeta, agCfg, pid: activePid, key: activeKey } = currentSnapshot();
    const agSpeed = getSpeed() || {};
    const providers = (agCfg && agCfg.providers) || [];
    const prov = providers.find((p) => p.id === activePid) || providers[0] || null;
    const ctxWin = (prov && prov.context_window) || 0;
    const budget = Math.max(4096, ctxWin - ((prov && (prov.max_output_tokens ?? prov.reserve_output)) || 32768));
    const used = (agMeta && agMeta.last_tokens) || 0;
    const pct = budget > 0 ? Math.min(100, Math.round((used / budget) * 100)) : 0;
    const inTok = (agMeta && agMeta.total_prompt) || 0;
    const outTok = (agMeta && agMeta.total_completion) || 0;
    const hit = (agMeta && agMeta.total_cache_hit) || 0;
    const miss = (agMeta && agMeta.total_cache_miss) || 0;
    const hitRate = hit + miss > 0 ? Math.round((hit / (hit + miss)) * 1000) / 10 : 0;

    const activeSummary = (activeKey && agModelSummaryFor === activeKey) ? agModelSummary : null;
    // When switching sessions (A->B) or providers (P->Q), suppress stale meta cost/fingerprint
    // fallback until fresh data for the active `sid+pid` arrives, so hanging/failed RPCs never
    // leave P/A values behind.
    const clearedForActive = !activeSummary && Boolean(activeKey) && agModelSummaryClearedKey === activeKey;
    const sanitizedMeta = clearedForActive && agMeta
      ? {
          ...agMeta,
          cost_total: null,
          model_fingerprint: "",
          fingerprint_provider: "",
          fingerprint_family: "",
          fingerprint_model: "",
          fingerprint_system: "",
        }
      : agMeta;
    const costInfo = formatSingleCurrencyCost(activeSummary, {
      isEnglish,
      meta: sanitizedMeta,
      prov,
      peakStatus: agPricingStatus,
      hasUsage: clearedForActive ? false : inTok + outTok > 0,
    });
    const fpInfo = formatFingerprintSummary(activeSummary, sanitizedMeta, prov, { isEnglish });

    const reasonEffort = (agMeta && agMeta.reasoning_effort) || (prov && prov.reasoning_effort) || "";
    const reasonText = reasonEffort
      ? en(reasoningName(reasonEffort) || reasonEffort)
      : en("模型默认");

    const details = costBreakdownLines(activeSummary, sanitizedMeta, isEnglish);
    const expanded = box.querySelector(".ag-cost-details")?.open;
    const costHtml = costInfo.pillClass
      ? `<span class="costpill ${costInfo.pillClass}" title="${escapeHtml(costInfo.title || "")}">${escapeHtml(costInfo.text)}</span>`
      : `<span title="${escapeHtml(costInfo.title || "")}">${escapeHtml(costInfo.text)}</span>`;

    const ws = (agMeta && agMeta.workspace) || (agCfg && agCfg.workspace) || "";
    const wsShort = ws ? ws.replace(/[\\/]+$/, "").split(/[\\/]/).pop() : en("（默认）");

    const row = (k, v, cls) => `<div class="row"><span class="k">${en(k)}</span><span class="v ${cls || ""}">${v}</span></div>`;
    const git = agGitFor === ws ? agGit : null;
    let gitLine;
    if (!git) gitLine = `<span class="sub">${en("读取中…")}</span>`;
    else if (!git.repo) gitLine = `<span class="sub">${en("不是 git 仓库")}</span>`;
    else {
      const cls = git.dirty > 0 ? "warn" : "ok";
      gitLine =
        `<span class="v ${cls}" title="${escapeHtml(git.path || "")}">${escapeHtml(git.branch || "?")}` +
        (git.dirty ? ` · ${git.dirty} ${en("处改动")}` : en(" · 干净")) +
        (git.head ? ` · ${escapeHtml(git.head)}` : "") +
        `</span>`;
    }

    const activeId = agCfg && agCfg.activeId;
    const sp = agSpeed[activeId] || agSpeed[(prov && prov.id) || ""];
    const speedRow = (!sp || !(sp.last > 0))
      ? row("出字速度", "—")
      : row("出字速度", `${fmtTps(sp.last)} ${en("最近")} · ${fmtTps(sp.avg)} ${en("平均")}`, "ok");

    if (fpInfo.badgeText) {
      fpInfo.text = fpInfo.text.replace(fpInfo.badgeText, (isEnglish ? "Pricing · " : "计价 · ") + fpInfo.badgeText);
    }
    if (box.parentElement) {
      renderRegistry ||= createFingerprintPanel(deps);
      renderRegistry(box,activeKey,sanitizedMeta,activePid);
    }
    const fpCls = fpInfo.matchStatus === "unmatched" ? "warn" : "";

    const activeBalance = activePid ? (agBalanceCache.get(activePid)?.text || "") : "";

    box.innerHTML =
      row("上下文", `${agK(used)} / ${agK(budget)}（${pct}%）`, pct >= 90 ? "bad" : pct >= 70 ? "warn" : "") +
      `<div class="bar${pct >= 70 ? " hot" : ""}"><i style="width:${pct}%"></i></div>` +
      (pct >= 70 && agMeta
        ? `<div class="aginfo-compact-row"><button type="button" id="ag-info-compact" class="btn tiny aginfo-compact">${en("压缩上下文")}</button></div>`
        : "") +
      row("工作区", `<span title="${escapeHtml(ws)}">${escapeHtml(wsShort)}</span>`) +
      `<button type="button" class="row dock-git-link"><span class="k">Git</span>${gitLine}</button>` +
      `<div class="sep"></div>` +
      row("Token", `${en("输入")} ${agK(inTok)} / ${en("输出")} ${agK(outTok)}`) +
      row("思考强度", escapeHtml(reasonText)) +
      row("缓存命中", hit + miss > 0 ? `${hitRate}%（${agK(hit)} / ${agK(hit + miss)}）` : "—", hitRate >= 50 ? "ok" : "") +
      row("模型指纹", `<span title="${escapeHtml(fpInfo.title || "")}">${escapeHtml(fpInfo.text)}</span>`, fpCls) +
      speedRow +
      row("花费", costHtml, costInfo.unpriced || costInfo.unconverted ? "warn" : "") +
      (activeBalance ? row("余额", escapeHtml(activeBalance), "") : "");

    if (details.length) {
      const fold = document.createElement("details");
      fold.className = "ag-cost-details sub";
      fold.open = !!expanded;
      const label = document.createElement("summary");
      label.textContent = isEnglish ? "Original currencies" : "原币明细";
      fold.append(label);
      for (const line of details) {
        const item = document.createElement("div");
        item.textContent = line;
        fold.append(item);
      }
      box.append(fold);
    }
    const infoCompact = box.querySelector("#ag-info-compact");
    if (infoCompact) {
      infoCompact.onclick = async () => {
        const meta = getMeta();
        if (!meta) return;
        const targetSid = meta.id;
        infoCompact.disabled = true;
        const r = await invoke("agent_compact", { sessionId: targetSid }).catch((e) => ({ note: String(e) }));
        toast(r.note || en("完成"));
        if (getMeta()?.id === targetSid) await openSession(targetSid);
      };
    }
  }

  async function refreshModelSummary() {
    const { sid, key } = currentSnapshot();
    if (!sid) {
      agModelSummary = null;
      agModelSummaryFor = "";
      agModelSummaryClearedKey = "";
      agModelSummarySeq++;
      renderInfo();
      return;
    }
    if (agModelSummaryFor !== key) {
      agModelSummary = null;
      agModelSummaryFor = "";
      agModelSummaryClearedKey = key;
      renderInfo();
    }
    const seq = ++agModelSummarySeq;
    try {
      const res = await invoke("agent_model_summary", { sessionId: sid });
      if (seq !== agModelSummarySeq || currentSnapshot().key !== key) return;
      if (res && typeof res === "object") {
        agModelSummary = res;
        agModelSummaryFor = key;
        agModelSummaryClearedKey = "";
      } else {
        agModelSummary = null;
        agModelSummaryFor = "";
        agModelSummaryClearedKey = key;
      }
    } catch (_) {
      if (seq !== agModelSummarySeq || currentSnapshot().key !== key) return;
      agModelSummary = null;
      agModelSummaryFor = "";
      agModelSummaryClearedKey = key;
    }
    renderInfo();
  }

  function onUsageEvent(payload) {
    const { sid, pid } = currentSnapshot();
    if (!sid || !payload || payload.session !== sid) return;
    const merged = mergeUsageSummary(agModelSummary, agModelSummaryFor, sid, payload, pid);
    if (merged.changed) {
      // Newer usage invalidates any older in-flight agent_model_summary response.
      agModelSummarySeq++;
      agModelSummary = merged.summary;
      agModelSummaryFor = merged.summaryFor;
      agModelSummaryClearedKey = "";
    }
    renderInfo();
  }

  async function refreshGit() {
    const agMeta = getMeta();
    const agCfg = getCfg();
    const ws = (agMeta && agMeta.workspace) || (agCfg && agCfg.workspace) || "";
    if (!ws) { agGit = { repo: false }; agGitFor = ""; renderInfo(); return; }
    let info;
    try {
      info = await invoke("workspace_git", { path: ws });
    } catch (e) {
      info = { repo: false, error: String(e) };
    }
    const curWs = (getMeta()?.workspace) || (getCfg()?.workspace) || "";
    if (ws !== curWs) return;
    agGit = info;
    agGitFor = ws;
    renderInfo();
  }

  async function refreshPricing(force) {
    if (!force && agPricingStatus && Date.now() - agPricingAt < 20000) {
      renderInfo();
      return;
    }
    try {
      const year = new Date().getFullYear();
      agPricingStatus = await invoke("agent_pricing_calendar", { years: [year] });
      agPricingAt = Date.now();
    } catch (_) {
      agPricingStatus = agPricingStatus || null;
    }
    renderInfo();
  }

  function renderBreakdown() {
    const box = agEl("ag-ctx");
    if (!box) return;
    const { key } = currentSnapshot();
    const b = (key && agBreakFor === key) ? agBreak : null;
    if (!b) { box.innerHTML = `<div class="sub">${en("读取中…")}</div>`; return; }
    const items = [
      ["system", "系统提示", "#8b98a8"],
      ["tools", "工具定义", "#4f8cff"],
      ["summary", "摘要", "#b388ff"],
      ["user", "用户消息", "#3ddc97"],
      ["assistant", "助手回复", "#ffc857"],
      ["tool", "内置工具结果", "#ff6b6b"],
      ["mcpTool", "MCP 工具结果", "#d977ff"],
    ];
    const total = Math.max(1, (b.used || 0) + (b.free || 0));
    const bar = items
      .map(([k, n, c]) => `<i style="width:${((b[k] || 0) / total) * 100}%;background:${c}" title="${en(n)}"></i>`)
      .join("");
    const legend = items
      .map(([k, n, c]) => {
        const v = b[k] || 0;
        const pct = (v / total) * 100;
        return `<div class="r"><span class="dot" style="background:${c}"></span><span class="n">${en(n)}</span>` +
          `<span class="v">${agK(v)} · ${pct < 1 ? pct.toFixed(1) : pct.toFixed(0)}%</span></div>`;
      })
      .join("");
    const freePct = ((b.free || 0) / total) * 100;
    box.innerHTML =
      `<div class="agctx-bar">${bar}<i style="width:${freePct}%;background:var(--surface-3)" title="${en("剩余可用")}"></i></div>` +
      `<div class="agctx-legend">${legend}` +
      `<div class="r"><span class="dot" style="background:var(--surface-3)"></span><span class="n">${en("剩余可用")}</span>` +
      `<span class="v">${agK(b.free || 0)} · ${freePct.toFixed(0)}%</span></div></div>` +
      `<div class="sub">${en("其中指导文件")} ${agK(b.systemGuidance || 0)} · ${en("技能索引")} ${agK(b.systemSkills || 0)}</div>` +
      (b.dropped
        ? `<div class="sub">${en("已被摘要压掉")}: ${agK(b.dropped)} tokens · ${b.coveredEvents} ${en("条旧事件；原文仍在会话文件里，可用 history_search 回查")}</div>`
        : "") +
      (b.calibrated
        ? `<div class="sub">${en("本机粗估")} ${agK(b.estimated || b.used)} · ${en("模型上报")} ${agK(b.lastPromptTokens)} · ${en("校准")} ×${Number(b.estimateScale || 1).toFixed(2)} · ${en("窗口预算")} ${agK(b.budget)}</div>`
        : `<div class="sub">${en("本机估算")} ${agK(b.used)} · ${en("窗口预算")} ${agK(b.budget)}</div>`);
  }

  async function refreshBreakdown() {
    const request = ++agBreakRequest;
    const { sid, key } = currentSnapshot();
    if (!sid) {
      agBreak = null;
      agBreakFor = "";
      renderBreakdown();
      return;
    }
    if (agBreakFor !== key) {
      agBreak = null;
      agBreakFor = "";
      renderBreakdown();
    }
    try {
      const next = await invoke("agent_context_breakdown", { sessionId: sid });
      if (request !== agBreakRequest || currentSnapshot().key !== key) return;
      if (next && typeof next === "object") {
        agBreak = next;
        agBreakFor = key;
      } else {
        agBreak = null;
        agBreakFor = "";
      }
    } catch (_) {
      if (request !== agBreakRequest || currentSnapshot().key !== key) return;
      agBreak = null;
      agBreakFor = "";
    }
    renderBreakdown();
  }

  async function refreshBalance(force) {
    const agCfg = getCfg();
    const agMeta = getMeta();
    const sid = agMeta?.id || "";
    const id = resolveActiveProviderId(agMeta, agCfg);
    if (!id) { renderInfo(); return; }
    const cached = agBalanceCache.get(id);
    if (!force && cached && Date.now() - cached.at < 60000) {
      renderInfo();
      return;
    }
    if (force) {
      agBalanceCache.delete(id);
      renderInfo();
    }
    const seq = ++agBalanceSeq;
    let text;
    try {
      const b = await invoke("agent_provider_balance", { id });
      text = !b.supported
        ? en("该厂商没有余额接口")
        : ((b.infos || []).map((i) => `${i.currency} ${i.total}`).join(" · ") || "—");
    } catch (_) {
      text = en("查询失败");
    }
    if (seq !== agBalanceSeq) return;
    if (getMeta()?.id !== sid || resolveActiveProviderId(getMeta(), getCfg()) !== id) return;
    agBalanceCache.set(id, { text, at: Date.now() });
    renderInfo();
  }

  async function renderToolsPage(forceReload = false) {
    const box = agEl("set-tool-list");
    if (!box || (!forceReload && box.closest(".setpane")?.hidden)) return;
    const descriptions = await loadToolDescriptions();
    const filterInput = agEl("set-tool-filter");
    const sum = agEl("set-tool-sum");
    if (forceReload || agToolsState === "idle") {
      const req = ++agToolsReqSeq;
      agToolsState = "loading";
      agToolsErr = "";
      if (filterInput) filterInput.disabled = true;
      if (sum) sum.textContent = en("加载中…");
      box.innerHTML = `<div class="provempty"><b>${escapeHtml(en("正在加载工具列表…"))}</b></div>`;
      try {
        const res = await invoke("agent_tools_list");
        if (req !== agToolsReqSeq) return;
        agToolRows = Array.isArray(res) ? res : [];
        agToolsState = "ready";
      } catch (e) {
        if (req !== agToolsReqSeq) return;
        agToolRows = [];
        agToolsState = "error";
        agToolsErr = String(e && e.message ? e.message : e);
      } finally {
        if (req === agToolsReqSeq && filterInput) filterInput.disabled = false;
      }
    }
    box.innerHTML = "";
    if (agToolsState === "loading") {
      box.innerHTML = `<div class="provempty"><b>${escapeHtml(en("正在加载工具列表…"))}</b></div>`;
      return;
    }
    if (agToolsState === "error") {
      if (sum) sum.textContent = en("加载失败");
      const empty = document.createElement("div");
      empty.className = "provempty";
      const title = document.createElement("b");
      title.textContent = en("读取工具列表失败");
      const desc = document.createElement("span");
      desc.textContent = agToolsErr;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "btn small primary";
      retry.textContent = en("重试");
      retry.onclick = () => void renderToolsPage(true);
      empty.append(title, desc, retry);
      box.appendChild(empty);
      return;
    }
    const kw = ((filterInput || {}).value || "").trim().toLowerCase();
    const rows = agToolRows.filter((t) => !kw || [t.name, t.description, descriptions[t.name]].join(" ").toLowerCase().includes(kw));
    let onBytes = 0;
    for (const t of agToolRows) if (t.enabled) onBytes += t.bytes || 0;
    if (sum) sum.textContent = `${agToolRows.filter((x) => x.enabled).length}/${agToolRows.length} · ${(onBytes / 1024).toFixed(1)} KB`;
    if (!agToolRows.length) {
      const empty = document.createElement("div");
      empty.className = "provempty";
      const title = document.createElement("b");
      title.textContent = en("暂无可用工具");
      const desc = document.createElement("span");
      desc.textContent = en("当前未发现已注册的 Agent 工具，可点击刷新重新读取。");
      const refresh = document.createElement("button");
      refresh.type = "button";
      refresh.className = "btn small";
      refresh.textContent = en("刷新");
      refresh.onclick = () => void renderToolsPage(true);
      empty.append(title, desc, refresh);
      box.appendChild(empty);
      return;
    }
    if (!rows.length) {
      const empty = document.createElement("div");
      empty.className = "provempty";
      const title = document.createElement("b");
      title.textContent = en("没有匹配的工具");
      const desc = document.createElement("span");
      desc.textContent = en("尝试调整关键词或清除当前搜索条件。");
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "btn small";
      clearBtn.textContent = en("清除筛选");
      clearBtn.onclick = () => {
        if (filterInput) filterInput.value = "";
        void renderToolsPage(false);
      };
      empty.append(title, desc, clearBtn);
      box.appendChild(empty);
      return;
    }
    const order = ["通信", "工作区与执行", "设备与固件", "安卓调试", "仪器与固件分析", "屏幕与图像", "中控编排", "技能与环境", "界面与上下文", "其他"];
    const groups = new Map();
    for (const t of rows) {
      const cat = t.category || "其他";
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat).push(t);
    }
    const bulk = async (cat, on) => {
      try {
        const r = await invoke("agent_tools_bulk_set", { category: cat, on });
        toast(String((r && r.note) || ""));
        void renderToolsPage(true);
      } catch (e) { toast(String(e)); }
    };
    for (const cat of [...order, ...groups.keys()].filter((v, i, a) => a.indexOf(v) === i)) {
      const items = groups.get(cat);
      if (!items || !items.length) continue;
      const head = document.createElement("div");
      head.className = "trow toolgrouphead";
      const title = document.createElement("span");
      title.className = "cardtitle";
      title.textContent = en(cat);
      const state = document.createElement("span");
      state.className = "lb";
      state.textContent = `${items.filter((x) => x.enabled).length}/${items.length}`;
      const grow = document.createElement("span"); grow.className = "grow";
      const allOn = document.createElement("button"); allOn.className = "btn small"; allOn.textContent = en("全开");
      allOn.onclick = () => bulk(cat, true);
      const allOff = document.createElement("button"); allOff.className = "btn small"; allOff.textContent = en("全关");
      allOff.onclick = () => bulk(cat, false);
      head.append(title, state, grow, allOn, allOff);
      box.appendChild(head);
      for (const t of items) {
        const row = document.createElement("div");
        row.className = "row" + (t.enabled ? "" : " off") + (t.core ? " core" : "");
        const nm = document.createElement("span");
        nm.className = "nm"; nm.textContent = t.name;
        const tag = document.createElement("span");
        tag.className = "tag";
        tag.textContent = (t.host ? en("界面") + " · " : "") + (t.danger ? en("需批准") + " · " : "") + ((t.bytes || 0) / 1024).toFixed(1) + " KB";
        row.title = descriptions[t.name] || t.description || "";
        const sw = document.createElement("input");
        sw.type = "checkbox"; sw.className = "sw"; sw.checked = !!t.enabled;
        sw.disabled = !!t.core;
        if (t.core) row.title += "\n" + en("基本工具，不可关闭");
        sw.onchange = async () => {
          try {
            const r = await invoke("agent_tool_set", { name: t.name, on: sw.checked });
            toast(String((r && r.note) || ""));
            void renderToolsPage(true);
          } catch (e) { toast(String(e)); sw.checked = !sw.checked; }
        };
        row.append(nm, tag, sw);
        box.appendChild(row);
      }
    }
  }

  async function loadTools() {
    const descriptions = await loadToolDescriptions();
    const agTools = await invoke("agent_tools").catch(() => []);
    const box = agEl("ag-tool-list");
    if (!box) return;
    box.innerHTML = "";
    for (const t of agTools) {
      const row = document.createElement("div");
      row.className = "row";
      const nm = document.createElement("span");
      nm.className = "nm"; nm.textContent = t.name;
      const tag = document.createElement("span");
      tag.className = "tag"; tag.textContent = en(t.host ? "界面" : "本机");
      row.title = descriptions[t.name] || t.description;
      row.append(nm, tag);
      box.appendChild(row);
    }
  }

  let agNewProfile = false;
  let provBound = false;
  let agProvTest = {};

  const recommendedEfforts = (model, knownReasoning) => {
    if (knownReasoning) return ["low", "medium", "high"];
    return /(?:reason|thinking|deepseek|glm|kimi|qwen3|o[134](?:-|$)|gpt-5)/i.test(String(model || ""))
      ? ["low", "medium", "high"]
      : [];
  };

  function onNewTab() {
    return ["new", "catalog"].some((name) => {
      const p = document.querySelector(`.provtab[data-provtab-pane="${name}"]`);
      return !!p && !p.hidden;
    });
  }

  function onProviderForm() {
    const form = agEl("ag-prov-step-form");
    return !!form && !form.hidden;
  }

  function showProviderPicker() {
    agNewProfile = false;
    if (agEl("ag-prov-step-pick")) agEl("ag-prov-step-pick").hidden = false;
    if (agEl("ag-prov-step-form")) agEl("ag-prov-step-form").hidden = true;
    if (agEl("ag-prov-new-title")) agEl("ag-prov-new-title").textContent = en("添加模型");
    if (agEl("ag-prov-new-sub")) agEl("ag-prov-new-sub").textContent = en("选择来源，再填写连接信息");
    if (agEl("ag-prov-step")) agEl("ag-prov-step").textContent = "1 / 2";
  }

  function provTab(name) {
    if (name === "use") agNewProfile = false;
    const tabName = name === "catalog" ? "new" : name;
    document.querySelectorAll("#ag-prov-tabs .segtab").forEach((b) =>
      b.classList.toggle("active", b.dataset.provtab === tabName));
    document.querySelectorAll(".provtab").forEach((p) => { p.hidden = p.dataset.provtabPane !== name; });
    if (name === "catalog") mdEnsure?.(false);
    if (name === "new") ensurePresets?.();
    if (getLang() === "en") langWalk?.();
  }

  function beginProviderAdd() {
    showProviderPicker();
    provTab("new");
  }

  function formNum(id, fallback) {
    const el = agEl(id);
    if (!el || el.value === "") return fallback;
    const n = Number(el.value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  }

  function pricingFromForm() {
    const fallback = agPriceFallback(agEl("ag-p-model") ? agEl("ag-p-model").value : "");
    return {
      currency: agEl("ag-p-price-cur") ? agEl("ag-p-price-cur").value : fallback.currency,
      peak_enabled: !!(agEl("ag-p-peak-enabled") && agEl("ag-p-peak-enabled").checked),
      peak_hit: formNum("ag-p-peak-hit", fallback.peak_hit),
      peak_miss: formNum("ag-p-peak-miss", fallback.peak_miss),
      peak_out: formNum("ag-p-peak-out", fallback.peak_out),
      offpeak_hit: formNum("ag-p-offpeak-hit", fallback.offpeak_hit),
      offpeak_miss: formNum("ag-p-offpeak-miss", fallback.offpeak_miss),
      offpeak_out: formNum("ag-p-offpeak-out", fallback.offpeak_out),
    };
  }

  function fillPricingForm(pricing) {
    const p = pricing || AG_PRICE_FIXED;
    if (agEl("ag-p-price-cur")) agEl("ag-p-price-cur").value = String(p.currency || "CNY").toUpperCase();
    if (agEl("ag-p-peak-enabled")) agEl("ag-p-peak-enabled").checked = !!p.peak_enabled;
    if (agEl("ag-p-peak-hit")) agEl("ag-p-peak-hit").value = p.peak_hit;
    if (agEl("ag-p-peak-miss")) agEl("ag-p-peak-miss").value = p.peak_miss;
    if (agEl("ag-p-peak-out")) agEl("ag-p-peak-out").value = p.peak_out;
    if (agEl("ag-p-offpeak-hit")) agEl("ag-p-offpeak-hit").value = p.offpeak_hit;
    if (agEl("ag-p-offpeak-miss")) agEl("ag-p-offpeak-miss").value = p.offpeak_miss;
    if (agEl("ag-p-offpeak-out")) agEl("ag-p-offpeak-out").value = p.offpeak_out;
  }

  function tokenLimits() {
    const rawContext = Number(agEl("ag-p-ctx")?.value);
    const rawOutput = Number(agEl("ag-p-res")?.value);
    const context = Math.max(
      8192,
      Math.min(10_000_000, Number.isFinite(rawContext) && rawContext > 0 ? Math.floor(rawContext) : 128000),
    );
    const requestedOutput =
      Number.isFinite(rawOutput) && rawOutput > 0 ? Math.floor(rawOutput) : 32768;
    const maxAllowed = Math.max(1024, Math.min(65536, context - 4096));
    const maxOutput = Math.max(1024, Math.min(maxAllowed, requestedOutput));
    return { context, maxAllowed, maxOutput };
  }

  function syncTokenLimitBounds(normalize) {
    const ctx = agEl("ag-p-ctx");
    const out = agEl("ag-p-res");
    if (!ctx || !out) return tokenLimits();
    const limits = tokenLimits();
    out.max = String(limits.maxAllowed);
    if (normalize) {
      ctx.value = String(limits.context);
      out.value = String(limits.maxOutput);
    }
    return limits;
  }

  function readTemp() {
    const raw = String((agEl("ag-p-temp") && agEl("ag-p-temp").value) ?? "").trim();
    if (raw === "") return 0.2;
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0.2;
  }

  // Preserve fields that this version of the editor cannot represent unless
  // the user explicitly changes the list or the default.
  let originalReasoning = null;
  let modesEdited = false;
  let defaultEdited = false;
  function reasoningFields(id) {
    const previous = originalReasoning?.id === id ? originalReasoning : null;
    const modes = selectedReasoningEfforts();
    const selected = agEl("ag-p-reasoning")?.value || "";
    return {
      reasoning_efforts: previous && !modesEdited ? previous.reasoning_efforts : modes,
      reasoning_effort: previous && !modesEdited && !defaultEdited ? previous.reasoning_effort : selected,
    };
  }

  function selectedReasoningEfforts() {
    return [...document.querySelectorAll("#ag-p-reasoning-modes input:checked")]
      .map((el) => el.value)
      .filter(Boolean);
  }

  function updateAdvancedSummary() {
    const out = agEl("ag-prov-advanced-summary");
    if (!out) return;
    const efforts = selectedReasoningEfforts();
    const selected = agEl("ag-p-reasoning") ? agEl("ag-p-reasoning").value : "";
    const cur = agEl("ag-p-price-cur") ? agEl("ag-p-price-cur").value : "USD";
    const peak = !!(agEl("ag-p-peak-enabled") && agEl("ag-p-peak-enabled").checked);
    if (getLang() === "en") {
      out.textContent = `${efforts.length ? `${efforts.length} efforts` : "No reasoning"}${selected ? ` · ${en(reasoningName(selected))}` : ""} · ${cur}${peak ? " · peak/off-peak" : ""}`;
    } else {
      out.textContent = `${efforts.length ? `${efforts.length} 档思考` : "未启用思考"}${selected ? ` · 默认${reasoningName(selected)}` : ""} · ${cur}${peak ? " · 峰谷计费" : ""}`;
    }
  }

  function syncReasoningDefaultOptions(selected) {
    const sel = agEl("ag-p-reasoning");
    const modes = selectedReasoningEfforts();
    if (!sel) return;
    const want = selected == null ? sel.value : selected;
    sel.innerHTML = '<option value="">跟随模型默认</option>';
    for (const mode of modes) {
      const o = document.createElement("option");
      o.value = mode;
      o.textContent = en(reasoningName(mode) || mode);
      sel.appendChild(o);
    }
    sel.value = modes.includes(want) ? want : "";
    updateAdvancedSummary();
  }

  function setReasoningModes(modes, selected, original = null) {
    originalReasoning = original;
    modesEdited = defaultEdited = false;
    const box = agEl("ag-p-reasoning-modes");
    if (!box) return;
    const chosen = new Set((modes || []).filter((v) => reasoningNames[v]));
    box.innerHTML = "";
    for (const [value, label] of reasoningOptions) {
      const lb = document.createElement("label");
      lb.className = "effortchip";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = value;
      cb.checked = chosen.has(value);
      cb.onchange = () => {
        modesEdited = true;
        syncReasoningDefaultOptions(null);
        updateAdvancedSummary();
      };
      lb.append(cb, document.createTextNode(en(label)));
      box.appendChild(lb);
    }
    syncReasoningDefaultOptions(selected || "");
  }

  function initReasoningModes() {
    const box = agEl("ag-p-reasoning-modes");
    if (!box || box.dataset.ready) return;
    box.dataset.ready = "1";
    setReasoningModes([], "");
  }

  function clearModelPicker() {
    const pick = agEl("ag-model-pick");
    if (pick) {
      pick.innerHTML = "";
      pick.hidden = true;
    }
    if (agEl("ag-model-list")) agEl("ag-model-list").innerHTML = "";
  }

  function setModelOptions(list) {
    const dl = agEl("ag-model-list");
    const pick = agEl("ag-model-pick");
    const models = [...new Set((list || []).map((x) => String(x)).filter(Boolean))];
    if (dl) {
      dl.innerHTML = "";
      for (const m of models) {
        const o = document.createElement("option");
        o.value = m;
        dl.appendChild(o);
      }
    }
    if (!pick) return;
    pick.innerHTML = "";
    if (!models.length) {
      pick.hidden = true;
      return;
    }
    const ph = document.createElement("option");
    ph.value = "";
    ph.textContent = en("选择模型…");
    pick.appendChild(ph);
    for (const m of models) {
      const o = document.createElement("option");
      o.value = m;
      o.textContent = m;
      pick.appendChild(o);
    }
    const cur = (agEl("ag-p-model") && agEl("ag-p-model").value || "").trim();
    if (models.includes(cur)) pick.value = cur;
    pick.hidden = false;
  }

  function formProvider() {
    const limits = tokenLimits();
    return {
      id: (agEl("ag-p-id").value || "probe").trim(),
      name: (agEl("ag-p-name").value || "probe").trim(),
      kind: agEl("ag-p-kind") ? agEl("ag-p-kind").value : "openai",
      endpoint: agEl("ag-p-endpoint").value.trim(),
      model: agEl("ag-p-model").value.trim(),
      api_key_ref: (agEl("ag-p-id").value || "").trim(),
      temperature: readTemp(),
      reasoning_efforts: selectedReasoningEfforts(),
      reasoning_effort: agEl("ag-p-reasoning") ? agEl("ag-p-reasoning").value : "",
      context_window: limits.context,
      max_output_tokens: limits.maxOutput,
      max_messages: 40,
      supports_tools: agEl("ag-p-tools").checked,
      supports_stream: agEl("ag-p-stream").checked,
      supports_vision: agEl("ag-p-vision").checked,
      pricing: pricingFromForm(),
    };
  }

  function formKey() {
    const k = (agEl("ag-p-key").value || "").trim();
    return k ? k : null;
  }

  function pickPreset(p) {
    if (!p) return;
    agNewProfile = true;
    if (agEl("ag-p-id")) {
      agEl("ag-p-id").readOnly = false;
      agEl("ag-p-id").title = "";
    }
    clearModelPicker();
    agEl("ag-p-vision").checked = !!p.supports_vision;
    agEl("ag-p-id").value = p.id;
    agEl("ag-p-name").value = p.name;
    agEl("ag-p-endpoint").value = p.endpoint;
    agEl("ag-p-model").value = p.model;
    agEl("ag-p-ctx").value = p.ctx;
    syncTokenLimitBounds(true);
    const efforts = recommendedEfforts(p.model, false);
    setReasoningModes(efforts, efforts.includes("medium") ? "medium" : "");
    fillPricingForm(agPriceFallback(p.model));
    if (agEl("ag-p-peak-enabled")) agEl("ag-p-peak-enabled").checked = /deepseek/i.test(p.model);
    if (agEl("ag-p-kind")) agEl("ag-p-kind").value = p.kind || "openai";
    updateAdvancedSummary();
    const picked = agEl("ag-prov-selected-preset");
    if (picked) {
      picked.textContent = "";
      const mark = document.createElement("span");
      mark.className = "provselected-mark";
      mark.textContent = (p.name.match(/[A-Za-z\u4e00-\u9fff]/) || ["M"])[0].toUpperCase();
      const copy = document.createElement("span");
      copy.className = "provselected-copy";
      const name = document.createElement("strong");
      name.textContent = en(p.name);
      const note = document.createElement("small");
      note.textContent = en(p.note || "");
      copy.append(name, note);
      picked.append(mark, copy);
    }
    if (agEl("ag-prov-step-pick")) agEl("ag-prov-step-pick").hidden = true;
    if (agEl("ag-prov-step-form")) agEl("ag-prov-step-form").hidden = false;
    if (agEl("ag-prov-new-title")) agEl("ag-prov-new-title").textContent = en("添加模型") + " · " + en(p.name);
    if (agEl("ag-prov-new-sub")) agEl("ag-prov-new-sub").textContent = en("补全 API Key，确认参数后保存");
    if (agEl("ag-prov-step")) agEl("ag-prov-step").textContent = "2 / 2";
    agEl("ag-p-key").focus();
  }

  function provToEdit(p) {
    if (agEl("ag-p-id")) {
      agEl("ag-p-id").readOnly = true;
      agEl("ag-p-id").title = en("编辑已有模型时内部 ID 不可修改");
    }
    if (agEl("ag-prov-new-title")) agEl("ag-prov-new-title").textContent = en("编辑：") + trName(p.name || p.id);
    if (agEl("ag-prov-new-sub")) agEl("ag-prov-new-sub").textContent = en("修改连接、模型和能力参数");
    if (agEl("ag-prov-step")) agEl("ag-prov-step").textContent = en("编辑");
    if (agEl("ag-prov-step-pick")) agEl("ag-prov-step-pick").hidden = true;
    if (agEl("ag-prov-step-form")) agEl("ag-prov-step-form").hidden = false;
    const picked = agEl("ag-prov-selected-preset");
    if (picked) {
      picked.textContent = "";
      const mark = document.createElement("span");
      mark.className = "provselected-mark";
      mark.textContent = (p.name.match(/[A-Za-z\u4e00-\u9fff]/) || ["M"])[0].toUpperCase();
      const copy = document.createElement("span");
      copy.className = "provselected-copy";
      const name = document.createElement("strong");
      name.textContent = trName(p.name || p.id);
      const note = document.createElement("small");
      note.textContent = `${p.model} · ${p.endpoint}`;
      copy.append(name, note);
      picked.append(mark, copy);
    }
    provTab("new");
  }

  function fillProvider(id) {
    const agCfg = getCfg();
    const p = agCfg && agCfg.providers.find((x) => x.id === id);
    if (!p) return;
    clearModelPicker();
    agEl("ag-p-id").value = p.id;
    agEl("ag-p-name").value = p.name;
    agEl("ag-p-endpoint").value = p.endpoint;
    if (agEl("ag-p-kind")) agEl("ag-p-kind").value = p.kind || "openai";
    agEl("ag-p-model").value = p.model;
    agEl("ag-p-key").value = "";
    agEl("ag-p-key").placeholder = en((agCfg.secrets || []).includes(p.api_key_ref) ? "已在密钥库里（留空=不改）" : "粘贴 API Key");
    agEl("ag-p-ctx").value = p.context_window;
    agEl("ag-p-res").value = p.max_output_tokens ?? p.reserve_output ?? 32768;
    syncTokenLimitBounds(false);
    agEl("ag-p-temp").value = p.temperature;
    setReasoningModes(p.reasoning_efforts || [], p.reasoning_effort || "", p);
    agEl("ag-p-tools").checked = !!p.supports_tools;
    agEl("ag-p-stream").checked = !!p.supports_stream;
    agEl("ag-p-vision").checked = !!p.supports_vision;
    fillPricingForm(agEffectivePricing(p));
    updateAdvancedSummary();
  }

  async function saveProvider() {
    let id = agEl("ag-p-id").value.trim();
    if (!id) {
      const nm = agEl("ag-p-name").value.trim();
      id = (nm || "provider").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "provider";
      agEl("ag-p-id").value = id;
    }
    if (!agEl("ag-p-endpoint").value.trim()) return toast("地址（endpoint）不能空");
    if (!agEl("ag-p-model").value.trim()) return toast("模型名不能空");
    syncTokenLimitBounds(true);
    const limits = tokenLimits();
    const provider = {
      id,
      name: agEl("ag-p-name").value.trim() || id,
      kind: agEl("ag-p-kind") ? agEl("ag-p-kind").value : "openai",
      endpoint: agEl("ag-p-endpoint").value.trim(),
      model: agEl("ag-p-model").value.trim(),
      api_key_ref: id,
      temperature: readTemp(),
      ...reasoningFields(id),
      context_window: limits.context,
      max_output_tokens: limits.maxOutput,
      max_messages: 40,
      supports_tools: agEl("ag-p-tools").checked,
      supports_stream: agEl("ag-p-stream").checked,
      supports_vision: agEl("ag-p-vision").checked,
      pricing: pricingFromForm(),
    };
    try {
      await invoke("agent_provider_save", { provider, makeActive: true });
      const key = agEl("ag-p-key").value.trim();
      if (key) await invoke("agent_secret_set", { name: id, value: key });
      agNewProfile = false;
      toast("已保存");
      await loadConfig?.();
      provTab("use");
    } catch (e) { toast(String(e)); }
  }

  function updateProviderSummary() {
    const agCfg = getCfg();
    const id = (agCfg && agCfg.activeId) || "";
    const p = ((agCfg && agCfg.providers) || []).find((x) => x.id === id) || null;
    const name = agEl("ag-provider-name");
    const meta = agEl("ag-provider-meta");
    if (name) name.textContent = p ? trName(p.name || p.id) : en("尚未选择");
    if (meta) {
      meta.textContent = p
        ? `${p.model} · ${(p.kind || "openai") === "anthropic" ? "Anthropic" : "OpenAI"} · ${p.endpoint}`
        : en("添加一个模型后即可开始对话");
      meta.title = meta.textContent;
    }
  }

  function provRow(p, secrets) {
    const agCfg = getCfg();
    const row = document.createElement("div");
    const active = !!(agCfg && agCfg.activeId === p.id);
    row.className = "provrow" + (active ? " active" : "");
    row.setAttribute("role", "button");
    row.tabIndex = 0;
    const main = document.createElement("div");
    main.className = "provmain";
    const title = document.createElement("div");
    title.className = "provtitle";
    const nm = document.createElement("span");
    nm.className = "nm";
    nm.textContent = trName(p.name || p.id);
    nm.title = active ? en("当前在用") : en("点一下切到它");
    const kind = document.createElement("span");
    const isAnth = (p.kind || "openai") === "anthropic";
    kind.className = "kind" + (isAnth ? " anthropic" : "");
    kind.textContent = isAnth ? "Anthropic" : "OpenAI";
    kind.title = isAnth ? "Anthropic /v1/messages" : en("OpenAI 兼容 /chat/completions");
    title.append(nm, kind);
    const activePill = document.createElement("span");
    activePill.className = "provactive" + (active ? "" : " off");
    activePill.textContent = active ? en("当前在用") : en("点击使用");
    title.appendChild(activePill);
    const meta = document.createElement("span");
    meta.className = "provmeta";
    const hasKey = secrets.includes(p.api_key_ref || p.id);
    const reasoning = reasoningName(p.reasoning_effort);
    const tested = agProvTest[p.id];
    const testTxt = tested ? ` · ${tested.ok ? "✓" : "✕"} ${tested.text}` : "";
    meta.textContent = `${p.model}${reasoning ? " · " + en(reasoning) : ""} · ${p.endpoint}${hasKey ? "" : " · " + en("⚠ 没密钥")}${testTxt}`;
    meta.title = meta.textContent;
    main.append(title, meta);
    const mk = (label, tip, fn) => {
      const b = document.createElement("button");
      b.className = "btn small provact"; b.textContent = label; b.title = tip;
      b.onclick = (e) => { e.stopPropagation(); fn(); };
      return b;
    };
    const actions = document.createElement("div");
    actions.className = "provrow-actions";
    actions.appendChild(mk("⚡", en("测试"), async () => {
      try {
        const res = await invoke("agent_ping_provider", { id: p.id });
        agProvTest[p.id] = { ok: true, text: String(res || "OK").slice(0, 60) };
        toast(res);
      } catch (e) {
        agProvTest[p.id] = { ok: false, text: String(e).slice(0, 60) };
        toast(String(e));
      }
      renderProviders();
    }));
    actions.appendChild(mk("✎", en("在这条的基础上改"), () => {
      agNewProfile = false;
      fillProvider(p.id);
      provToEdit(p);
    }));
    actions.appendChild(mk("×", en("删掉这个 profile（密钥一起删）"), async () => {
      const q = `${en("确定删掉")}「${trName(p.name || p.id)}」？${en("它的 API Key 也一起删。")}`;
      if (!(await agConfirm(q, en("删除供应商"), true))) return;
      try {
        await invoke("agent_provider_delete", { id: p.id });
        toast(en("已删除"));
      } catch (e) {
        toast(String(e));
        return;
      }
      agProvTest[p.id] = undefined;
      await loadConfig?.();
    }));
    actions.querySelectorAll("button")[2]?.classList.add("danger");
    row.append(main, actions);
    row.onclick = () => { if (!active) useProvider?.(p.id); };
    row.onkeydown = (e) => { if ((e.key === "Enter" || e.key === " ") && !active) { e.preventDefault(); useProvider?.(p.id); } };
    return row;
  }

  function renderProviders() {
    const box = agEl("ag-prov-list");
    if (!box) return;
    const agCfg = getCfg();
    const list = (agCfg && agCfg.providers) || [];
    const secrets = (agCfg && agCfg.secrets) || [];
    const pane = box.closest('[data-provtab-pane="use"]');
    const currentCard = pane?.querySelector(".provcurrent");
    const listHead = box.previousElementSibling;
    const footer = pane?.querySelector(".prov-footer");
    const hasAny = list.length > 0;
    if (currentCard) currentCard.hidden = !hasAny;
    if (listHead && listHead.classList.contains("cardtitle")) listHead.hidden = !hasAny;
    if (footer) footer.hidden = !hasAny;
    box.innerHTML = "";
    if (!hasAny) {
      const empty = document.createElement("div");
      empty.className = "provempty";
      const title = document.createElement("b");
      title.textContent = en("还没有模型");
      const sub = document.createElement("span");
      sub.textContent = en("从预设、模型目录添加，或导入已有配置。");
      const acts = document.createElement("div");
      acts.className = "provempty-acts";
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "btn small primary";
      addBtn.textContent = en("＋ 添加模型");
      addBtn.onclick = () => beginProviderAdd();
      const impBtn = document.createElement("button");
      impBtn.type = "button";
      impBtn.className = "btn small";
      impBtn.textContent = en("导入…");
      impBtn.onclick = () => void importProviders();
      acts.append(addBtn, impBtn);
      empty.append(title, sub, acts);
      box.appendChild(empty);
    } else {
      for (const p of list) box.appendChild(provRow(p, secrets));
    }
    updateProviderSummary();
  }

  async function testAllProviders() {
    const agCfg = getCfg();
    const list = (agCfg && agCfg.providers) || [];
    if (!list.length) return toast("还没有供应商");
    toast(`开始逐个测 ${list.length} 个…`);
    let ok = 0;
    for (const p of list) {
      try {
        const r = await invoke("agent_ping_provider", { id: p.id });
        agProvTest[p.id] = { ok: true, text: r }; ok++;
      } catch (e) {
        agProvTest[p.id] = { ok: false, text: String(e) };
      }
      renderProviders();
    }
    toast(`${ok}/${list.length} 个可用`);
  }

  async function exportProviders() {
    try {
      const agCfg = getCfg();
      const data = { app: "KDock", kind: "providers", version: 1, providers: (agCfg && agCfg.providers) || [] };
      const p = await dlgSave({
        title: "导出供应商配置（不含密钥）", defaultPath: "kdock-providers.json",
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!p) return;
      await writeTextFile(p, JSON.stringify(data, null, 2));
      toast("已导出（密钥不在文件里，导过去要重新粘一次）");
    } catch (e) { toast(String(e)); }
  }

  async function importProviders() {
    try {
      const p = await dlgOpen({
        title: "导入供应商配置", multiple: false, directory: false,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!p) return;
      const path0 = typeof p === "string" ? p : p.path;
      const v = JSON.parse(new TextDecoder().decode(await readFile(path0)));
      const list = Array.isArray(v) ? v : (v.providers || []);
      if (!Array.isArray(list) || !list.length) return toast("这个文件里没有 providers");
      let n = 0;
      for (const it of list) {
        if (!it || !it.id || !it.endpoint || !it.model) continue;
        await invoke("agent_provider_save", { provider: it, makeActive: false }).catch((e) => toast(`${it.id}: ${e}`));
        n++;
      }
      await loadConfig?.();
      toast(`导入 ${n} 个供应商（记得补 API Key）`);
    } catch (e) { toast(String(e)); }
  }

  function bindProviderSettings() {
    initReasoningModes();
    if (provBound) return;
    provBound = true;
    document.querySelectorAll("#ag-prov-tabs .segtab").forEach((b) => {
      b.onclick = () => b.dataset.provtab === "new" ? beginProviderAdd() : provTab("use");
    });
    if (agEl("ag-prov-add")) agEl("ag-prov-add").onclick = () => beginProviderAdd();
    if (agEl("ag-open-catalog")) agEl("ag-open-catalog").onclick = () => provTab("catalog");
    if (agEl("md-back")) agEl("md-back").onclick = () => beginProviderAdd();
    if (agEl("ag-prov-back")) {
      agEl("ag-prov-back").onclick = () => {
        if (onProviderForm()) showProviderPicker();
        else provTab("use");
      };
    }
    if (agEl("md-search")) {
      agEl("md-search").addEventListener("input", () => { mdSetQuery?.(agEl("md-search").value || ""); });
    }
    if (agEl("md-refresh")) agEl("md-refresh").onclick = () => mdEnsure?.(true);
    if (agEl("md-add")) agEl("md-add").onclick = () => mdAddModel?.();
    if (agEl("md-id")) agEl("md-id").addEventListener("input", () => mdRenderPick?.(false));
    if (agEl("ag-model-pick")) {
      agEl("ag-model-pick").onchange = () => {
        const v = agEl("ag-model-pick").value;
        if (v && agEl("ag-p-model")) agEl("ag-p-model").value = v;
      };
    }
    if (agEl("ag-p-endpoint")) agEl("ag-p-endpoint").addEventListener("input", clearModelPicker);
    if (agEl("ag-p-kind")) agEl("ag-p-kind").addEventListener("change", clearModelPicker);
    if (agEl("ag-provider")) {
      agEl("ag-provider").onchange = () => {
        const id = agEl("ag-provider").value;
        if (!id) return;
        useProvider?.(id);
      };
    }
    if (agEl("ag-prov-cancel")) {
      agEl("ag-prov-cancel").onclick = async () => {
        agNewProfile = false;
        provTab("use");
        await loadConfig?.();
      };
    }
    document.querySelectorAll("#ag-ctx-presets .chipbtn").forEach((b) => {
      b.onclick = () => {
        agEl("ag-p-ctx").value = b.dataset.ctx;
        syncTokenLimitBounds(true);
      };
    });
    if (agEl("ag-p-ctx")) {
      agEl("ag-p-ctx").oninput = () => syncTokenLimitBounds(false);
      agEl("ag-p-ctx").onchange = () => syncTokenLimitBounds(true);
    }
    if (agEl("ag-p-res")) agEl("ag-p-res").onchange = () => syncTokenLimitBounds(true);
    if (agEl("ag-p-reasoning")) agEl("ag-p-reasoning").onchange = () => {
      defaultEdited = true;
      updateAdvancedSummary();
    };
    if (agEl("ag-p-price-cur")) agEl("ag-p-price-cur").onchange = updateAdvancedSummary;
    if (agEl("ag-p-peak-enabled")) agEl("ag-p-peak-enabled").onchange = updateAdvancedSummary;
    if (agEl("ag-prov-save")) agEl("ag-prov-save").onclick = () => void saveProvider();
    if (agEl("ag-prov-import")) agEl("ag-prov-import").onclick = () => void importProviders();
    if (agEl("ag-prov-export")) agEl("ag-prov-export").onclick = () => void exportProviders();
    if (agEl("ag-prov-testall")) agEl("ag-prov-testall").onclick = () => void testAllProviders();
    if (agEl("ag-p-reason-test")) {
      agEl("ag-p-reason-test").onclick = async () => {
        const probe = formProvider();
        const efforts = probe.reasoning_efforts || [];
        const state = agEl("ag-p-reason-test-state");
        const box = agEl("ag-p-reason-result");
        if (!probe.endpoint || !probe.model) return toast("先填地址和模型名");
        if (!efforts.length) return toast("先在「可用思考强度」里至少勾一个档位");
        agEl("ag-p-reason-test").disabled = true;
        if (state) state.textContent = en("测试中…每个档位会真实请求一次");
        if (box) { box.hidden = true; box.innerHTML = ""; }
        try {
          const r = await invoke("agent_probe_reasoning", {
            provider: probe, apiKey: formKey(), efforts,
          });
          if (state) state.textContent = `${r.results.length} ${en("个档位完成")}`;
          if (box) {
            box.hidden = false;
            const head = document.createElement("div");
            head.className = "reasonhead";
            head.textContent = en("真实请求观察（不是隐藏 CoT 的绝对证明）");
            box.appendChild(head);
            for (const item of r.results) {
              const row = document.createElement("div");
              row.className = "reasonrow" + (item.ok ? "" : " bad");
              row.innerHTML =
                `<b>${escapeHtml(reasoningName(item.effort) || item.effort)}</b>` +
                (item.ok
                  ? `<span>${en("思考")} ${item.reasoning_chars} ${en("字")} · ${en("首字")} ${item.first_ms}ms · ${en("出字")} ${item.gen_ms}ms · ${item.completion_tokens} tok</span>` +
                    (item.reasoning_preview ? `<small>${escapeHtml(item.reasoning_preview)}</small>` : `<small>${en("接口未暴露思考正文")}</small>`)
                  : `<span>${escapeHtml(item.error || "失败")}</span>`);
              box.appendChild(row);
            }
          }
        } catch (e) {
          if (state) state.textContent = en("测试失败");
          if (box) { box.hidden = false; box.textContent = String(e); }
          toast(String(e));
        } finally {
          agEl("ag-p-reason-test").disabled = false;
        }
      };
    }
    if (agEl("ag-p-models")) {
      agEl("ag-p-models").onclick = async () => {
        const probe = formProvider();
        if (!probe.endpoint) return toast("先填地址（endpoint）");
        try {
          const list = await invoke("agent_probe_models", { provider: probe, apiKey: formKey() });
          setModelOptions(list);
          toast(list.length ? `拉到 ${list.length} 个模型，右侧下拉直接选` : "这个服务没给模型列表，手填吧");
        } catch (e) { toast(String(e)); }
      };
    }
    if (agEl("ag-p-ping")) {
      agEl("ag-p-ping").onclick = async () => {
        const probe = formProvider();
        if (!probe.endpoint) return toast("先填地址（endpoint）");
        toast("正在请求…");
        try { toast(await invoke("agent_probe_chat", { provider: probe, apiKey: formKey() })); }
        catch (e) { toast(String(e)); }
      };
    }
  }

  function syncProviderSettings() {
    const agCfg = getCfg();
    if (!agCfg) return;
    agNewProfile = false;
    ensurePresets?.();
    renderProviders();
    const sel = agEl("ag-provider");
    if (agCfg.providers.length && !agNewProfile && !onNewTab()) {
      fillProvider(agCfg.activeId || (sel && sel.value) || agCfg.providers[0].id);
    }
  }

  function editProvider(provider) {
    bindProviderSettings();
    if (provider) {
      fillProvider(provider.id);
      provToEdit(provider);
    } else {
      beginProviderAdd();
    }
  }

  function renderSkillTable() {
    const box = agEl("ag-skill-table");
    if (!box) return;
    const skills = (getSkills?.() || []);
    box.innerHTML = "";
    if (!skills.length) {
      box.innerHTML = '<div class="agrow empty">' + en("（还没有技能）· 去「设置 → 技能」导入") + '</div>';
      return;
    }
    for (const s of skills) {
      const row = document.createElement("div");
      row.className = "agrow" + (s.enabled ? "" : " off");
      const nm = document.createElement("b");
      nm.textContent = s.slug;
      nm.title = s.path || "";
      const d = document.createElement("span");
      d.className = "d"; d.textContent = s.description || "（无描述）";
      const sz = document.createElement("span");
      sz.className = "sz"; sz.textContent = (s.size / 1024).toFixed(1) + " KB";
      const sw = document.createElement("input");
      sw.type = "checkbox"; sw.className = "sw"; sw.checked = !!s.enabled;
      sw.title = en(s.enabled ? "已启用（关掉后不进索引，只能由你点名读取）" : "已停用（不进索引，可点名读取）");
      sw.onchange = async () => {
        try {
          await invoke("agent_skill_set_enabled", { name: s.slug, on: sw.checked });
          toast(sw.checked ? `已启用 ${s.slug}` : `已停用 ${s.slug}`);
        } catch (e) {
          toast(String(e)); sw.checked = !sw.checked;
        }
        await reloadSkills?.();
      };
      row.appendChild(nm); row.appendChild(d); row.appendChild(sz);
      row.appendChild(sw);
      box.appendChild(row);
    }
    const foot = document.createElement("div");
    foot.className = "agrow empty";
    foot.textContent = en("技能在这里只管开关：正文不进上下文，模型需要时自己读");
    box.appendChild(foot);
  }

  return {
    invalidateSnapshot,
    renderInfo,
    refreshModelSummary,
    onUsageEvent,
    refreshGit,
    refreshPricing,
    refreshBreakdown,
    renderBreakdown,
    refreshBalance,
    renderToolsPage,
    loadTools,
    bindProviderSettings,
    syncProviderSettings,
    provTab,
    pickPreset,
    beginProviderAdd,
    editProvider,
    renderProviders,
    updateAdvancedSummary,
    recommendedEfforts,
    isNewProfile: () => agNewProfile,
    resetNewProfile: () => { agNewProfile = false; },
    renderSkillTable,
  };
}
