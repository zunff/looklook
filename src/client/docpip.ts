/**
 * Document Picture-in-Picture。
 *
 * 和 video.requestPictureInPicture() 的区别很关键：
 *   - 那个弹出去的是浏览器自己渲染的一块视频，样式完全不受我们控制，
 *     手机端对 MediaStream 经常直接黑屏，也没法加按钮、缩放手柄。
 *   - 这个给我们一个真正的独立窗口，但**文档是我们自己的** ——
 *     可以直接往里面塞 DOM 和我们的 CSS，长什么样、怎么缩放都由我们说了算。
 *
 * 仅 Chrome 116+ / Edge 桌面版支持；不支持的浏览器要优雅降级（把按钮藏掉）。
 */

interface DocumentPipApi {
  requestWindow?: (options?: { width?: number; height?: number; disallowReturnToOpener?: boolean }) => Promise<Window>;
}

function getApi(): DocumentPipApi | null {
  const api = (window as unknown as { documentPictureInPicture?: DocumentPipApi }).documentPictureInPicture;
  return api?.requestWindow ? api : null;
}

export function isDocPipSupported(): boolean {
  return getApi() !== null;
}

export interface DocPipOptions {
  title?: string;
  width?: number;
  height?: number;
}

/**
 * 把 video 搬进独立窗口。返回原来的父节点，方便调用方在关闭时还原。
 * 返回 null 表示不支持或失败。
 */
export async function openDocPip(
  video: HTMLVideoElement,
  options: DocPipOptions = {},
): Promise<{ close: () => void } | null> {
  const api = getApi();
  if (!api?.requestWindow) return null;

  let win: Window;
  try {
    win = await api.requestWindow({
      width: options.width ?? 340,
      height: options.height ?? 260,
      disallowReturnToOpener: false,
    });
  } catch {
    return null;
  }

  win.document.title = options.title ?? 'looklook';

  // 复用主文档的样式表：同源，直接 link 过去就行
  const link = win.document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '/styles.css';
  win.document.head.appendChild(link);

  win.document.body.className = 'docpip-body';

  const holder = win.document.createElement('div');
  holder.className = 'docpip-slot';

  const originalParent = video.parentElement;
  const originalNext = video.nextSibling;

  holder.appendChild(video);
  win.document.body.appendChild(holder);

  const close = (): void => {
    try {
      win.close();
    } catch {
      /* 已经关了 */
    }
  };

  // 窗口被关掉（用户点 X / 关窗）时把 video 搬回原位
  win.addEventListener('pagehide', () => {
    if (originalParent) {
      if (originalNext && originalNext.parentNode === originalParent) {
        originalParent.insertBefore(video, originalNext);
      } else {
        originalParent.insertBefore(video, originalParent.firstChild);
      }
    }
    holder.remove();
  });

  return { close };
}
