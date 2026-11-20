import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';

import type { IceServerConfig, Role } from '../shared/protocol.js';

// ---------------------------------------------------------------- .env

/** 极简 .env 加载器，省掉 dotenv 依赖。已存在的真实环境变量优先。 */
function loadEnv(): void {
  const envPath = fileURLToPath(new URL('../../.env', import.meta.url));
  let raw: string;
  try {
    raw = readFileSync(envPath, 'utf8');
  } catch {
    return;
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnv();

// ---------------------------------------------------------------- 配置

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? '0.0.0.0';

/** 房间闲置多久后回收 */
const ROOM_TTL_MS = 12 * 60 * 60 * 1000;
/** 空房间多久后回收 */
const EMPTY_ROOM_TTL_MS = 60 * 60 * 1000;
/** WebSocket 心跳间隔 */
const HEARTBEAT_MS = 30_000;

const DEFAULT_ICE_SERVERS: IceServerConfig[] = [
  { urls: ['stun:stun.l.google.com:19302'] },
  { urls: ['stun:stun.qq.com:3478'] },
];

function loadIceServers(): IceServerConfig[] {
  const raw = process.env.ICE_SERVERS;
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed as IceServerConfig[];
    } catch (err) {
      console.warn('[warn] ICE_SERVERS 不是合法 JSON，回退到默认 STUN:', (err as Error).message);
    }
  }
  return DEFAULT_ICE_SERVERS;
}

const ICE_SERVERS = loadIceServers();

// ---------------------------------------------------------------- 房间

const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
const WS_OPEN = WebSocket.OPEN;

interface Room {
  id: string;
  name: string;
  hostKey: string;
  /** null 表示公开房间（旧的一次性房间） */
  passwordHash: string | null;
  salt: string;
  /** 固定房间：落盘、不过期、进入需要密码 */
  persistent: boolean;
  host: WebSocket | null;
  viewer: WebSocket | null;
  createdAt: number;
  lastActive: number;
}

/** 落盘的字段，socket 引用不存 */
interface StoredRoom {
  id: string;
  name: string;
  hostKey: string;
  passwordHash: string | null;
  salt: string;
  createdAt: number;
}

type LiveSocket = WebSocket & { isAlive?: boolean };

function newRoomId(): string {
  const bytes = randomBytes(6);
  let id = '';
  for (const byte of bytes) id += ALPHABET[byte % ALPHABET.length];
  return id;
}

const secret = (bytes = 24): string => randomBytes(bytes).toString('base64url');

const rooms = new Map<string, Room>();

// ---------------------------------------------------------------- 持久化

const DATA_DIR = process.env.DATA_DIR ?? fileURLToPath(new URL('../../data/', import.meta.url));
const ROOMS_FILE = join(DATA_DIR, 'rooms.json');

function loadPersistentRooms(): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const raw = readFileSync(ROOMS_FILE, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;

    for (const item of parsed as StoredRoom[]) {
      if (!item?.id || !item?.hostKey) continue;
      rooms.set(item.id, {
        id: item.id,
        name: item.name ?? item.id,
        hostKey: item.hostKey,
        passwordHash: item.passwordHash ?? null,
        salt: item.salt ?? '',
        persistent: true,
        host: null,
        viewer: null,
        createdAt: item.createdAt ?? Date.now(),
        lastActive: Date.now(),
      });
    }
    console.log(`[rooms] 载入 ${parsed.length} 个固定房间`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[rooms] 读取固定房间失败:', (err as Error).message);
    }
  }
}

let saveTimer: NodeJS.Timeout | null = null;

function savePersistentRooms(): void {
  if (saveTimer) return;
  // 合并短时间内的多次写入，避免频繁落盘
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const stored: StoredRoom[] = [];
    for (const room of rooms.values()) {
      if (!room.persistent) continue;
      stored.push({
        id: room.id,
        name: room.name,
        hostKey: room.hostKey,
        passwordHash: room.passwordHash,
        salt: room.salt,
        createdAt: room.createdAt,
      });
    }
    try {
      mkdirSync(DATA_DIR, { recursive: true });
      writeFileSync(ROOMS_FILE, JSON.stringify(stored, null, 2), 'utf8');
    } catch (err) {
      console.error('[rooms] 写入固定房间失败:', (err as Error).message);
    }
  }, 200);
  saveTimer.unref?.();
}

// ---------------------------------------------------------------- 密码

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 32).toString('hex');
}

function verifyPassword(room: Room, password: string): boolean {
  if (!room.passwordHash) return true;
  try {
    const candidate = Buffer.from(hashPassword(password, room.salt), 'hex');
    const expected = Buffer.from(room.passwordHash, 'hex');
    if (candidate.length !== expected.length) return false;
    return timingSafeEqual(candidate, expected);
  } catch {
    return false;
  }
}

/** 解锁成功后发的临时凭证，观众拿它连 WebSocket */
interface UnlockToken {
  roomId: string;
  expires: number;
}

const UNLOCK_TTL_MS = 24 * 60 * 60 * 1000;
const unlockTokens = new Map<string, UnlockToken>();

function issueToken(roomId: string): string {
  const token = secret(18);
  unlockTokens.set(token, { roomId, expires: Date.now() + UNLOCK_TTL_MS });
  return token;
}

function checkToken(token: string | null, roomId: string): boolean {
  if (!token) return false;
  const entry = unlockTokens.get(token);
  if (!entry) return false;
  if (entry.expires < Date.now()) {
    unlockTokens.delete(token);
    return false;
  }
  return entry.roomId === roomId;
}

// ---------------------------------------------------------------- 建房

function createRoom(): Room {
  let id = newRoomId();
  while (rooms.has(id)) id = newRoomId();
  const room: Room = {
    id,
    name: id,
    hostKey: secret(),
    passwordHash: null,
    salt: '',
    persistent: false,
    host: null,
    viewer: null,
    createdAt: Date.now(),
    lastActive: Date.now(),
  };
  rooms.set(id, room);
  return room;
}

const ROOM_ID_RE = /^[a-z0-9][a-z0-9-]{2,31}$/;

function createPersistentRoom(id: string, name: string, password: string): Room {
  const salt = secret(16);
  const room: Room = {
    id,
    name: name || id,
    hostKey: secret(),
    passwordHash: hashPassword(password, salt),
    salt,
    persistent: true,
    host: null,
    viewer: null,
    createdAt: Date.now(),
    lastActive: Date.now(),
  };
  rooms.set(id, room);
  savePersistentRooms();
  return room;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms) {
    // 固定房间永不回收
    if (room.persistent) continue;
    const idle = now - room.lastActive;
    const empty = !room.host && !room.viewer;
    if (idle > ROOM_TTL_MS || (empty && idle > EMPTY_ROOM_TTL_MS)) rooms.delete(id);
  }
}, 60_000).unref();

// ---------------------------------------------------------------- 静态文件

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json; charset=utf-8',
};

async function sendFile(res: ServerResponse, filePath: string): Promise<void> {
  try {
    const body = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[extname(filePath)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404 not found');
  }
}

/** 读一个小 JSON 请求体，带上限，避免被灌爆内存 */
function readJson(req: IncomingMessage, limit = 8 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

// ---------------------------------------------------------------- HTTP

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  void handleRequest(req, res);
});

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
  } catch {
    sendJson(res, 400, { error: 'bad request' });
    return;
  }

  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    sendJson(res, 400, { error: 'bad path' });
    return;
  }

  if (pathname === '/api/room/persistent' && req.method === 'POST') {
    let body: { id?: string; name?: string; password?: string };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: '请求体不是合法 JSON' });
      return;
    }

    const id = String(body.id ?? '').trim().toLowerCase();
    const password = String(body.password ?? '');
    const name = String(body.name ?? '').trim().slice(0, 40);

    if (!ROOM_ID_RE.test(id)) {
      sendJson(res, 400, { error: '房间名只能用 3–32 位小写字母、数字和短横线' });
      return;
    }
    if (password.length < 4) {
      sendJson(res, 400, { error: '密码至少 4 位' });
      return;
    }

    const existing = rooms.get(id);
    if (existing?.persistent) {
      sendJson(res, 409, { error: '这个房间名已经被占用了' });
      return;
    }
    if (existing) {
      sendJson(res, 409, { error: '这个房间名正好被一个临时房间占用，换一个' });
      return;
    }

    const room = createPersistentRoom(id, name, password);
    console.log(`[room] persistent ${room.id} created`);
    sendJson(res, 200, { roomId: room.id, hostKey: room.hostKey, name: room.name });
    return;
  }

  const unlockMatch = /^\/api\/room\/([a-z0-9-]{3,32})\/unlock$/.exec(pathname);
  if (unlockMatch && req.method === 'POST') {
    const room = rooms.get(unlockMatch[1] ?? '');
    if (!room) {
      sendJson(res, 404, { error: '房间不存在' });
      return;
    }
    let body: { password?: string };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: '请求体不是合法 JSON' });
      return;
    }
    if (!verifyPassword(room, String(body.password ?? ''))) {
      sendJson(res, 401, { error: '密码不对' });
      return;
    }
    sendJson(res, 200, { token: issueToken(room.id), name: room.name });
    return;
  }

  const infoMatch = /^\/api\/room\/([a-z0-9-]{3,32})$/.exec(pathname);
  if (infoMatch && req.method === 'GET') {
    const room = rooms.get(infoMatch[1] ?? '');
    if (!room) {
      sendJson(res, 404, { exists: false });
      return;
    }
    sendJson(res, 200, {
      exists: true,
      roomId: room.id,
      name: room.name,
      persistent: room.persistent,
      needsPassword: !!room.passwordHash,
    });
    return;
  }

  if (pathname === '/api/room' && req.method === 'POST') {
    const room = createRoom();
    console.log(`[room] created ${room.id}`);
    sendJson(res, 200, { roomId: room.id, hostKey: room.hostKey });
    return;
  }

  if (pathname === '/api/ice') {
    sendJson(res, 200, { iceServers: ICE_SERVERS });
    return;
  }

  if (pathname === '/api/health') {
    sendJson(res, 200, { ok: true, rooms: rooms.size, uptime: Math.round(process.uptime()) });
    return;
  }

  if (pathname === '/' || pathname === '') {
    await sendFile(res, join(PUBLIC_DIR, 'index.html'));
    return;
  }
  if (pathname === '/host') {
    await sendFile(res, join(PUBLIC_DIR, 'host.html'));
    return;
  }
  if (pathname.startsWith('/w/') || pathname === '/watch') {
    await sendFile(res, join(PUBLIC_DIR, 'watch.html'));
    return;
  }

  // join() 会消掉前导斜杠并规范化，天然挡住 ../ 穿越
  await sendFile(res, join(PUBLIC_DIR, normalize(pathname)));
}

// ---------------------------------------------------------------- 信令

const wss = new WebSocketServer({ server, path: '/signal' });

function sendTo(socket: WebSocket | null, payload: unknown): void {
  if (socket && socket.readyState === WS_OPEN) socket.send(JSON.stringify(payload));
}

const isOnline = (socket: WebSocket | null): boolean => !!socket && socket.readyState === WS_OPEN;

wss.on('connection', (ws: LiveSocket, req: IncomingMessage) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const roomId = url.searchParams.get('room');
  const roleParam = url.searchParams.get('role');
  const key = url.searchParams.get('key');

  if (roleParam !== 'host' && roleParam !== 'viewer') {
    ws.close(4000, 'bad role');
    return;
  }
  const role: Role = roleParam;

  const room = roomId ? rooms.get(roomId) : null;
  if (!room) {
    ws.close(4004, 'room not found');
    return;
  }
  if (role === 'host' && key !== room.hostKey) {
    ws.close(4003, 'bad host key');
    return;
  }
  // 固定房间：观众必须先用密码换到 token 才能进
  if (role === 'viewer' && room.passwordHash) {
    const token = url.searchParams.get('token');
    if (!checkToken(token, room.id)) {
      ws.close(4005, 'need unlock');
      return;
    }
  }

  // 同一角色重复连接时踢掉旧的，避免幽灵会话
  const previous = room[role];
  if (previous && previous !== ws) {
    try {
      previous.close(4002, 'replaced');
    } catch {
      /* 已经关了就算了 */
    }
  }

  room[role] = ws;
  room.lastActive = Date.now();

  const peerRole: Role = role === 'host' ? 'viewer' : 'host';
  const peer = (): WebSocket | null => room[peerRole];

  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  sendTo(ws, { type: 'hello', role, roomId, peerOnline: isOnline(peer()) });
  sendTo(peer(), { type: role === 'host' ? 'host-online' : 'viewer-online' });

  console.log(`[signal] ${role} joined ${roomId} (peer ${isOnline(peer()) ? 'online' : 'offline'})`);

  ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
    room.lastActive = Date.now();
    let msg: unknown;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }
    const type = (msg as { type?: unknown } | null)?.type;
    if (typeof type !== 'string') return;

    if (type === 'ping') {
      sendTo(ws, { type: 'pong', t: (msg as { t?: number }).t });
      return;
    }
    // 其余一律原样转给对端 —— 服务端不解析 SDP，也不该关心有几个通道
    sendTo(peer(), msg);
  });

  ws.on('close', () => {
    if (room[role] === ws) {
      room[role] = null;
      room.lastActive = Date.now();
      sendTo(peer(), { type: role === 'host' ? 'host-offline' : 'viewer-offline' });
      console.log(`[signal] ${role} left ${roomId}`);
    }
  });

  ws.on('error', () => {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  });
});

setInterval(() => {
  for (const client of wss.clients) {
    const ws = client as LiveSocket;
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      /* ignore */
    }
  }
}, HEARTBEAT_MS).unref();

// ---------------------------------------------------------------- 启动

loadPersistentRooms();

server.listen(PORT, HOST, () => {
  const hasTurn = ICE_SERVERS.some((s) => String(s.urls).includes('turn:'));
  console.log('');
  console.log(`  looklook 已启动  (${HOST}:${PORT})`);
  console.log(`  → 房主端  http://localhost:${PORT}/host`);
  console.log(`  → 观众端  http://localhost:${PORT}/w/<房间码>`);
  console.log(
    `  → ICE    ${ICE_SERVERS.length} 个服务器${hasTurn ? '（含 TURN）' : '（仅 STUN，跨网失败率会偏高）'}`,
  );
  console.log('');
});

function shutdown(signal: string): void {
  console.log(`\n[shutdown] ${signal}`);
  for (const client of wss.clients) client.close(1001, 'server shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
