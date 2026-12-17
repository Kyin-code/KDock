// Keep unsaved drafts bound to the project revision that was edited.
// Never turn a background refresh into permission to overwrite newer notes.
export function mountNotes({$,t,act,getState,draft}){
  const editor=$("memory");
  let base="", version=0, dirty=false, memberKey, initial=true, saving=false;
  const notes=new Map(draft?.notes);
  const who=$("note-member");
  const note=$("note");

  function reset(){
    const state=getState();
    base=state.memory||"";
    if(editor.value!==base)editor.value=base;
    version=state.memoryVersion||0;
    dirty=false;
  }
  function current(){
    return getState().members.find(m=>String(m.id)===who.value);
  }
  function loadNote(){
    const m=current();
    note.value=notes.get(who.value)??m?.note??"";
    $("save-note").disabled=!m||note.value===(m.note||"");
  }

  function update(){
    const state=getState();
    if(initial){
      if(draft?.memory){
        base=draft.memory.base;
        editor.value=draft.memory.text;
        version=draft.memory.version;
        dirty=true;
      }
      $("notebook").open=!!draft?.notesOpen;
    }
    if(!dirty||editor.value===(state.memory||""))reset();
    const conflict=dirty && version!==(state.memoryVersion||0);
    $("memory-title").textContent=(state.project?t("项目共享记忆","Project memory"):t("房间记忆","Room memory"))+(dirty?" •":"");
    $("memory-scope").textContent=state.project?
      t("保存后，这个项目所有讨论室中的 Agent 均可读取。请勿填写密钥。","Saved notes are visible to agents in every room of this project. Omit secrets."):
      t("保存后，本讨论室中的 Agent 均可读取。请勿填写密钥。","Saved notes are visible to agents in this room. Omit secrets.");
    $("memory-conflict").hidden=!conflict;
    $("memory-latest").textContent=conflict?state.memory||t("（空）","(empty)"):"";
    $("save-memory").disabled=!dirty||conflict||saving;
    $("reset-memory").hidden=!dirty||conflict;
    const candidates=state.members.filter(m=>["agent","model"].includes(m.kind));
    const key=JSON.stringify(candidates.map(m=>[m.id,m.name,m.note]));
    if(key!==memberKey){
      const selected=initial?draft?.member:who.value;
      memberKey=key;
      who.replaceChildren(...candidates.map(m=>new Option(m.name,String(m.id))));
      if(candidates.some(m=>String(m.id)===selected))who.value=selected;
      $("assignments").hidden=!candidates.length;
      loadNote();
    }
    initial=false;
  }

  editor.oninput=()=>{dirty=editor.value!==base;update();};
  $("reset-memory").onclick=$("load-latest").onclick=()=>{reset();update();};
  $("keep-draft").onclick=()=>{
    const state=getState();
    base=state.memory||"";
    version=state.memoryVersion||0;
    dirty=editor.value!==base;
    update();
    editor.focus();
  };
  $("save-memory").onclick=async()=>{
    if(saving)return;
    saving=true;
    $("save-memory").disabled=true;
    const text=editor.value;
    if(await act("memory",{text,memoryVersion:version})){
      const state=getState();
      base=state.memory||"";
      version=state.memoryVersion||0;
      if(editor.value===text)editor.value=base;
      dirty=editor.value!==base;
    }
    saving=false;
    update();
  };
  who.onchange=loadNote;
  note.oninput=()=>{
    const saved=current()?.note||"";
    if(note.value===saved)notes.delete(who.value);
    else notes.set(who.value,note.value);
    $("save-note").disabled=note.value===saved;
  };
  $("save-note").onclick=async()=>{
    const id=who.value,text=note.value;
    $("save-note").disabled=true;
    if(await act("note",{id:Number(id),text})&&notes.get(id)===text)notes.delete(id);
    loadNote();
  };
  return {
    update,
    capture:()=>({notes:[...notes],member:who.value,notesOpen:$("notebook").open,
      memory:dirty?{text:editor.value,version,base}:null})
  };
}
