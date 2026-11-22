/**
 * 输出音量控制 + iOS 上的音频总线路由。
 *
 * 桌面浏览器和 Android 直接设 `HTMLMediaElement.volume` 就够了，这里一个节点都不建。
 *
 * iOS Safari 有两个坑，把我们逼到了 Web Audio：
 *   1. `HTMLMediaElement.volume` 是只读的，赋值被静默忽略 —— 音量条怎么拖都没反应；
 *   2. 元素里播的是 WebRTC 远端流时，`createMediaElementSource()` 拿不到声音
 *      （WebKit 里远端流的音频不走元素那条管线），本意是"接进增益图调音量"，
 *      结果是把声音接没了，而且只有切一次后台再回来才会恢复。
 * 所以 iOS 上不碰媒体元素：把 `MediaStream` 直接接进 GainNode → destination，
 * 元素自己 `muted` 只负责画面。这条路既绕开了自动播放限制（上下文在手势里起过
 * 就能一直播），也让音量真的可调。
 *
 * 两个生命周期问题得自己兜住：
 *   - `AudioContext` 必须在用户手势里创建/恢复，起不来就退回元素播放（系统音量键）；
 *   - 切后台、来电会让上下文被挂起，回来之后图里的源节点可能再也出不了声 ——
 *     所以恢复时要顺便把整张图重建一遍，别让用户自己去后台切一圈才听得见。
 */

/** 混音分组：语音和画面分开，画面要能单独压低 */
export type MixGroup = 'voice' | 'media';

interface Mixed {
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  group: MixGroup;
}

export class VolumeGain {
  private ctx: AudioContext | null = null;
  /** 已经接进图的流 */
  private mixed = new Map<MediaStream, Mixed>();
  /** 想放出来的流：上下文还没起来时先记着，起来了再一次性接上 */
  private wanted = new Map<MediaStream, MixGroup>();
  /** 单路系数（画面在对方说话时压低），不登记就是 1 */
  private factors = new Map<MediaStream, number>();
  private volume = 1;
  private failed = false;
  /** 上下文被挂起过：图里的节点可能已经哑了，恢复时要重建 */
  private stale = false;
  /** 连续几次手势都没把上下文叫起来：下次干脆推倒重来（iOS 上重建往往就好了） */
  private attempts = 0;
  /** 这个上下文已经用静音音源"踢"过一脚了（有些 iOS 版本要这一下才肯出声） */
  private kicked = false;

  /** true 表示这个平台需要走 Web Audio；false 表示元素音量本来就够用 */
  readonly needsWebAudio: boolean;

  constructor(needsWebAudio: boolean) {
    this.needsWebAudio = needsWebAudio;
  }

  /** 增益图是否已经在跑（能在界面上如实显示"能调"） */
  get ready(): boolean {
    if (!this.needsWebAudio) return true;
    return !this.failed && this.ctx?.state === 'running';
  }

  /** 必须在用户手势里调用（iOS 要求上下文由手势创建/恢复） */
  async ensure(): Promise<boolean> {
    if (!this.needsWebAudio) return true;
    try {
      // 连着两次都没起来：把旧上下文扔掉，在这一次手势里重建一个。
      // iOS 上"创建时就被卡住"的上下文本就救不回来，重建比死等有效。
      if (this.ctx && this.ctx.state !== 'running' && this.attempts >= 2) this.discardContext();
      if (!this.ctx) {
        const Ctor =
          window.AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctor) {
          // 真的没有 Web Audio：这条平台不用再试了
          this.failed = true;
          return false;
        }
        const ctx = new Ctor();
        this.ctx = ctx;
        this.kicked = false;
        ctx.onstatechange = () => {
          // 被系统挂起（切后台/来电）：恢复时得重建整张图
          if (this.ctx?.state !== 'running') this.stale = true;
        };
      }
      if (this.ctx.state !== 'running') {
        const started = await this.waitRunning();
        // 起不来不判死刑：iOS 上经常要用户多点一下才肯给音频会话，
        // 上层下一次手势会再调一次，期间声音继续走媒体元素
        if (!started) {
          this.attempts += 1;
          return false;
        }
      }
      this.attempts = 0;
      this.kick();
      // 上下文活了：把登记的流一次性接上（刚重建过就重接一遍）
      this.sync();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 用一个 1 帧的静音音源"踢"一下。
   * 部分 iOS 版本里上下文 state 是 running 但音频会话还没激活，
   * 播一次静音 buffer 就真的通了（老 iOS 上的经典做法）。
   */
  private kick(): void {
    const ctx = this.ctx;
    if (!ctx || this.kicked) return;
    this.kicked = true;
    try {
      const buffer = ctx.createBuffer(1, 1, 22050);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(0);
    } catch {
      /* 踢不动就算了，不影响正常路径 */
    }
  }

  /** 丢掉当前上下文（它已经救不回来了） */
  private discardContext(): void {
    for (const item of this.mixed.values()) this.unmix(item);
    this.mixed.clear();
    const ctx = this.ctx;
    this.ctx = null;
    this.stale = false;
    this.kicked = false;
    if (ctx) void ctx.close().catch(() => {});
  }

  /**
   * 等上下文真的变成 running。
   *
   * 直接 `await resume()` 之后立刻读 `state` 会误判：iOS 上 promise 有时比
   * 状态更新先到。所以以 statechange 为准，超时就先认输（下次手势再试）。
   */
  private waitRunning(ms = 1000): Promise<boolean> {
    const ctx = this.ctx;
    if (!ctx) return Promise.resolve(false);
    if (ctx.state === 'running') return Promise.resolve(true);
    // 极简实现/测试替身没有事件接口时，退回「resume 之后看一眼」
    if (typeof ctx.addEventListener !== 'function') {
      return Promise.resolve()
        .then(() => ctx.resume())
        .then(
          () => ctx.state === 'running',
          () => ctx.state === 'running',
        );
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx.removeEventListener('statechange', onChange);
        resolve(ok);
      };
      const onChange = (): void => {
        if (ctx.state === 'running') done(true);
      };
      const timer = setTimeout(() => done(ctx.state === 'running'), ms);
      ctx.addEventListener('statechange', onChange);
      void ctx.resume().catch(() => {
        /* 被拦下就等超时；下次手势再试 */
      });
    });
  }

  /**
   * 从后台回来 / 被来电打断之后调用：恢复上下文并把图重建一遍。
   * 不调用的话 iOS 上经常是"图片在动、声音没了"。
   */
  async resume(): Promise<boolean> {
    if (!this.needsWebAudio) return true;
    const ok = await this.ensure();
    if (ok && this.stale) this.sync();
    return ok;
  }

  /** 把一路流接进来（幂等）。上下文没起来时只登记，起来后再接 */
  attach(stream: MediaStream | null | undefined, group: MixGroup): void {
    if (!stream || !this.needsWebAudio) return;
    this.wanted.set(stream, group);
    this.sync();
  }

  detach(stream: MediaStream | null | undefined): void {
    if (!stream) return;
    this.wanted.delete(stream);
    this.factors.delete(stream);
    const item = this.mixed.get(stream);
    if (item) {
      this.unmix(item);
      this.mixed.delete(stream);
    }
  }

  /** 只保留这一组里的这些流，其它的拆掉（换流/关麦时不用自己算差集） */
  retain(group: MixGroup, streams: Array<MediaStream | null | undefined>): void {
    if (!this.needsWebAudio) return;
    const keep = new Set(streams.filter((stream): stream is MediaStream => !!stream));
    for (const stream of keep) this.wanted.set(stream, group);
    for (const [stream, item] of [...this.wanted]) {
      if (item !== group || keep.has(stream)) continue;
      this.detach(stream);
    }
    this.sync();
  }

  detachAll(): void {
    for (const stream of [...this.wanted.keys()]) this.detach(stream);
    for (const item of this.mixed.values()) this.unmix(item);
    this.mixed.clear();
    this.factors.clear();
  }

  setVolume(value: number): void {
    this.volume = clamp(value);
    this.applyAll();
  }

  /**
   * 单路系数：视频要随「对方说话了」自动压低，对方语音本身不能跟着变小。
   * 传 null 取消（回到跟随总音量）。
   */
  setStreamFactor(stream: MediaStream | null | undefined, factor: number | null): void {
    if (!stream) return;
    if (factor === null) this.factors.delete(stream);
    else this.factors.set(stream, clamp(factor));
    const item = this.mixed.get(stream);
    if (item) item.gain.gain.value = this.gainFor(stream);
  }

  get current(): number {
    return this.volume;
  }

  /** 一行诊断：给「连接详情」看，别让人对着没声音的屏幕猜 */
  describe(): string {
    if (!this.needsWebAudio) return '音频：元素音量（桌面 / Android）';
    const state = this.ctx ? this.ctx.state : '未创建';
    return `音频图：${state} · 已接 ${this.mixed.size} 路 · 音量 ${Math.round(this.volume * 100)}%`;
  }

  // -------------------------------------------------------------- 内部

  private gainFor(stream: MediaStream): number {
    return clamp(this.volume * (this.factors.get(stream) ?? 1));
  }

  /** 让图里的节点和 wanted 对上（幂等，可以随便多调） */
  private sync(): void {
    if (!this.needsWebAudio) return;
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;

    if (this.stale) {
      // 上下文挂起过：旧节点多半已经不出声了，拆掉重建
      for (const item of this.mixed.values()) this.unmix(item);
      this.mixed.clear();
      this.stale = false;
    }

    for (const [stream, group] of this.wanted) {
      if (this.mixed.has(stream)) continue;
      this.mix(stream, group);
    }
    for (const [stream, item] of [...this.mixed]) {
      if (this.wanted.has(stream)) continue;
      this.unmix(item);
      this.mixed.delete(stream);
    }
    this.applyAll();
  }

  private mix(stream: MediaStream, group: MixGroup): void {
    const ctx = this.ctx;
    if (!ctx) return;
    try {
      const source = ctx.createMediaStreamSource(stream);
      const gain = ctx.createGain();
      gain.gain.value = this.gainFor(stream);
      source.connect(gain).connect(ctx.destination);
      this.mixed.set(stream, { source, gain, group });
    } catch {
      // 流可能已经被关掉了，忽略即可，下次 sync 再说
    }
  }

  private unmix(item: Mixed): void {
    try {
      item.source.disconnect();
      item.gain.disconnect();
    } catch {
      /* 已经断了就算了 */
    }
  }

  private applyAll(): void {
    for (const [stream, item] of this.mixed) item.gain.gain.value = this.gainFor(stream);
  }
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, value));
}