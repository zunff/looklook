/** 输入层是历史浮窗的兄弟节点，不参与舞台旋转，也不由 movableChat 管理。 */
export function composerPlacement(viewport: { left: number; top: number; width: number; height: number }, contentHeight: number): { left: number; top: number; width: number } {
  const margin = viewport.height < 80 ? 2 : 8;
  return { left: viewport.left + 8, top: viewport.top + Math.max(margin, viewport.height - contentHeight - margin), width: Math.max(0, viewport.width - 16) };
}
export function positionComposer(panel: HTMLElement): void {
  if (panel.classList.contains('hidden')) return;
  const v = window.visualViewport;
  const view = { left: v?.offsetLeft ?? 0, top: v?.offsetTop ?? 0, width: v?.width ?? window.innerWidth, height: v?.height ?? window.innerHeight };
  panel.classList.toggle('composer-short', view.height < 110);
  panel.style.width = `${Math.max(0, view.width - 16)}px`;
  panel.style.setProperty('--emoji-height', `${Math.max(0, Math.min(140, view.height - 100))}px`);
  const place = composerPlacement(view, panel.offsetHeight);
  panel.style.left = `${place.left}px`;
  panel.style.top = `${place.top}px`;
  panel.style.bottom = 'auto';
}
