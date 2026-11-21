/** 账号相关的请求集中在这里，页面和顶栏都用同一套。 */

export interface AccountUser {
  id: number;
  username: string;
  role: 'user' | 'admin';
}

export interface AccountState {
  /** 服务端是否配置了数据库；没配置就等于没有账号体系 */
  enabled: boolean;
  user: AccountUser | null;
  sessionDays: number;
}

export interface ManagedRoom {
  id: string;
  name: string;
  createdAt: number;
  viewerCount: number;
  hostOnline: boolean;
  owner: string | null;
}

export const ACCOUNT_OFF: AccountState = { enabled: false, user: null, sessionDays: 0 };

function parseUser(value: unknown): AccountUser | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.username !== 'string' || !raw.username) return null;
  const id = Number(raw.id);
  const role = raw.role === 'admin' ? 'admin' : 'user';
  return { id: Number.isFinite(id) ? id : 0, username: raw.username, role };
}

async function request(path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`/api/account/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    headers: body === undefined
      ? { accept: 'application/json' }
      : { accept: 'application/json', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : `请求失败（HTTP ${res.status}）`);
  return data;
}

export async function fetchAccount(): Promise<AccountState> {
  try {
    const res = await fetch('/api/account/me', {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    });
    if (res.status === 503) return ACCOUNT_OFF;
    if (!res.ok) return { enabled: true, user: null, sessionDays: 0 };
    const data = (await res.json()) as { user?: unknown; sessionDays?: unknown };
    const days = Number(data?.sessionDays);
    return {
      enabled: true,
      user: parseUser(data?.user),
      sessionDays: Number.isFinite(days) && days > 0 ? days : 30,
    };
  } catch {
    return ACCOUNT_OFF;
  }
}

export async function login(username: string, password: string): Promise<AccountState> {
  await request('login', { username, password });
  return fetchAccount();
}

export async function register(username: string, password: string): Promise<AccountState> {
  await request('register', { username, password });
  return fetchAccount();
}

export async function logout(): Promise<void> {
  await request('logout', {});
}

export async function listRooms(): Promise<ManagedRoom[]> {
  const data = (await request('rooms')) as { rooms?: ManagedRoom[] };
  return Array.isArray(data.rooms) ? data.rooms : [];
}

export async function claimRoom(roomId: string, hostKey: string): Promise<void> {
  await request(`rooms/${encodeURIComponent(roomId)}/claim`, { hostKey });
}

export async function deleteRoom(roomId: string, confirm: string): Promise<void> {
  await request(`rooms/${encodeURIComponent(roomId)}/delete`, { confirm });
}

export async function hostKeyFor(roomId: string): Promise<{ roomId: string; hostKey: string }> {
  const data = (await request(`rooms/${encodeURIComponent(roomId)}/host`, {})) as {
    roomId?: string;
    hostKey?: string;
  };
  if (!data.roomId || !data.hostKey) throw new Error('服务器没有返回房主凭证');
  return { roomId: data.roomId, hostKey: data.hostKey };
}