export async function copyText(text: string, root: Document | ShadowRoot) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch { /* Fall back for denied clipboard permission or an HTTP host page. */ }
  const active = root.activeElement;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("aria-label", "复制内容");
  area.style.cssText = "position:fixed;left:-10000px;top:0;width:1px;height:1px;opacity:0";
  const parent = root instanceof ShadowRoot ? root : root.body;
  parent.append(area);
  try {
    area.focus({ preventScroll: true });
    area.select();
    if (!document.execCommand("copy")) throw new Error("浏览器未允许复制，请选中总结正文复制。");
  } finally {
    area.remove();
    if (active instanceof HTMLElement) active.focus({ preventScroll: true });
  }
}
