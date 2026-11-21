export const EMOJIS = [
  '😂', '🤣', '😍', '🥰', '😘', '😎', '🤔', '😅', '😭', '😡',
  '😱', '🥳', '😴', '🤤', '🙃', '😏', '👍', '👎', '👏', '🙏',
  '💪', '🤝', '❤️', '💔', '🔥', '✨', '🎉', '🍿', '🍺', '☕',
  '🎬', '📺', '💤', '🐶', '🐱', '🌸', '⭐', '🌈', '🎵', '✅',
];

/** 纯表情（没有文字和数字）就放大显示 */
export function isEmojiOnly(text: string): boolean {
  return !!text && !/[\p{L}\p{N}]/u.test(text);
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}