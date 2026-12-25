import "./agent-talk-access.css";

/**
 * Deterministic stable ordering for Talk write locks so repeated polls
 * never jump or reorder rows.
 */
export function sortTalkLeases(leases, members = []) {
  const nameOf = (lock) => {
    if (lock?.otherRoom) return "\uffff";
    if (lock?.ownerName) return String(lock.ownerName);
    const found = members.find((m) => m.id === lock?.owner);
    return String(found?.name || lock?.owner || "");
  };
  return [...(Array.isArray(leases) ? leases : [])].sort((a, b) => {
    const roomCmp = Number(Boolean(a?.otherRoom)) - Number(Boolean(b?.otherRoom));
    if (roomCmp !== 0) return roomCmp;
    const ownerCmp = nameOf(a).localeCompare(nameOf(b), "zh");
    if (ownerCmp !== 0) return ownerCmp;
    const resCmp = Number(Boolean(b?.reserved)) - Number(Boolean(a?.reserved));
    if (resCmp !== 0) return resCmp;
    return String(a?.path || "").localeCompare(String(b?.path || ""));
  });
}

/**
 * Compute live remaining TTL seconds for a timed write lease.
 * Always clamped >= 0 (never negative); returns null for reserved or untimed leases (T3).
 */
export function computeLeaseRemainingSeconds(lease, receivedAtMs, nowMs = Date.now()) {
  if (!lease || lease.reserved) return null;
  if (lease.remainingSeconds == null || !Number.isFinite(Number(lease.remainingSeconds))) return null;
  const base = Math.max(0, Number(lease.remainingSeconds));
  const elapsedSec = Math.max(0, (Number(nowMs) - Number(receivedAtMs || nowMs)) / 1000);
  return Math.max(0, Math.ceil(base - elapsedSec));
}

export function formatLeaseRemaining(lease, receivedAtMs, nowMs = Date.now(), t = (zh) => zh) {
  if (lease?.reserved) return t("任务预留", "Reserved");
  const sec = computeLeaseRemainingSeconds(lease, receivedAtMs, nowMs);
  if (sec == null) return t("临时占用", "Temporary");
  if (sec <= 0) return t("剩余 0s", "0s left");
  if (sec >= 60) {
    const m = Math.floor(sec / 60);
    const s = String(sec % 60).padStart(2, "0");
    return t(`剩余 ${m}m ${s}s`, `${m}m ${s}s left`);
  }
  return t(`剩余 ${sec}s`, `${sec}s left`);
}

/**
 * Monotonic revision guard for write-lock snapshots (T3):
 * Prevents an older/stale poll snapshot from resurrecting a lock that was already released.
 */
export function createLeaseSnapshotGuard() {
  let currentRoomId = null;
  let latestRevision = -1;
  let leases = [];
  let receivedAtMs = Date.now();

  return {
    accept(roomId, revision, nextLeases, nowMs = Date.now(), { force = false } = {}) {
      const rid = roomId == null ? "" : String(roomId);
      if (force || rid !== currentRoomId) {
        currentRoomId = rid;
        latestRevision = -1;
      }
      const hasRev = revision != null && Number.isFinite(Number(revision));
      const revNum = hasRev ? Number(revision) : null;
      if (!force && revNum != null && latestRevision >= 0 && revNum < latestRevision) {
        return { accepted: false, leases: leases.slice(), receivedAtMs, revision: latestRevision };
      }
      if (revNum != null) latestRevision = revNum;
      leases = Array.isArray(nextLeases) ? nextLeases.slice() : [];
      receivedAtMs = Number(nowMs) || Date.now();
      return { accepted: true, leases: leases.slice(), receivedAtMs, revision: latestRevision };
    },
    snapshot: () => ({
      roomId: currentRoomId,
      revision: latestRevision,
      leases: leases.slice(),
      receivedAtMs,
    }),
  };
}

// Room-level controls stay mounted while polling so an open native select
// is not torn down when another agent starts or finishes a wait.
export function mountCoordination({$,t,node,act,confirm,getState}){
  let signature, lockSignature;
  let liveLockTtlRefs = [];
  const scopes=[
    ["focused",t("按需接收","On demand")],
    ["review",t("CR · 只读审查","CR · Read only")],
    ["open",t("开放讨论","Open discussion")]
  ];
  const list=$("scope-list"), bar=node("div","talk-scope-actions","");
  const mode=node("select","",""), apply=node("button","btn small","");
  const notice=node("small","talk-scope-notice","");
  notice.setAttribute("role","status");
  mode.id="talk-scope-mode";
  mode.setAttribute("aria-label",t("批量设置消息范围","Set message scope for selected agents"));
  mode.add(new Option(t("批量设置…","Set scope…"),""));
  for(const [value,text] of scopes)mode.add(new Option(text,value));
  apply.type="button";
  apply.id="talk-scope-apply";
  bar.append(mode,apply);
  list.before(bar,notice);
  const picked=()=>Array.from(list.querySelectorAll("input:checked"),el=>Number(el.value));
  const scopeName=id=>scopes.find(([key])=>key===id)?.[1];
  let saving=false;
  function sync(){
    const n=picked().length;
    const label=t("应用","Apply")+" · "+n;
    if(apply.textContent!==label)apply.textContent=label;
    apply.disabled=saving||!n||!mode.value;
    mode.disabled=saving;
  }
  mode.onchange=list.onchange=()=>{notice.textContent="";sync();};
  apply.onclick=async()=>{
    if(apply.disabled)return;
    const access=mode.value, ids=picked();
    const targets=getState().members.filter(m=>ids.includes(m.id)).map(m=>({id:m.id,name:m.name,access:m.access||"focused"}));
    if(!targets.length||targets.length!==ids.length)return;
    const names=targets.map(m=>m.name+" · "+scopeName(m.access)).join("\n");
    const effect=access==="review"?t("可读主群全部消息，禁止申请写锁。","Read all main chat messages. Write locks disabled.")
      :access==="open"?t("可读主群全部消息。","Read all main chat messages.")
      :t("按需接收主群消息。","Receive relevant main chat messages.");
    const release=access!=="review"&&targets.some(m=>m.access==="review")
      ?t("所选 CR 将退出只读审查。符合条件的成员可申请写锁。","Selected reviewers will leave read-only review. Eligible agents can request write locks."):"";
    const body=[names,effect,release,t("不改变小群成员或本机授权。","Private group membership and local permissions stay unchanged.")].filter(Boolean).join("\n\n");
    saving=true;
    sync();
    try{
      bar.dataset.confirming="";
      if(!await confirm(body,t("改为","Change to ")+scopeName(access)+" · "+targets.length,false,t("确认更改","Apply changes")))return;
      if(!bar.isConnected)return;
      if(await act("accessBatch",{targets,access})){
        for(const input of list.querySelectorAll("input:checked"))input.checked=false;
        mode.value="";
        notice.textContent=t("已更新 ","Updated ")+targets.length+t(" 人"," agents");
      }else notice.textContent=t("批量设置未完成，请重新核对成员与范围。","Batch not applied. Recheck members and scopes.");
    }finally{
      delete bar.dataset.confirming;
      saving=false;
      sync();
    }
  };
  $("reporter").onchange=async e=>{
    const id=Number(e.target.value);
    if(!await act("reporter",{id}))$("reporter").value=String(getState()?.reporter||0);
  };
  $("report-ask").onclick=async()=>{
    const id=getState()?.reporter;
    if(!id)return;
    $("report-ask").disabled=true;
    await act("summary",{id,text:t("请汇总项目进度、阻塞和下一步，只根据已有反馈说明，标出尚未确认的内容。","Summarize progress, blockers and next steps from existing updates. Flag anything unconfirmed.")});
    $("report-ask").disabled=getState()?.members.find(m=>m.id===id)?.online===false;
  };

  function update(){
    const {members,reporter,leases=[],jobs=[],goal}=getState();
    const agents=members.filter(m=>m.kind==="agent");
    const lead=agents.find(m=>m.id===reporter);
    $("coord").hidden=!agents.length;
    $("report-bar").hidden=!lead;
    if(lead){
      $("report-label").textContent=t("汇报人 · ","Reporter · ")+lead.name+(lead.online===false?t("（离线）"," (offline)"):"");
      $("report-ask").disabled=lead.online===false;
    }
    const key=JSON.stringify([reporter,agents.map(m=>[m.id,m.name,m.access,m.direct,m.mcp,m.online])]);
    if(signature!==key){
      signature=key;
      const eligible=agents.filter(m=>m===lead||(m.direct||m.mcp)&&m.access!=="review");
      const none=new Option(t("不指定","Unassigned"),"0");
      $("reporter").replaceChildren(none,...eligible.map(m=>{
        const option=new Option(m.name,m.id);
        option.disabled=m.online===false&&m!==lead;
        return option;
      }));
      $("reporter").value=String(reporter||0);
      $("reporter").disabled=!eligible.length;
      const selected=picked();
      list.replaceChildren(...agents.map(m=>{
        const row=node("div","talk-scope-row","");
        const label=node("label","","");
        const check=node("input","","");
        check.type="checkbox";
        check.value=m.id;
        check.checked=selected.includes(m.id);
        const name=node("span","",m.name);
        name.title=m.name;
        const select=node("select","","");
        select.dataset.member=m.id;
        select.setAttribute("aria-label",m.name+t(" · 消息范围"," · Message scope"));
        if(m===lead){
          select.add(new Option(t("汇报人 · 全部","Reporter · All")));
          select.disabled=true;
        }else{
          for(const [value,text] of scopes)select.add(new Option(text,value));
          select.value=m.access||"focused";
          select.onchange=async()=>{
            if(!await act("access",{id:m.id,access:select.value}))select.value=m.access||"focused";
          };
        }
        label.append(check,name);
        row.append(label,select,node("small","",""));
        return row;
      }));
    }
    agents.forEach((m,i)=>{
      const row=list.children[i], check=row.querySelector("input");
      const reason=m===lead?t("汇报人","Reporter"):
        jobs.some(j=>j.owner===m.id&&["working","queued"].includes(j.status))?t("任务中","Assigned"):
        goal?.status==="running"&&goal.team?.includes(m.id)?t("协作中","Active goal"):
        leases.some(l=>l.owner===m.id)?t("持有写锁","Write lock"):"";
      if(reason&&check.checked){
        check.checked=false;
        notice.textContent=m.name+" · "+reason+t("，已取消勾选。",". Selection cleared.");
      }
      check.disabled=row.querySelector("select").disabled=!!reason;
      if(row.lastChild.textContent!==reason)row.lastChild.textContent=reason;
    });
    sync();
    const sortedLeases = sortTalkLeases(leases, members);
    const lockEmpty = $("locks-empty");
    const receivedAt = getState()?.__leasesReceivedAt || Date.now();
    const nowMs = Date.now();
    const nextLockSig = JSON.stringify(sortedLeases.map((l) => [
      l.path, l.owner ?? null, l.ownerName || "", !!l.reserved, !!l.otherRoom,
      l.remainingSeconds ?? null,
      l.otherRoom ? "" : (l.ownerName || members.find((m) => m.id === l.owner)?.name || ""),
    ]));
    if (nextLockSig !== lockSignature) {
      lockSignature = nextLockSig;
      liveLockTtlRefs = [];
      $("locks").hidden = !sortedLeases.length;
      if (lockEmpty) lockEmpty.hidden = sortedLeases.length > 0;
      $("lock-title").textContent = t("写入占用", "Write locks") + " · " + sortedLeases.length;
      $("lock-list").replaceChildren(...sortedLeases.map((lock) => {
        const row = node("div", "talk-lock-row", "");
        const name = lock.otherRoom
          ? t("同项目其他房间", "Another room in this project")
          : (lock.ownerName || members.find((m) => m.id === lock.owner)?.name || ("#" + lock.owner));
        const meta = node("small", "", name + " · ");
        const ttlSpan = node("span", "talk-lock-ttl", formatLeaseRemaining(lock, receivedAt, nowMs, t));
        const remSec = computeLeaseRemainingSeconds(lock, receivedAt, nowMs);
        if (remSec != null) {
          ttlSpan.dataset.remaining = String(remSec);
          liveLockTtlRefs.push({ el: ttlSpan, lock });
        }
        meta.append(ttlSpan);
        row.append(node("code", "", lock.path), meta);
        return row;
      }));
    }
  }
  function tickCountdowns() {
    if (!liveLockTtlRefs.length) return;
    const receivedAt = getState()?.__leasesReceivedAt || Date.now();
    const nowMs = Date.now();
    for (const ref of liveLockTtlRefs) {
      if (!ref.el.isConnected) continue;
      const remSec = computeLeaseRemainingSeconds(ref.lock, receivedAt, nowMs);
      const nextText = formatLeaseRemaining(ref.lock, receivedAt, nowMs, t);
      if (ref.el.textContent !== nextText) ref.el.textContent = nextText;
      if (remSec != null) ref.el.dataset.remaining = String(remSec);
    }
  }
  return {update, tickCountdowns};
}
