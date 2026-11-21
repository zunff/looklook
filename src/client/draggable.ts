/** 页面内小窗：坐标始终相对容器，支持 iPhone CSS 横向舞台。 */
const MARGIN = 8;
export interface ResizeOptions { storageKey?: string; min?: number; max?: number }
export interface DraggableOptions { onDrop?: (left: number, top: number) => void }

function bounds(el: HTMLElement): HTMLElement { return el.offsetParent as HTMLElement ?? el.parentElement!; }
function point(el: HTMLElement, event: PointerEvent): { x: number; y: number } {
  const parent = bounds(el), rect = parent.getBoundingClientRect();
  if (document.body.classList.contains('forced-landscape') && parent.closest('#watch-stage')) {
    return { x: event.clientY - rect.top, y: rect.right - event.clientX };
  }
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}
function clamp(value: number, min: number, max: number): number { return Math.max(min, Math.min(value, Math.max(min, max))); }
function fit(el: HTMLElement): void {
  const parent = bounds(el);
  if (!parent.clientWidth || !parent.clientHeight || !el.offsetWidth) return;
  if (el.style.width) el.style.width = `${Math.min(el.offsetWidth, parent.clientWidth - 16, (parent.clientHeight - 16) * 4 / 3)}px`;
  if (el.classList.contains('is-detached')) {
    el.style.left = `${clamp(parseFloat(el.style.left) || 0, MARGIN, parent.clientWidth - el.offsetWidth - MARGIN)}px`;
    el.style.top = `${clamp(parseFloat(el.style.top) || 0, MARGIN, parent.clientHeight - el.offsetHeight - MARGIN)}px`;
  }
}
export function makeDraggable(el: HTMLElement, options: DraggableOptions = {}): void {
  let active = -1, start = { x: 0, y: 0 }, left = 0, top = 0;
  el.addEventListener('pointerdown', (event) => {
    if ((event.target as HTMLElement).closest('button, .pip-resize') || (event.pointerType === 'mouse' && event.button !== 0)) return;
    start = point(el, event); left = el.offsetLeft; top = el.offsetTop;
    el.style.left = `${left}px`; el.style.top = `${top}px`; el.style.right = 'auto'; el.style.bottom = 'auto';
    el.classList.add('is-detached', 'is-dragging'); active = event.pointerId;
    el.setPointerCapture(active); event.preventDefault();
  });
  el.addEventListener('pointermove', (event) => {
    if (event.pointerId !== active) return;
    const p = point(el, event), parent = bounds(el);
    el.style.left = `${clamp(left + p.x - start.x, MARGIN, parent.clientWidth - el.offsetWidth - MARGIN)}px`;
    el.style.top = `${clamp(top + p.y - start.y, MARGIN, parent.clientHeight - el.offsetHeight - MARGIN)}px`;
  });
  const finish = (event: PointerEvent): void => {
    if (event.pointerId !== active) return;
    active = -1; el.classList.remove('is-dragging');
    if (el.hasPointerCapture(event.pointerId)) el.releasePointerCapture(event.pointerId);
    options.onDrop?.(el.offsetLeft, el.offsetTop);
  };
  el.addEventListener('pointerup', finish); el.addEventListener('pointercancel', finish);
  window.addEventListener('resize', () => fit(el)); window.addEventListener('stagechange', () => fit(el));
}
export function makeResizable(el: HTMLElement, options: ResizeOptions = {}): void {
  const handle = document.createElement('div'); handle.className = 'pip-resize'; handle.setAttribute('aria-hidden', 'true'); el.appendChild(handle);
  const constrain = (width: number): number => {
    const parent = bounds(el);
    return clamp(width, options.min ?? 76, Math.min(options.max ?? 400, parent.clientWidth - 16, (parent.clientHeight - 16) * 4 / 3));
  };
  try {
    const saved = Number(localStorage.getItem(options.storageKey ?? ''));
    if (saved > 0) { el.style.width = `${saved}px`; el.style.maxWidth = 'none'; }
  } catch { /* 存储不可用不影响操作 */ }
  let active = -1, start = 0, width = 0;
  handle.addEventListener('pointerdown', (event) => {
    event.stopPropagation(); event.preventDefault(); active = event.pointerId; start = point(el, event).x; width = el.offsetWidth;
    handle.setPointerCapture(active); el.classList.add('is-resizing');
  });
  handle.addEventListener('pointermove', (event) => {
    if (event.pointerId !== active) return;
    el.style.width = `${constrain(width + point(el, event).x - start)}px`; el.style.maxWidth = 'none'; fit(el);
  });
  const finish = (event: PointerEvent): void => {
    if (event.pointerId !== active) return;
    active = -1; el.classList.remove('is-resizing');
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    try { if (options.storageKey) localStorage.setItem(options.storageKey, String(el.offsetWidth)); } catch { /* 可选持久化 */ }
  };
  handle.addEventListener('pointerup', finish); handle.addEventListener('pointercancel', finish);
  window.addEventListener('resize', () => fit(el)); window.addEventListener('stagechange', () => fit(el));
}
