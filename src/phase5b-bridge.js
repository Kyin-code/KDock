/**
 * Lazy-loaded Phase 5B integration bridge for OCR page mounting, keeping OCR
 * page wiring out of the initial entry bundle (`initial <= 650 kB`).
 */

export async function mountOcrPage({
  root,
  invoke,
  dlgOpen,
  dlgSave,
  writeTextFile,
  showAgent,
  getAgentInput,
  isEnglish,
  toast,
  en,
  loadOcr = () => import("./ocr-page.js"),
}) {
  if (!root) return null;
  const { createOcrPage } = await loadOcr();
  return createOcrPage({
    root,
    invoke,
    chooseFile: dlgOpen,
    saveText: async (text, defaultName = "ocr.txt") => {
      const picked = await dlgSave({
        title: en("保存 TXT"),
        defaultPath: defaultName,
        filters: [{ name: "Text", extensions: ["txt"] }],
      });
      if (!picked) return false;
      await writeTextFile(picked, String(text ?? ""));
      toast(en("已保存"));
      return true;
    },
    sendToAgent: (text) => {
      const val = String(text || "").trim();
      if (!val) return;
      showAgent?.();
      const box = getAgentInput?.();
      if (box) {
        box.value = box.value ? `${box.value}\n\n${val}` : val;
        box.dispatchEvent(new Event("input"));
        box.focus?.();
      }
    },
    english: isEnglish,
    toast,
  });
}
