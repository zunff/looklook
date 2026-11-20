export {};

declare global {
  interface Window {
    /** 浏览器控制台里的只读排查快照，见 host.ts / watch.ts 末尾 */
    looklookDebug?: () => unknown;
  }
}
