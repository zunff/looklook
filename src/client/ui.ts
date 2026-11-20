/** 三个页面共用的小工具 */

export type PillKind = '' | 'ok' | 'warn' | 'bad';

export function must<T extends Element = HTMLElement>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`找不到元素: ${selector}`);
  return el;
}

export function setPill(el: HTMLElement, text: string, kind: PillKind = ''): void {
  el.textContent = text;
  el.className = 'pill' + (kind ? ` ${kind}` : '');
}

let toastTimer: number | undefined;

/** 页面里没有 #toast 就自动造一个，省得每个 HTML 都写一遍 */
export function toast(text: string, ms = 3200): void {
  let el = document.querySelector<HTMLElement>('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), ms);
}

export function formatBitrate(bps: number | undefined): string {
  if (!Number.isFinite(bps) || !bps || bps <= 0) return '—';
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

export function isCoarsePointer(): boolean {
  return window.matchMedia('(pointer: coarse)').matches;
}

/** 屏幕共享只存在于桌面浏览器，手机上一律没有 getDisplayMedia */
export function canCaptureScreen(): boolean {
  return typeof navigator.mediaDevices?.getDisplayMedia === 'function';
}

export function canCaptureMic(): boolean {
  return typeof navigator.mediaDevices?.getUserMedia === 'function';
}

export function isSecureContextOk(): boolean {
  return window.isSecureContext === true;
}
