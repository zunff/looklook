/** 聊天窗独立于旋转舞台：标题拖动、紧凑/展开，始终约束在可视视口内。 */
export function movableChat(panel: HTMLElement, compact: HTMLButtonElement): () => void {
  const head = panel.querySelector<HTMLElement>('.chat-head')!;
  let position: { x: number; y: number } | null = null;
  let drag: { id: number; x: number; y: number; left: number; top: number } | null = null;
  const fit = (): void => {
    if (panel.classList.contains('hidden')) return;
    const v = window.visualViewport;
    const x = v?.offsetLeft ?? 0, y = v?.offsetTop ?? 0;
    const width = v?.width ?? window.innerWidth, height = v?.height ?? window.innerHeight;
    const keyboard = document.body.classList.contains('composing');
    panel.style.width = `${Math.max(0, Math.min(keyboard ? width - 16 : 340, width - 16))}px`;
    panel.style.maxHeight = `${Math.max(0, height - 16)}px`;
    if (position && !keyboard) {
      const rect = panel.getBoundingClientRect();
      position.x = Math.max(x + 8, Math.min(position.x, x + width - rect.width - 8));
      position.y = Math.max(y + 8, Math.min(position.y, y + height - rect.height - 8));
      panel.style.left = `${position.x}px`; panel.style.top = `${position.y}px`; panel.style.bottom = 'auto';
    } else {
      panel.style.top = 'auto'; panel.style.left = `${x + width - panel.offsetWidth - 8}px`;
      panel.style.bottom = `${Math.max(8, window.innerHeight - y - height + 8)}px`;
    }
  };
  compact.addEventListener('click', () => {
    panel.classList.toggle('chat-compact');
    compact.setAttribute('aria-pressed', String(panel.classList.contains('chat-compact')));
    compact.title = panel.classList.contains('chat-compact') ? '展开聊天' : '缩小聊天'; fit();
  });
  head.style.touchAction = 'none';
  head.addEventListener('pointerdown', e => {
    if ((e.target as HTMLElement).closest('button,label,input') || document.body.classList.contains('composing')) return;
    const r = panel.getBoundingClientRect(); drag = {id:e.pointerId,x:e.clientX,y:e.clientY,left:r.left,top:r.top}; head.setPointerCapture(e.pointerId); e.preventDefault();
  });
  head.addEventListener('pointermove', e => { if (!drag || drag.id !== e.pointerId) return; position = {x:drag.left+e.clientX-drag.x,y:drag.top+e.clientY-drag.y}; fit(); });
  const end = (): void => { drag = null; }; head.addEventListener('pointerup',end); head.addEventListener('pointercancel',end);
  new MutationObserver(fit).observe(panel,{attributes:true,attributeFilter:['class']});
  window.addEventListener('resize',fit);window.visualViewport?.addEventListener('resize',fit);window.visualViewport?.addEventListener('scroll',fit);
  return fit;
}
