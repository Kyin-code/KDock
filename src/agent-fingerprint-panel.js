// Pricing manifest matches are independent of the model evidence returned by the provider.
export function createFingerprintPanel({invoke,getLang,agConfirm}) {
  const t = (zh,en) => getLang() === "en" ? en : zh;
  const node = (tag,cls) => {
    const element = document.createElement(tag);
    element.className = cls;
    return element;
  };
  const panel = node("details","adv aginfo-sec ag-fingerprints");
  panel.id = "ag-fingerprints";
  const summary = node("summary","aginfo-sec-sum");
  const title = node("span",""), badge = node("span","ag-fp-match");
  summary.append(title,badge);
  const stats = node("div","hint"), sample = node("div","ag-fp-sample");
  const hint = node("div","hint"), actions = node("div","ag-fp-actions");
  const status = node("div","ag-fp-status");
  status.setAttribute("role","status");
  const file = node("input","");
  file.type = "file";
  file.accept = ".json,application/json";
  file.hidden = true;
  panel.append(summary,stats,sample,actions,hint,status,file);
  const request = (op,params={}) => invoke("agent_fingerprint_registry",{request:{op,...params}});
  const controls = {};
  let registry, key, sampleData, result, lookupRevision = 0, busy = false;
  const labels = {
    sync:["在线更新","Update online"],
    import:["导入本地 JSON","Import JSON"],
    refresh:["重新读取","Reload"],
    reset:["重置内置","Reset to built-in"],
    copy:["复制指纹信息","Copy evidence"],
  };
  for (const op of Object.keys(labels)) {
    const button = node("button","btn tiny");
    button.type = "button";
    button.dataset.fp = op;
    button.onclick = () => void perform(op);
    controls[op] = button;
    actions.append(button);
  }
  file.onchange = () => {
    const selected = file.files?.[0];
    file.value = "";
    if (selected) void perform("import",selected);
  };
  function draw() {
    title.textContent = t("模型验证 · 指纹库","Model verification");
    const matches = {
      exact:t("精确指纹","Exact fingerprint"),
      family:t("仅家族匹配","Family only"),
      unknown:t("未收录","Unknown"),
      empty:t("未采样","No sample"),
      unavailable:t("查询失败","Lookup failed"),
      pending:t("核对中…","Checking…"),
    };
    badge.dataset.match = result.status;
    badge.textContent = [matches[result.status], result.name || result.family].filter(Boolean).join(" · ");
    const source = {builtin:t("内置","Built-in"),local:t("本地导入","Local"),official:t("官方","Official")};
    stats.textContent = registry ? [
      source[registry.source], "v"+registry.version, registry.updatedAt,
      t("内置 ","Built-in ")+registry.builtinCount, t("补充 ","Overlay ")+registry.overlayCount,
      registry.warning,
    ].filter(Boolean).join(" · ") : t("尚未读取指纹库","Registry not loaded");
    sample.textContent = [sampleData.model,sampleData.system,sampleData.provider,result.familySource].filter(Boolean).join(" · ");
    hint.textContent = t("在线更新从 KDock 官方仓库读取，导入支持不超过 1 MiB 的 v1 JSON。仅家族匹配无法确认具体版本。",
      "Online updates use the official KDock repository. Import v1 JSON up to 1 MiB. A family match cannot confirm a model version.");
    for (const [op,button] of Object.entries(controls)) {
      button.textContent = t(...labels[op]);
      button.disabled = busy || (op==="copy" && !sample.textContent);
    }
  }
  async function lookup() {
    const revision = ++lookupRevision;
    const valid = !!(sampleData.model || sampleData.system);
    result = {status: valid ? "pending" : "empty"};
    draw();
    if (!valid) return;
    try {
      const incoming = await request("lookup",sampleData);
      if (revision !== lookupRevision) return;
      if (!["exact","family","unknown"].includes(incoming?.status)) throw Error();
      result = incoming;
    } catch {
      if (revision !== lookupRevision) return;
      result = {status:"unavailable"};
    }
    draw();
  }
  async function perform(op,selected) {
    if (busy) return;
    if (op==="import" && !selected) return file.click();
    busy = true;
    status.textContent = t("处理中…","Working…");
    draw();
    try {
      if (op==="copy") {
        await navigator.clipboard.writeText(JSON.stringify(sampleData));
        status.textContent = t("已复制指纹信息","Evidence copied");
        return;
      }
      if (op==="reset" && !await agConfirm(t("移除补充指纹并恢复内置库？","Remove the overlay and restore the built-in registry?"),t("重置指纹库","Reset registry"),true)) {
        status.textContent = "";
        return;
      }
      if (selected && selected.size > 1024*1024) throw Error(t("JSON 超过 1 MiB","JSON exceeds 1 MiB"));
      const next = await request(op,selected ? {json:await selected.text()} : {});
      if (!next?.version) throw Error(t("指纹库响应无效","Invalid registry response"));
      registry = next;
      status.textContent = op==="status" ? "" : t("已更新","Updated");
      if (op!=="status") await lookup();
    } catch (error) {
      const message = String(error?.message || error).slice(0,200);
      status.textContent = op==="copy" ? t("复制失败","Copy failed") :
        t("操作失败，保留原库。","Failed. Previous registry retained. ") + message;
    } finally {
      busy = false;
      draw();
    }
  }
  return (box,sessionKey,meta,pid) => {
    const attached = panel.isConnected;
    if (!attached) box.after(panel);
    const current = !meta?.fingerprint_provider || meta.fingerprint_provider === pid ? meta : null;
    sampleData = {
      model: current?.fingerprint_model || "",
      system: current?.fingerprint_system || "",
      provider: current?.fingerprint_provider || "",
    };
    const nextKey = JSON.stringify([sessionKey,sampleData]);
    if (key!==nextKey) {
      key=nextKey;
      if (!busy) status.textContent="";
      void lookup();
    } else draw();
    if (!attached) void perform("status");
  };
}
