/**
 * 打字聊天 + 表情 + 历史记录。
 *
 * 消息走的是既有的信令 WebSocket（服务端原样转发），所以不需要任何额外通道。
 * 历史存在 localStorage，按房间号隔离，刷新页面也还在。
 */

export interface ChatMessage {
  text: string;
  mine: boolean;
  at: number;
}

export interface ChatOptions {
  roomId: string;
  listEl: HTMLElement;
  formEl: HTMLFormElement;
  inputEl: HTMLInputElement;
  emojiBtn: HTMLButtonElement;
  emojiPanel: HTMLElement;
  danmakuCheckbox: HTMLInputElement;
  /** 空列表时显示的占位 */
  emptyEl?: HTMLElement | null;
  onSend: (text: string, useDanmaku: boolean) => void;
  canSend?: () => boolean;
  onSubmitted?: () => void;
}

const MAX_LENGTH = 300;
const MAX_HISTORY = 200;
const STORAGE_PREFIX = 'looklook.chat.';

const EMOJIS = [
  '😂', '🤣', '😍', '🥰', '😘', '😎', '🤔', '😅', '😭', '😡',
  '😱', '🥳', '😴', '🤤', '🙃', '😏', '👍', '👎', '👏', '🙏',
  '💪', '🤝', '❤️', '💔', '🔥', '✨', '🎉', '🍿', '🍺', '☕',
  '🎬', '📺', '💤', '🐶', '🐱', '🌸', '⭐', '🌈', '🎵', '✅',
];

/** 纯表情（没有文字和数字）就放大显示 */
function isEmojiOnly(text: string): boolean {
  if (!text) return false;
  return !/[\p{L}\p{N}]/u.test(text);
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export class Chat {
  private readonly opts: ChatOptions;
  private messages: ChatMessage[] = [];
  private stickToBottom = true;
  private composing = false;
  private compositionEndedAt = -Infinity;

  constructor(opts: ChatOptions) {
    this.opts = opts;
    this.load();
    this.render();
    this.buildEmojiPanel();
    this.bind();
  }

  get lastText(): string {
    return this.messages[this.messages.length - 1]?.text ?? '';
  }

  /** 收到对端消息。对端可以被改造成恶意客户端，这里不信任任何字段 */
  receive(text: string, at: number): void {
    const safeText = String(text ?? '').slice(0, MAX_LENGTH);
    if (!safeText) return;
    const safeAt = Number.isFinite(at) ? at : Date.now();
    this.push({ text: safeText, mine: false, at: safeAt });
  }

  focusInput(): void {
    try { this.opts.inputEl.focus({ preventScroll: true }); }
    catch { this.opts.inputEl.focus(); }
  }

  // 在失焦和 iOS 键盘收起之前操作；随后的兼容 click 只消费，不再执行。
  private bindPress(button: HTMLButtonElement, action: () => void): void {
    let pressed = false;
    const press = (event: Event): void => {
      if (typeof PointerEvent !== 'undefined' && event instanceof PointerEvent && (!event.isPrimary || event.button !== 0)) return;
      event.preventDefault();
      event.stopPropagation();
      pressed = true;
      // 发送/表情使布局改变时，兼容 click 可能落到下方视频，不能只在原按钮拦截。
      const clear = (): void => {
        document.removeEventListener('click', swallow, true);
        document.removeEventListener('pointerdown', clear, true);
        document.removeEventListener('touchstart', clear, true);
        document.removeEventListener('keydown', clear, true);
        pressed = false;
      };
      const swallow = (click: MouseEvent): void => { click.preventDefault(); click.stopImmediatePropagation(); clear(); };
      document.addEventListener('click', swallow, true);
      if (typeof PointerEvent !== 'undefined') document.addEventListener('pointerdown', clear, true);
      else document.addEventListener('touchstart', clear, true);
      document.addEventListener('keydown', clear, true);
      window.setTimeout(clear, 700);
      action();
    };
    if ('PointerEvent' in window) button.addEventListener('pointerdown', press);
    else button.addEventListener('touchstart', press, { passive: false });
    button.addEventListener('keydown', () => { pressed = false; });
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!pressed) action(); // 键盘 / 辅助技术，以及无 pointer 的鼠标。
      pressed = false;
    });
  }

  // -------------------------------------------------------------- 内部

  private bind(): void {
    const input = this.opts.inputEl;
    input.addEventListener('compositionstart', () => { this.composing = true; });
    input.addEventListener('compositionend', () => {
      this.composing = false;
      this.compositionEndedAt = performance.now();
    });
    input.addEventListener('keydown', (event) => {
      // Safari 有时先发 compositionend，再发用于确认候选词的 Enter。
      if (event.key === 'Enter' && (event.isComposing || event.keyCode === 229 ||
          this.composing || performance.now() - this.compositionEndedAt < 50)) event.preventDefault();
    });
    this.opts.formEl.addEventListener('submit', (event) => {
      event.preventDefault();
      this.submit();
    });
    const send = this.opts.formEl.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (send) this.bindPress(send, () => this.submit());

    this.bindPress(this.opts.emojiBtn, () => {
      this.opts.emojiPanel.classList.toggle('hidden');
      this.focusInput();
    });

    // 点别处收起表情面板
    document.addEventListener('click', (event) => {
      if (this.opts.emojiPanel.classList.contains('hidden')) return;
      const target = event.target as Node;
      if (this.opts.formEl.contains(target)) return;
      this.opts.emojiPanel.classList.add('hidden');
    });

    // 用户往上翻的时候不要自动滚到底
    this.opts.listEl.addEventListener('scroll', () => {
      const el = this.opts.listEl;
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      this.stickToBottom = distance < 60;
    });
  }

  private submit(): void {
    if (this.composing) return;
    const text = this.opts.inputEl.value.trim().slice(0, MAX_LENGTH);
    if (!text || this.opts.canSend?.() === false) return;

    this.push({ text, mine: true, at: Date.now() });
    this.opts.onSend(text, this.opts.danmakuCheckbox.checked);
    this.opts.inputEl.value = '';
    this.opts.emojiPanel.classList.add('hidden');
    this.opts.onSubmitted?.();
  }

  private push(message: ChatMessage): void {
    this.messages.push(message);
    if (this.messages.length > MAX_HISTORY) this.messages.splice(0, this.messages.length - MAX_HISTORY);
    this.persist();
    this.render();
  }

  private buildEmojiPanel(): void {
    const panel = this.opts.emojiPanel;
    panel.textContent = '';
    for (const emoji of EMOJIS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'emoji-btn';
      btn.textContent = emoji;
      this.bindPress(btn, () => {
        if (this.composing) return;
        const input = this.opts.inputEl;
        const start = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? start;
        if (input.value.length - (end - start) + emoji.length > MAX_LENGTH) return;
        input.setRangeText(emoji, start, end, 'end');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        this.focusInput();
      });
      panel.appendChild(btn);
    }
  }

  private render(): void {
    const list = this.opts.listEl;
    list.textContent = '';

    if (this.messages.length === 0) {
      if (this.opts.emptyEl) {
        this.opts.emptyEl.classList.remove('hidden');
        list.appendChild(this.opts.emptyEl);
      }
    } else {
      this.opts.emptyEl?.classList.add('hidden');
      for (const message of this.messages) {
        list.appendChild(this.renderOne(message));
      }
    }

    if (this.stickToBottom) list.scrollTop = list.scrollHeight;
  }

  private renderOne(message: ChatMessage): HTMLElement {
    const row = document.createElement('div');
    row.className = 'chat-msg' + (message.mine ? ' mine' : '');

    const bubble = document.createElement('div');
    // 全程用 textContent —— 聊天内容绝对不能拼 HTML
    bubble.className = 'chat-bubble' + (isEmojiOnly(message.text) ? ' emoji-only' : '');
    bubble.textContent = message.text;

    const time = document.createElement('span');
    time.className = 'chat-time';
    time.textContent = formatTime(message.at);

    row.appendChild(bubble);
    row.appendChild(time);
    return row;
  }

  private load(): void {
    try {
      const raw = localStorage.getItem(STORAGE_PREFIX + this.opts.roomId);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.messages = parsed.filter(
          (m): m is ChatMessage =>
            typeof m === 'object' && m !== null && typeof (m as ChatMessage).text === 'string',
        );
      }
    } catch {
      /* 存的东西坏了就当没有 */
    }
  }

  private persist(): void {
    try {
      localStorage.setItem(STORAGE_PREFIX + this.opts.roomId, JSON.stringify(this.messages));
    } catch {
      /* 隐私模式下写不进去，忽略 */
    }
  }
}

/** 弹幕：从右往左飘过画面 */
export class Danmaku {
  private readonly layer: HTMLElement;
  private laneUntil: number[] = [];

  constructor(layer: HTMLElement) {
    this.layer = layer;
  }

  get enabled(): boolean {
    return !this.layer.classList.contains('hidden');
  }

  setEnabled(on: boolean): void {
    this.layer.classList.toggle('hidden', !on);
    if (!on) { this.layer.replaceChildren(); this.laneUntil = []; }
  }

  spawn(text: string, small = false): void {
    if (!this.enabled || !this.layer.clientWidth || !this.layer.clientHeight) return;
    const lanes = Math.max(1, Math.floor(this.layer.clientHeight * 0.65 / 34));
    const now = performance.now();
    const lane = Array.from({ length: lanes }, (_, i) => i).find((i) => (this.laneUntil[i] ?? 0) <= now);
    if (lane === undefined) return; // 不让密集消息互相覆盖，完整消息仍留在聊天记录。
    const el = document.createElement('span');
    el.className = 'danmaku' + (small ? ' small' : '');
    el.textContent = String(text).slice(0, 100);
    el.style.top = `${8 + lane * 34}px`;
    this.layer.appendChild(el);
    const distance = this.layer.clientWidth + el.offsetWidth;
    const duration = distance / 90 * 1000; // 恒定像素速度，后面的弹幕不会追尾。
    el.style.setProperty('--danmaku-distance', `${-distance}px`);
    el.style.animationDuration = `${duration}ms`;
    this.laneUntil[lane] = now + (el.offsetWidth + 36) / 90 * 1000;
    const remove = (): void => { el.remove(); };
    el.addEventListener('animationend', remove, { once: true });
    window.setTimeout(remove, duration + 1000); // reduced-motion 下也能清理。
    if (this.layer.childElementCount > 40) this.layer.firstElementChild?.remove();
  }
}
