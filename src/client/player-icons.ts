/** Lucide 开源图标；构建时从 lucide-static 提取本地 sprite（ISC/MIT）。 */
const icons = {
  play: 'play', pause: 'pause', mic: 'mic', micOff: 'mic-off',
  camera: 'video', cameraOff: 'video-off', volume: 'volume-2',
  chat: 'message-circle', smile: 'smile', eye: 'eye',
  pip: 'picture-in-picture-2', close: 'x', live: 'rotate-cw',
  landscape: 'rotate-ccw', fullscreen: 'maximize', info: 'info',
} as const;
export function setIcon(button: HTMLElement, name: keyof typeof icons, label: string): void {
  button.innerHTML = `<svg class="player-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="/icons/lucide.svg#${icons[name]}"></use></svg>`;
  button.title = label;
  button.setAttribute('aria-label', label);
}
