import * as React from 'react';
import { ACCOUNT_OFF, fetchAccount } from './account';
import type { AccountState } from './account';

/**
 * 账号状态只存一份，顶栏、账号页共用。
 * 登录 / 退出之后调用 refreshAccount()，所有订阅者立刻看到新状态。
 */
let state: AccountState | null = null;
let inflight: Promise<AccountState> | null = null;
const listeners = new Set<() => void>();

function publish(next: AccountState | null): void {
  state = next;
  for (const listener of listeners) listener();
}

export function getAccountSnapshot(): AccountState | null {
  return state;
}

export function loadAccount(force = false): Promise<AccountState> {
  if (!force && state) return Promise.resolve(state);
  if (!force && inflight) return inflight;
  inflight = fetchAccount()
    .then((next) => {
      publish(next);
      return next;
    })
    .catch(() => {
      publish(ACCOUNT_OFF);
      return ACCOUNT_OFF;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export function setAccount(next: AccountState): void {
  publish(next);
}

export async function refreshAccount(): Promise<AccountState> {
  return loadAccount(true);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** null 表示还没读完 */
export function useAccount(): AccountState | null {
  const snapshot = React.useSyncExternalStore(subscribe, getAccountSnapshot, getAccountSnapshot);
  React.useEffect(() => {
    void loadAccount();
  }, []);
  return snapshot;
}