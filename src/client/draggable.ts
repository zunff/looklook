/**
 * 让一个绝对定位的元素可以拖动，并始终留在视口内。
 *
 * 关键点：元素默认是用 right/bottom 锚定的（贴右下角），拖动时要先算出当前的
 * 实际位置，改写成 left/top 锚定，否则一拖就会跳。所以第一次按下时会 detach()。
 */

const MARGIN = 8;
const MIN_PIP = 96;
const MAX_PIP = 560;

export interface ResizeOptions {
  storageKey?: string;
  min?: number;
  max?: number;
}

/**
 * 给元素右下角挂一个缩放手柄。
 *
 * 元素本身用 aspect-ratio 撑高度，所以这里只改 width 就够了。
 * CSS 里 .pip-slot 有 max-width，放大时要显式解除，否则拖不动。
 */
export function makeResizable(el: HTMLElement, options: ResizeOptions = {}): void {
  const min = options.min ?? MIN_PIP;
  const max = options.max ?? MAX_PIP;

  const handle = document.createElement('div');
  handle.className = 'pip-resize';
  handle.setAttribute('aria-hidden', 'true');
  el.appendChild(handle);

  const clamp = (value: number): number =>
    Math.min(Math.max(value, min), Math.min(max, window.innerWidth - 24));

  // 恢复上次的大小
  if (options.storageKey) {
    const saved = Number.parseFloat(localStorage.getItem(options.storageKey) ?? '');
    if (Number.isFinite(saved) && saved > 0) {
      el.style.width = `${clamp(saved)}px`;
      el.style.maxWidth = 'none';
    }
  }

  let resizing = false;
  let pointerId = -1;
  let startX = 0;
  let startWidth = 0;

  handle.addEventListener('pointerdown', (event: PointerEvent) => {
    // 不要冒泡给拖动逻辑，否则一按就跟着跑
    event.stopPropagation();
    event.preventDefault();

    resizing = true;
    pointerId = event.pointerId;
    startX = event.clientX;
    startWidth = el.offsetWidth;
    handle.setPointerCapture(event.pointerId);
    el.classList.add('is-resizing');
  });

  handle.addEventListener('pointermove', (event: PointerEvent) => {
    if (!resizing || event.pointerId !== pointerId) return;
    const next = clamp(startWidth + (event.clientX - startX));
    el.style.width = `${next}px`;
    el.style.maxWidth = 'none';
  });

  const finish = (event: PointerEvent): void => {
    if (!resizing || event.pointerId !== pointerId) return;
    resizing = false;
    pointerId = -1;
    el.classList.remove('is-resizing');
    try {
      handle.releasePointerCapture(event.pointerId);
    } catch {
      /* 已经释放 */
    }
    if (options.storageKey) {
      localStorage.setItem(options.storageKey, String(Math.round(el.offsetWidth)));
    }
  };

  handle.addEventListener('pointerup', finish);
  handle.addEventListener('pointercancel', finish);

  // 旋转屏幕后可能超出视口，收回来
  window.addEventListener('resize', () => {
    if (!el.style.width) return;
    el.style.width = `${clamp(el.offsetWidth)}px`;
  });
}

export interface DraggableOptions {
  /** 拖动结束后回调（用于持久化或调整别的元素） */
  onDrop?: (left: number, top: number) => void;
}

export function makeDraggable(el: HTMLElement, options: DraggableOptions = {}): void {
  let dragging = false;
  let pointerId = -1;
  let startX = 0;
  let startY = 0;
  let originLeft = 0;
  let originTop = 0;

  const clamp = (value: number, min: number, max: number): number =>
    Math.min(Math.max(value, min), Math.max(min, max));

  function detachTo(rect: DOMRect): void {
    el.style.left = `${rect.left}px`;
    el.style.top = `${rect.top}px`;
    el.style.right = 'auto';
    el.style.bottom = 'auto';
    el.classList.add('is-detached');
  }

  el.addEventListener('pointerdown', (event: PointerEvent) => {
    // 点到按钮上就别拖了
    if ((event.target as HTMLElement).closest('button')) return;
    if (event.button !== 0 && event.pointerType === 'mouse') return;

    detachTo(el.getBoundingClientRect());

    dragging = true;
    pointerId = event.pointerId;
    startX = event.clientX;
    startY = event.clientY;
    originLeft = Number.parseFloat(el.style.left) || 0;
    originTop = Number.parseFloat(el.style.top) || 0;

    el.classList.add('is-dragging');
    el.setPointerCapture(event.pointerId);
    event.preventDefault();
  });

  el.addEventListener('pointermove', (event: PointerEvent) => {
    if (!dragging || event.pointerId !== pointerId) return;

    const maxLeft = window.innerWidth - el.offsetWidth - MARGIN;
    const maxTop = window.innerHeight - el.offsetHeight - MARGIN;

    const left = clamp(originLeft + (event.clientX - startX), MARGIN, maxLeft);
    const top = clamp(originTop + (event.clientY - startY), MARGIN, maxTop);

    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  });

  const finish = (event: PointerEvent): void => {
    if (!dragging || event.pointerId !== pointerId) return;
    dragging = false;
    pointerId = -1;
    el.classList.remove('is-dragging');
    try {
      el.releasePointerCapture(event.pointerId);
    } catch {
      /* 已经释放了 */
    }
    options.onDrop?.(Number.parseFloat(el.style.left) || 0, Number.parseFloat(el.style.top) || 0);
  };

  el.addEventListener('pointerup', finish);
  el.addEventListener('pointercancel', finish);

  // 视口变化（旋转、全屏切换）后把元素拉回可视范围
  window.addEventListener('resize', () => {
    if (!el.classList.contains('is-detached')) return;
    const maxLeft = window.innerWidth - el.offsetWidth - MARGIN;
    const maxTop = window.innerHeight - el.offsetHeight - MARGIN;
    el.style.left = `${clamp(Number.parseFloat(el.style.left) || 0, MARGIN, maxLeft)}px`;
    el.style.top = `${clamp(Number.parseFloat(el.style.top) || 0, MARGIN, maxTop)}px`;
  });
}
