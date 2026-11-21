import * as React from 'react';

/**
 * 播放器控制条的自动隐藏：鼠标一动就出现，静止一段时间后隐去。
 * pinned 用来在弹层打开、正在输入时把控制条按住。
 */
export function useIdleTimer(idleMs = 2800) {
  const [idle, setIdle] = React.useState(false);
  const timer = React.useRef(0);
  const pinned = React.useRef(false);

  const bump = React.useCallback(() => {
    setIdle(false);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      if (!pinned.current) setIdle(true);
    }, idleMs);
  }, [idleMs]);

  const setPinned = React.useCallback(
    (next: boolean) => {
      pinned.current = next;
      window.clearTimeout(timer.current);
      if (next) setIdle(false);
      else bump();
    },
    [bump],
  );

  /** 立刻收起（点画面切换用），不等倒计时 */
  const hideNow = React.useCallback(() => {
    window.clearTimeout(timer.current);
    setIdle(true);
  }, []);

  React.useEffect(() => {
    bump();
    return () => window.clearTimeout(timer.current);
  }, [bump]);

  return { idle, bump, hideNow, setPinned };
}