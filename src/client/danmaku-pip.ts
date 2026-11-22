/**
 * 弹幕独立窗口（Document Picture-in-Picture）。
 *
 * 为什么需要它：房主经常是在**别的窗口**里看片（芒果TV 客户端、另一个浏览器窗口），
 * looklook 这个页面挂在后台，弹幕就看不见了。网页没法往别人的窗口上画东西
 * （浏览器的安全模型不允许），但可以把弹幕搬进一个**系统级置顶**的小窗口，
 * 浮在那个视频窗口上面 —— 浏览器本体可以最小化/后台，采集和弹幕都照常。
 *
 * 样式是内联写死的，不依赖主文档的 CSS：PiP 窗口是独立文档，
 * 复用样式表要么 404、要么被构建后的哈希路径坑到。
 */

interface DocumentPipApi {
  requestWindow?: (options?: { width?: number; height?: number; disallowReturnToOpener?: boolean }) => Promise<Window>;
}

function getApi(): DocumentPipApi | null {
  const api = (window as unknown as { documentPictureInPicture?: DocumentPipApi }).documentPictureInPicture;
  return api?.requestWindow ? api : null;
}

export function isDanmakuPipSupported(): boolean {
  return getApi() !== null;
}

export interface DanmakuPipHandle {
  spawn: (text: string) => void;
  close: () => void;
  isOpen: () => boolean;
}

const STYLE = `
  html, body { margin: 0; height: 100%; overflow: hidden; }
  /* 窗口本身不支持透明（浏览器不给系统窗口做 alpha），
     所以用接近纯黑的底色把存在感压到最低，别用灰底晃眼睛 */
  body {
    background: #050506;
    color: #f4f4f5;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  .hint {
    position: absolute; left: 10px; bottom: 6px;
    font-size: 10.5px; color: rgb(255 255 255 / 0.3);
    letter-spacing: .02em; pointer-events: none;
    transition: opacity .8s ease; opacity: 1;
  }
  .hint.gone { opacity: 0; }
  .layer { position: absolute; inset: 0; overflow: hidden; }
  .item {
    position: absolute; left: 100%; white-space: nowrap;
    font-size: 17px; font-weight: 600; color: #fff;
    text-shadow: 0 1px 3px rgb(0 0 0 / .95), 0 0 12px rgb(0 0 0 / .6);
    will-change: transform;
    animation: fly linear forwards;
    pointer-events: none;
  }
  @keyframes fly {
    from { transform: translateX(0); }
    to { transform: translateX(var(--distance, -100vw)); }
  }
`;

/**
 * 打开弹幕浮窗。必须在用户手势里调用（浏览器要求）。
 * 返回 null 表示这个浏览器不支持（只有桌面版 Chrome / Edge 116+ 有）。
 */
export async function openDanmakuPip(
  title = '弹幕',
  /** 窗口被用户关掉时回调（按钮状态要跟着复位） */
  onClose?: () => void,
): Promise<DanmakuPipHandle | null> {
  const api = getApi();
  if (!api?.requestWindow) return null;

  let win: Window;
  try {
    // 默认做成一条窄带：不挡视频，需要时自己拉大
    win = await api.requestWindow({ width: 480, height: 150, disallowReturnToOpener: false });
  } catch {
    return null;
  }

  win.document.title = `looklook ${title}`;
  const style = win.document.createElement('style');
  style.textContent = STYLE;
  win.document.head.appendChild(style);

  const layer = win.document.createElement('div');
  layer.className = 'layer';
  const hint = win.document.createElement('div');
  hint.className = 'hint';
  hint.textContent = '可拖动 / 拉边框调整大小';
  win.document.body.append(layer, hint);
  // 提示看几秒就淡掉，鼠标移上去再出来
  const fadeHint = setTimeout(() => hint.classList.add('gone'), 4000);
  win.document.body.addEventListener('pointerenter', () => {
    window.clearTimeout(fadeHint);
    hint.classList.remove('gone');
  });
  win.document.body.addEventListener('pointerleave', () => hint.classList.add('gone'));

  /** 每条弹幕占一条泳道，撑满就丢弃（完整内容仍在聊天记录里） */
  const laneUntil: number[] = [];
  let closed = false;
  win.addEventListener('pagehide', () => {
    if (closed) return;
    closed = true;
    onClose?.();
  });

  const spawn = (text: string): void => {
    if (closed) return;
    const width = layer.clientWidth || win.innerWidth;
    const height = layer.clientHeight || win.innerHeight;
    if (!width || !height) return;

    const laneHeight = 30;
    const lanes = Math.max(1, Math.floor((height - 20) / laneHeight));
    const now = performance.now();
    let lane = -1;
    for (let index = 0; index < lanes; index += 1) {
      if ((laneUntil[index] ?? 0) <= now) {
        lane = index;
        break;
      }
    }
    if (lane < 0) return;

    const item = win.document.createElement('span');
    item.className = 'item';
    item.textContent = String(text).slice(0, 100);
    item.style.top = `${10 + lane * laneHeight}px`;
    layer.appendChild(item);

    const distance = width + item.offsetWidth;
    const duration = (distance / 90) * 1000;
    item.style.setProperty('--distance', `-${distance}px`);
    item.style.animationDuration = `${duration}ms`;
    // 这条泳道要等上一条尾巴离开屏幕才空出来
    laneUntil[lane] = now + (item.offsetWidth / 90) * 1000 + 600;
    item.addEventListener('animationend', () => item.remove());
  };

  return {
    spawn,
    close: () => {
      closed = true;
      try {
        win.close();
      } catch {
        /* 已经关了 */
      }
    },
    isOpen: () => !closed,
  };
}
