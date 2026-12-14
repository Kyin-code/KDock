const $ = id => document.getElementById(id);
export function bindMonitor({api,state,tr,visible}) {
  const log=$("dock-log"), signal=$("dock-signal"), slot=$("dock-slot"), channel=$("dock-ch");
  let rev=0, busy=false;
  async function read() {
    const s=state(), token=rev;
    if (!visible("monitor") || s.wave || s.paused || busy) return;
    busy=true;
    try {
      const text=await api.invoke("inspector_serial",{slotId:s.slot});
      if (token===rev && !s.paused && text!==log.textContent) {
        const atEnd=log.scrollHeight-log.clientHeight-log.scrollTop<12;
        log.textContent=text;
        if(atEnd) log.scrollTop=log.scrollHeight;
      }
    } catch(e) { if (token===rev) log.textContent=String(e); }
    finally { busy=false; }
  }
  setInterval(read,650);
  function draw(d) {
    const fmt=v=>Number(v.toPrecision(5));
    const canvas=document.createElement("canvas");
    canvas.width=768;canvas.height=360;
    const g=canvas.getContext("2d");
    const h=v=>180-(v-(d.max_v+d.min_v)/2)*320/(d.vpp||1);
    g.strokeStyle=getComputedStyle(signal).color;
    g.globalAlpha=.16;
    g.fillStyle=g.strokeStyle;
    for(let i=1;i<8;i++) g.fillRect(i*96,0,1,360);
    for(let i=1;i<6;i++) g.fillRect(0,i*60,768,1);
    g.globalAlpha=1;
    g.lineWidth=2.5;
    g.beginPath();
    const step=768/d.envelope_v.length;
    d.envelope_v.forEach(([lo,hi],i)=>{
      const x=(i+.5)*step;
      g.lineTo(x,h(lo));g.lineTo(x,h(hi));
    });
    g.stroke();
    const summary=document.createElement("div");
    summary.textContent="CH"+d.channel+"  ·  "+d.count.toLocaleString()+" / "+d.total.toLocaleString()+"  ·  "+fmt(d.span_s*1000)+" ms";
    const stats=document.createElement("dl");
    function zoom(at){
      const n=Math.min(d.total,Math.max(8,Math.ceil(d.count/8)));
      state().wave={channel:d.channel,capture:d.capture,start:Math.min(d.total-n,Math.max(0,at-Math.floor(n/2))),count:n};
      render();
    }
    canvas.onclick=e=>zoom(d.start+Math.floor(e.offsetX/canvas.clientWidth*d.count));
    canvas.title=tr("点击放大局部","Click to zoom");
    for (const [name,value,index] of [
      [tr("峰值","Max"),d.max_v,d.max_at],[tr("谷值","Min"),d.min_v,d.min_at],
      ["Vpp",d.vpp],["RMS",d.rms_v],[tr("平均","Mean"),d.mean_v],
      [tr("估算频率","Est. frequency"),d.estimated_hz]]) {
      const key=document.createElement("dt"),val=document.createElement("dd");
      key.textContent=name;
      val.textContent=value==null?"—":fmt(value)+(name===tr("估算频率","Est. frequency")?" Hz":" V");
      if(index!=null) {
        const b=document.createElement("button");
        b.className="btn small";b.textContent="#"+index;b.onclick=()=>zoom(index);
        val.append(" ",b);
      }
      stats.append(key,val);
    }
    const hint=document.createElement("div");
    hint.className="dock-note";
    hint.textContent=tr("原始采样统计 · 显示每段极值。点击波形或峰谷位置放大。","Raw statistics · Min/max envelope. Click the plot or an extremum to zoom.");
    signal.replaceChildren(summary,canvas,stats,hint);
  }
  async function render() {
    const token=++rev,s=state();
    if (!s.paused || s.view!=="monitor") log.textContent="";
    signal.replaceChildren();
    if (s.view!=="monitor") return;
    if (s.paused) log.textContent=s.frozen || "";
    s.slot ||= api.slot();
    slot.value=s.slot;
    const wave=!!s.wave;
    $("dock-serial").setAttribute("aria-pressed",String(!wave));
    $("dock-wave").setAttribute("aria-pressed",String(wave));
    log.hidden=$("dock-link-controls").hidden=$("dock-log-note").hidden=wave;
    $("dock-wave-controls").hidden=signal.hidden=!wave;
    $("dock-pause").textContent=s.paused?tr("继续","Resume"):tr("暂停","Pause");
    if(!wave) return read();
    channel.value=s.wave.channel;
    try{
      const d=await api.invoke("inspector_wave",{args:s.wave});
      if(token!==rev)return;
      s.wave={channel:d.channel,capture:d.capture,start:d.start,count:d.count};
      draw(d);
    } catch(e) {if(token===rev) signal.textContent=String(e);}
  }
  $("dock-pause").onclick=()=>{
    const s=state();
    s.paused=!s.paused;
    s.frozen=s.paused?log.textContent:"";
    $("dock-pause").textContent=s.paused?tr("继续","Resume"):tr("暂停","Pause");
    void read();
  };
  slot.onchange=()=>{state().slot=Math.max(1,Math.min(65535,Math.floor(+slot.value)||1));state().paused=false;render();};
  $("dock-serial").onclick=()=>{state().wave=null;state().paused=false;render();};
  channel.onchange=$("dock-wave").onclick=$("dock-latest").onclick=()=>{state().wave={channel:+channel.value};render();};
  $("dock-reset").onclick=()=>{const {channel,capture}=state().wave;state().wave={channel,capture};render();};
  $("dock-full").onclick=()=>api.show(state().wave?"scope":"link");
  return {render};
}
