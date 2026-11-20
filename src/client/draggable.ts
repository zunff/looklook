/**
 * 让一个绝对定位的元素可以拖动，并始终留在视口内。
 *
 * 关键点：元素默认是用 right/bottom 锚定的（贴右下角），拖动时要先算出当前的
 * 实际位置，改写成 left/top 锚定，否则一拖就会跳。所以第一次按下时会 detach()。
 */

const MARGIN = 8;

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
