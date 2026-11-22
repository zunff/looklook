import { Accounts } from './accounts.js';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import {
  readFileSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  openSync,
  closeSync,
  fsyncSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { join, extname, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';

import { isPlaybackCommand, isPlaybackState, isSignalMessage } from '../shared/protocol.js';
import type { IceServerConfig, Role } from '../shared/protocol.js';
import { resolveIceServers, turnMode } from './turn.js';

// Wire-compatible with the multi-viewer protocol; no new shared exports required.
const MAX_VIEWERS_PER_ROOM = 4;
const CloseCode = {
  badRole: 4000,
  replaced: 4002,
  badHostKey: 4003,
  roomNotFound: 4004,
  needUnlock: 4005,
  kicked: 4006,
  roomFull: 4007,
} as const;
interface ViewerInfo {
  viewerId: string;
  joinedAt: number;
}
type HostCommand = { type: 'kick-viewer'; viewerId: string };
function isHostCommand(value: unknown): value is HostCommand {
  return typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'kick-viewer';
}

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
const accounts = new Accounts();

// ---------------------------------------------------------------- 配置

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? '0.0.0.0';

/**
 * WebSocket 心跳间隔。
 *
 * 注意这里刻意没有「闲置回收」TTL —— 房间是永久的，只有不再被引用这件事
 * 本身没有意义：房主可能一个月后才回来，观众也可能随时点开首页的列表。
 * 任何「定时删房间」的逻辑都是数据丢失，不是内存优化。
 */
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

const WS_OPEN = WebSocket.OPEN;

/** 字段长度上限 —— 服务端是唯一的真相，前端校验只是提前反馈 */
const ROOM_ID_MIN = 3;
const ROOM_ID_MAX = 32;
const ROOM_NAME_MAX = 40;
const PASSWORD_MIN = 4;
/** 单条聊天/弹幕的最大长度，和前端 ChatStore 的 MAX_LENGTH 保持一致 */
const CHAT_MAX_LENGTH = 300;
const PASSWORD_MAX = 128;
/** Creation is bounded; existing rooms are never removed to make space. */
const MAX_ROOMS = 10_000;

/**
 * 建房时的房间码规则：3–32 位，小写字母 / 数字 / 短横线，首尾必须是字母或数字
 * （避免 `-foo`、`foo-` 这种一眼看不出边界的链接）。
 */
const ROOM_ID_RE = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;

/**
 * 载入历史数据时只做形状检查。
 * 比建房规则宽松，是为了不因为规则收紧而丢掉以前存下来的房间 ——
 * 丢掉一个房间意味着房主永久失去它，没有任何补救手段。
 */
const ROOM_ID_SHAPE = /^[a-z0-9][a-z0-9-]{0,31}$/;

interface ViewerSession {
  viewerId: string;
  socket: WebSocket;
  joinedAt: number;
}

interface Room {
  id: string;
  name: string;
  hostKey: string;
  /**
   * null 只会出现在历史数据里（早期创建时还不要求密码）。
   * 现在建房必须带密码，这条分支只是为了老房间还能进得去。
   */
  passwordHash: string | null;
  salt: string;
  host: WebSocket | null;
  viewers: Map<string, ViewerSession>;
  createdAt: number;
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

const secret = (bytes = 24): string => randomBytes(bytes).toString('base64url');

const rooms = new Map<string, Room>();

// ---------------------------------------------------------------- 持久化

const DATA_DIR = process.env.DATA_DIR ?? fileURLToPath(new URL('../../data/', import.meta.url));
const ROOMS_FILE = join(DATA_DIR, 'rooms.json');
let persistenceWritable = true;

function loadPersistentRooms(): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const raw = readFileSync(ROOMS_FILE, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      persistenceWritable = false;
      console.warn('[rooms] rooms.json 不是数组，跳过载入（文件未改动）');
      return;
    }

    chmodSync(ROOMS_FILE, 0o600);
    let loaded = 0;
    let skipped = 0;
    for (const item of parsed as StoredRoom[]) {
      // 只做「能不能用」的判断，绝不因为规则变严把老房间丢掉
      if (
        typeof item?.id !== 'string' ||
        typeof item?.hostKey !== 'string' ||
        !item.hostKey ||
        !ROOM_ID_SHAPE.test(item.id) ||
        rooms.has(item.id)
      ) {
        skipped += 1;
        continue;
      }
      rooms.set(item.id, {
        id: item.id,
        name: typeof item.name === 'string' && item.name ? item.name : item.id,
        hostKey: item.hostKey,
        passwordHash: typeof item.passwordHash === 'string' ? item.passwordHash : null,
        salt: typeof item.salt === 'string' ? item.salt : '',
        host: null,
        viewers: new Map(),
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
      });
      loaded += 1;
    }
    if (skipped) persistenceWritable = false;
    console.log(`[rooms] 载入 ${loaded} 个房间${skipped ? `（跳过 ${skipped} 条无效记录）` : ''}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      persistenceWritable = false;
      console.warn('[rooms] 读取固定房间失败（文件未改动）:', (err as Error).message);
    }
  }
}

/** Persist before acknowledging creation. Atomic replacement avoids a truncated room file. */
function savePersistentRooms(): void {
  if (!persistenceWritable) throw new Error('房间数据需要先修复，不能覆盖原文件');
  const stored: StoredRoom[] = [...rooms.values()].map((room) => ({
    id: room.id,
    name: room.name,
    hostKey: room.hostKey,
    passwordHash: room.passwordHash,
    salt: room.salt,
    createdAt: room.createdAt,
  }));
  mkdirSync(DATA_DIR, { recursive: true });
  const temporary = `${ROOMS_FILE}.${process.pid}.${secret(6)}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify(stored, null, 2), 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(temporary, ROOMS_FILE);
  } finally {
    if (fd !== null) closeSync(fd);
    try { unlinkSync(temporary); } catch { /* already renamed or never created */ }
  }
  // Flush the rename too where directory fsync is supported. The file itself is already synced.
  let directory: number | null = null;
  try {
    directory = openSync(DATA_DIR, 'r');
    fsyncSync(directory);
  } catch (err) {
    console.warn('[rooms] 目录同步不可用:', (err as Error).message);
  } finally {
    if (directory !== null) closeSync(directory);
  }
}

// ---------------------------------------------------------------- 密码

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 32).toString('hex');
}

function verifyPassword(room: Room, password: string): boolean {
  // 没有密码哈希的老房间：无法验证，按「无需密码」处理
  if (!room.passwordHash) return true;
  if (password.length > PASSWORD_MAX) return false;
  try {
    const candidate = Buffer.from(hashPassword(password, room.salt), 'hex');
    const expected = Buffer.from(room.passwordHash, 'hex');
    if (candidate.length !== expected.length) return false;
    return timingSafeEqual(candidate, expected);
  } catch {
    return false;
  }
}

/** 定长比较，别让 hostKey 校验变成按响应时间可猜的预言机 */
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** 解锁成功后发的临时凭证，观众拿它连 WebSocket */
interface UnlockToken {
  roomId: string;
  expires: number;
}

const UNLOCK_TTL_MS = 24 * 60 * 60 * 1000;
/** 凭证表上限，防止有人刷 unlock 把内存撑爆 */
const UNLOCK_TOKEN_MAX = 5000;
const unlockTokens = new Map<string, UnlockToken>();

function pruneUnlockTokens(): void {
  const now = Date.now();
  for (const [token, entry] of unlockTokens) {
    if (entry.expires <= now) unlockTokens.delete(token);
  }
  // 还是超上限就丢最早的一批（Map 保持插入顺序）
  if (unlockTokens.size > UNLOCK_TOKEN_MAX) {
    const excess = unlockTokens.size - UNLOCK_TOKEN_MAX;
    let dropped = 0;
    for (const token of unlockTokens.keys()) {
      unlockTokens.delete(token);
      if (++dropped >= excess) break;
    }
  }
}

function issueToken(roomId: string): string {
  const token = secret(18);
  unlockTokens.set(token, { roomId, expires: Date.now() + UNLOCK_TTL_MS });
  pruneUnlockTokens();
  return token;
}

function checkToken(token: string | null, roomId: string): boolean {
  if (!token) return false;
  const entry = unlockTokens.get(token);
  if (!entry) return false;
  if (entry.expires <= Date.now()) {
    unlockTokens.delete(token);
    return false;
  }
  return entry.roomId === roomId;
}

// ---------------------------------------------------------------- 限流

const UNLOCK_WINDOW_MS = 10 * 60 * 1000;
const UNLOCK_MAX_FAILS = 20;
const RATE_TABLE_MAX = 10_000;
interface RateEntry { count: number; resetAt: number }
const unlockFails = new Map<string, RateEntry>();
const createAttempts = new Map<string, RateEntry>();

/** Use the socket address, never a caller-controlled X-Forwarded-For header. */
function clientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

function pruneRateTable(table: Map<string, RateEntry>): void {
  const now = Date.now();
  for (const [key, entry] of table) if (entry.resetAt <= now) table.delete(key);
}

function rateEntry(table: Map<string, RateEntry>, key: string, windowMs: number): RateEntry | null {
  let entry = table.get(key);
  if (entry && entry.resetAt > Date.now()) return entry;
  if (entry) table.delete(key);
  if (table.size >= RATE_TABLE_MAX) pruneRateTable(table);
  // Fail closed, rather than evicting a live limit that an attacker could then bypass.
  if (table.size >= RATE_TABLE_MAX) return null;
  entry = { count: 0, resetAt: Date.now() + windowMs };
  table.set(key, entry);
  return entry;
}

function unlockThrottled(ip: string): boolean {
  const entry = rateEntry(unlockFails, ip, UNLOCK_WINDOW_MS);
  return !entry || entry.count >= UNLOCK_MAX_FAILS;
}

function noteUnlockFail(ip: string): void {
  const entry = rateEntry(unlockFails, ip, UNLOCK_WINDOW_MS);
  if (entry) entry.count += 1;
}

function clearUnlockFails(ip: string): void {
  unlockFails.delete(ip);
}

function creationThrottled(ip: string): boolean {
  const entry = rateEntry(createAttempts, ip, 60 * 60 * 1000);
  if (!entry || entry.count >= 20) return true;
  entry.count += 1;
  return false;
}

setInterval(() => {
  pruneRateTable(unlockFails);
  pruneRateTable(createAttempts);
}, 60_000).unref();

// ---------------------------------------------------------------- 建房

/**
 * 建房：一律是带密码的固定房间，落盘、永不过期。
 * 没有「临时房间」这条路 —— 房间码就是长期链接，删了房主就找不回来了。
 */
function createRoom(id: string, name: string, password: string): Room {
  const salt = secret(16);
  const room: Room = {
    id,
    name: name || id,
    hostKey: secret(),
    passwordHash: hashPassword(password, salt),
    salt,
    host: null,
    viewers: new Map(),
    createdAt: Date.now(),
  };
  rooms.set(id, room);
  try {
    savePersistentRooms();
  } catch (err) {
    rooms.delete(id);
    throw err;
  }
  return room;
}

/** 定期清掉过期的解锁凭证（只清凭证，永远不碰房间本身） */
setInterval(pruneUnlockTokens, 10 * 60 * 1000).unref();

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
    // Vite 的产物文件名里带内容 hash，可以放心长缓存；
    // 其余文件（HTML 尤其）必须每次校验，否则发版后用户会看到旧页面。
    const hashed = filePath.startsWith(join(PUBLIC_DIR, 'assets') + sep);
    res.writeHead(200, {
      'content-type': MIME[extname(filePath)] ?? 'application/octet-stream',
      'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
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
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('JSON object required');
        resolve(parsed);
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

/** 把用户输入的文本压成安全的一行：去掉控制字符和多余空白 */
function cleanText(value: string, max: number): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// ---------------------------------------------------------------- HTTP

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  handleRequest(req, res).catch((err: unknown) => {
    console.error('[http] 处理请求时出错:', (err as Error).message);
    if (!res.headersSent) sendJson(res, 500, { error: '服务器内部错误' });
    else res.end();
  });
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

  if (await accounts.handle(req, res, url, {
    list: () => [...rooms.values()].map(r => ({ id: r.id, name: r.name, createdAt: r.createdAt, viewerCount: r.viewers.size, hostOnline: isOnline(r.host) })),
    exists: id => rooms.has(id),
    hostKey: id => rooms.get(id)?.hostKey ?? null,
    verifyClaim: (id, key) => !!key && !!rooms.get(id) && safeEqual(key, rooms.get(id)!.hostKey),
    remove: id => {
      const room = rooms.get(id); if (!room) return;
      rooms.delete(id);
      savePersistentRooms();
      room.host?.close(4004, 'room deleted');
      for (const viewer of room.viewers.values()) viewer.socket.close(4004, 'room deleted');
      room.viewers.clear();
      for (const [token, entry] of unlockTokens) if (entry.roomId === id) unlockTokens.delete(token);
    },
  })) return;
  if (pathname === '/account') { await sendFile(res, join(PUBLIC_DIR, 'account.html')); return; }

  // ---- 房间列表：首页用，只暴露「能看见的东西」，不含任何凭证 ----
  if (pathname === '/api/rooms' && req.method === 'GET') {
    const list = [...rooms.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((room) => ({
        id: room.id,
        name: room.name,
        needsPassword: !!room.passwordHash,
        hostOnline: isOnline(room.host),
        viewerOnline: room.viewers.size > 0,
        viewerCount: room.viewers.size,
        maxViewers: MAX_VIEWERS_PER_ROOM,
        createdAt: room.createdAt,
      }));
    sendJson(res, 200, { rooms: list, total: list.length });
    return;
  }

  // ---- 建房：只有这一条路，必须有密码 ----
  if (pathname === '/api/room/persistent' && req.method === 'POST') {
    const owner = await accounts.user(req);
    if (accounts.enabled && !owner) { sendJson(res, 401, { error: '请先登录账号再创建房间' }); return; }
    if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) { sendJson(res, 403, {error:'不允许跨站操作'}); return; }
    let body: { id?: unknown; name?: unknown; password?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: '请求体不是合法 JSON' });
      return;
    }

    const id = typeof body.id === 'string' ? body.id.trim().toLowerCase() : '';
    const name = typeof body.name === 'string' ? cleanText(body.name, ROOM_NAME_MAX) : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!ROOM_ID_RE.test(id)) {
      sendJson(res, 400, {
        error: `房间码要 ${ROOM_ID_MIN}–${ROOM_ID_MAX} 位，只能用 a-z、0-9 和短横线，首尾不能是短横线`,
      });
      return;
    }
    if (password.length < PASSWORD_MIN) {
      sendJson(res, 400, { error: `密码至少 ${PASSWORD_MIN} 位` });
      return;
    }
    if (password.length > PASSWORD_MAX) {
      sendJson(res, 400, { error: `密码最多 ${PASSWORD_MAX} 位` });
      return;
    }
    if (rooms.has(id)) {
      sendJson(res, 409, { error: '这个房间码已经被占用了，换一个' });
      return;
    }

    if (!persistenceWritable) {
      sendJson(res, 503, { error: '房间数据需要修复，暂时不能建房' });
      return;
    }
    if (rooms.size >= MAX_ROOMS) {
      sendJson(res, 503, { error: '房间数量已达上限，现有房间不受影响' });
      return;
    }
    if (creationThrottled(clientIp(req))) {
      sendJson(res, 429, { error: '建房太频繁，稍后再试' });
      return;
    }
    const room = createRoom(id, name, password);
    if (accounts.enabled && owner) {
      try {
        await accounts.saveOwnedRoom(id, {id, name: room.name, hostKey: room.hostKey, passwordHash: room.passwordHash, salt: room.salt, createdAt: room.createdAt}, owner);
      } catch (err) {
        rooms.delete(id); savePersistentRooms(); throw err;
      }
    }
    console.log(`[room] created ${room.id}（${rooms.size} 个房间）`);
    sendJson(res, 200, { roomId: room.id, hostKey: room.hostKey, name: room.name });
    return;
  }

  // ---- 老接口：临时房间已经下线，明确告诉老客户端 ----
  if (pathname === '/api/room') {
    sendJson(res, 410, { error: '临时房间已经下线了，请创建带密码的固定房间' });
    return;
  }

  const unlockMatch = /^\/api\/room\/([a-z0-9-]{1,32})\/unlock$/.exec(pathname);
  if (unlockMatch && req.method === 'POST') {
    const room = rooms.get(unlockMatch[1] ?? '');
    if (!room) {
      sendJson(res, 404, { error: '房间不存在' });
      return;
    }
    const ip = clientIp(req);
    if (unlockThrottled(ip)) {
      sendJson(res, 429, { error: '密码试错次数太多，过十分钟再试' });
      return;
    }
    let body: { password?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: '请求体不是合法 JSON' });
      return;
    }
    const password = typeof body.password === 'string' ? body.password : '';
    if (!verifyPassword(room, password)) {
      noteUnlockFail(ip);
      sendJson(res, 401, { error: '密码不对' });
      return;
    }
    clearUnlockFails(ip);
    sendJson(res, 200, { token: issueToken(room.id), name: room.name, roomId: room.id });
    return;
  }

  const infoMatch = /^\/api\/room\/([a-z0-9-]{1,32})$/.exec(pathname);
  if (infoMatch && req.method === 'GET') {
    const room = rooms.get(infoMatch[1] ?? '');
    if (!room) {
      sendJson(res, 404, { exists: false, error: '房间不存在' });
      return;
    }
    sendJson(res, 200, {
      exists: true,
      roomId: room.id,
      name: room.name,
      // 保留字段：老前端（watch）还在读它，现在所有房间都是固定的
      persistent: true,
      needsPassword: !!room.passwordHash,
      hostOnline: isOnline(room.host),
      viewerOnline: room.viewers.size > 0,
      viewerCount: room.viewers.size,
      maxViewers: MAX_VIEWERS_PER_ROOM,
      createdAt: room.createdAt,
    });
    return;
  }

  if (pathname === '/api/ice') {
    // 配了 Cloudflare TURN 时，这里会顺手换一组短期凭证（带缓存，不会每次都请求）
    sendJson(res, 200, { iceServers: await resolveIceServers(ICE_SERVERS) });
    return;
  }

  if (pathname === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      rooms: rooms.size,
      uptime: Math.round(process.uptime()),
      // 中继来源一眼可见：none 就是「跨省连不上」的常见原因
      turn: turnMode(ICE_SERVERS),
    });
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

const wss = new WebSocketServer({ server, path: '/signal', maxPayload: 256 * 1024 });

function sendTo(socket: WebSocket | null, payload: unknown): void {
  if (socket && socket.readyState === WS_OPEN) socket.send(JSON.stringify(payload));
}

const isOnline = (socket: WebSocket | null): boolean => !!socket && socket.readyState === WS_OPEN;

/** 人数状态几乎每条通知都要带，抽出来免得哪条漏了 */
function roomStatus(room: Room): { viewerCount: number; maxViewers: number } {
  return { viewerCount: room.viewers.size, maxViewers: MAX_VIEWERS_PER_ROOM };
}

function viewerInfos(room: Room): ViewerInfo[] {
  return [...room.viewers.values()].map(({ viewerId, joinedAt }) => ({ viewerId, joinedAt }));
}

/** 观众 → 除自己以外的其他观众（观众之间直连摄像头用，不经过房主） */
function broadcastToOtherViewers(room: Room, exceptViewerId: string, payload: unknown): void {
  for (const viewer of room.viewers.values()) {
    if (viewer.viewerId !== exceptViewerId) sendTo(viewer.socket, payload);
  }
}

/** 房主 → 所有观众 */
function broadcastToViewers(room: Room, payload: unknown): void {
  for (const viewer of room.viewers.values()) sendTo(viewer.socket, payload);
}

/** 名单一变就把完整快照推给房主，房主不用自己拼增量 */
function pushViewerList(room: Room): void {
  sendTo(room.host, { type: 'viewer-list', viewers: viewerInfos(room), ...roomStatus(room) });
}

/** 房间内唯一的观众 id。不追求猜不出来，只要撞不上 */
function newViewerId(room: Room): string {
  let id = randomBytes(16).toString('hex');
  while (room.viewers.has(id)) id = randomBytes(16).toString('hex');
  return id;
}

/**
 * 把某个观众移出房间。调用方必须先确认发送者是房主。
 *
 * 先删表再关 socket：close 是异步触发的，那时表里已经没有这条记录，
 * close 处理器会跳过收尾，观众不会收到两条离线通知。
 */
function kickViewer(room: Room, viewerId: string, by: WebSocket): void {
  const session = room.viewers.get(viewerId);
  if (!session) {
    sendTo(by, { type: 'error', reason: 'viewer-not-found' });
    return;
  }

  room.viewers.delete(viewerId);

  // 先解释再关门 —— 关掉之后就没机会说明原因了
  sendTo(session.socket, { type: 'viewer-kicked', viewerId, ...roomStatus(room) });
  try {
    session.socket.close(CloseCode.kicked, 'kicked by host');
  } catch {
    /* 已经关了就算了 */
  }

  console.log(`[signal] viewer ${viewerId} kicked from ${room.id}`);
  sendTo(room.host, {
    type: 'viewer-offline',
    viewerId,
    joinedAt: session.joinedAt,
    reason: 'kicked',
    ...roomStatus(room),
  });
  broadcastToOtherViewers(room, viewerId, {
    type: 'viewer-offline',
    viewerId,
    joinedAt: session.joinedAt,
    reason: 'kicked',
    ...roomStatus(room),
  });
  pushViewerList(room);
}

/** 处理房主专用指令（目前只有踢人）。非房主发来的这类消息在路由里就被丢弃了 */
function handleHostCommand(room: Room, msg: HostCommand, ws: WebSocket): void {
  const raw: unknown = (msg as { viewerId?: unknown }).viewerId;
  const viewerId = typeof raw === 'string' ? raw.trim() : '';
  if (!viewerId) {
    sendTo(ws, { type: 'error', reason: 'viewerId required' });
    return;
  }
  kickViewer(room, viewerId, ws);
}

interface ViewerJoin {
  session: ViewerSession;
  /** true 表示带着旧 viewerId 回来，只是换了条连接，不算一次进出 */
  resumed: boolean;
}

/**
 * 观众进房：能复用旧 viewerId 就复用，否则分配新的；房间满了返回 'full'。
 *
 * 重连复用很重要 —— 网络抖一下如果算成「新人」，房主那边列表会闪，
 * 4 个位置也容易被已经断掉的会话占着。
 */
function joinViewer(room: Room, ws: WebSocket, resumeId: string | null): ViewerJoin | 'full' {
  const existing = resumeId ? room.viewers.get(resumeId) : undefined;

  if (existing) {
    if (existing.socket !== ws) {
      // 顶掉旧连接。旧 socket 的 close 处理器会发现表里那条已经不指向自己，自动跳过
      try {
        existing.socket.close(CloseCode.replaced, 'replaced');
      } catch {
        /* 已经关了就算了 */
      }
      existing.socket = ws;
    }
    return { session: existing, resumed: true };
  }

  if (room.viewers.size >= MAX_VIEWERS_PER_ROOM) return 'full';

  const session: ViewerSession = { viewerId: newViewerId(room), socket: ws, joinedAt: Date.now() };
  room.viewers.set(session.viewerId, session);
  return { session, resumed: false };
}

wss.on('connection', (ws: LiveSocket, req: IncomingMessage) => {
  void authenticateSocket(ws, req).catch(() => ws.close(1011, 'authentication unavailable'));
});

async function authenticateSocket(ws: LiveSocket, req: IncomingMessage): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const roomId = url.searchParams.get('room');
  const roleParam = url.searchParams.get('role');
  const key = url.searchParams.get('key');

  if (roleParam !== 'host' && roleParam !== 'viewer') {
    ws.close(CloseCode.badRole, 'bad role');
    return;
  }
  const role: Role = roleParam;

  const room = roomId ? rooms.get(roomId) : null;
  if (!room) {
    ws.close(CloseCode.roomNotFound, 'room not found');
    return;
  }
  if (role === 'host' && (!key || !safeEqual(key, room.hostKey))) {
    ws.close(CloseCode.badHostKey, 'bad host key');
    return;
  }
  if (role === 'host' && await accounts.hasOwner(room.id)) {
    const owner = await accounts.user(req);
    if (!owner || !await accounts.own(room.id, owner)) { ws.close(4003, 'account login required'); return; }
  }
  if (ws.readyState !== WS_OPEN) return;
  // 固定房间：观众必须先用密码换到 token 才能进
  if (role === 'viewer' && room.passwordHash) {
    const token = url.searchParams.get('token');
    if (!checkToken(token, room.id)) {
      ws.close(CloseCode.needUnlock, 'need unlock');
      return;
    }
  }

  // 观众占位要在发 hello 之前算好 —— hello 里的 viewerId 就是它
  let join: ViewerJoin | null = null;
  if (role === 'viewer') {
    const result = joinViewer(room, ws, url.searchParams.get('viewerId'));
    if (result === 'full') {
      ws.close(CloseCode.roomFull, 'room full');
      console.log(`[signal] viewer rejected ${room.id}: room full`);
      return;
    }
    join = result;
  }


  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  // 聊天里要显示「谁说的」：登录过就用账号名，没登录就按角色给个默认名字。
  // 名字在服务端盖，客户端自己发的 name 会被覆盖，不能冒充别人。
  const account = accounts.enabled ? await accounts.user(req) : null;
  const hostName = account?.username ?? '房主';
  const viewerName = account?.username ?? (join ? `游客 ${join.session.viewerId.slice(0, 4)}` : '游客');

  if (role === 'host') {
    // 房主重连时踢掉旧连接，避免幽灵会话
    const previous = room.host;
    if (previous && previous !== ws) {
      try {
        previous.close(CloseCode.replaced, 'replaced');
      } catch {
        /* 已经关了就算了 */
      }
    }
    room.host = ws;

    sendTo(ws, {
      type: 'hello',
      role: 'host',
      roomId: room.id,
      peerOnline: room.viewers.size > 0,
      ...roomStatus(room),
      viewers: viewerInfos(room),
    });
    broadcastToViewers(room, { type: 'host-online' });
    console.log(`[signal] host joined ${room.id} (${room.viewers.size} viewers)`);
  } else if (join) {
    const session = join.session;
    sendTo(ws, {
      type: 'hello',
      role: 'viewer',
      roomId: room.id,
      viewerId: session.viewerId,
      peerOnline: isOnline(room.host),
      ...roomStatus(room),
      joinedAt: session.joinedAt,
      // 同房间的其他观众：观众的摄像头是彼此直连的，需要知道跟谁建连
      peers: viewerInfos(room).filter((info) => info.viewerId !== session.viewerId),
    });

    sendTo(room.host, {
      type: 'viewer-online',
      viewerId: session.viewerId,
      joinedAt: session.joinedAt,
      ...roomStatus(room),
    });
    broadcastToOtherViewers(room, session.viewerId, {
      type: 'viewer-online',
      viewerId: session.viewerId,
      joinedAt: session.joinedAt,
      ...roomStatus(room),
    });
    console.log(`[signal] viewer ${session.viewerId} ${join.resumed ? 'resumed' : 'joined'} ${room.id} (${room.viewers.size} viewers)`);
    pushViewerList(room);
  }

  ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
    if (role === 'host' && room.host !== ws) return;
    if (role === 'viewer') {
      const session = join?.session;
      if (!session || room.viewers.get(session.viewerId) !== session || session.socket !== ws) return;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }
    if (typeof msg !== 'object' || msg === null) return;
    const type = (msg as { type?: unknown }).type;
    if (typeof type !== 'string') return;

    if (type === 'ping') {
      sendTo(ws, { type: 'pong', t: (msg as { t?: number }).t });
      return;
    }

    if (role === 'host') {
      // 服务端自己处理，不转发：踢人指令只有房主发的才算数
      if (isHostCommand(msg)) {
        handleHostCommand(room, msg, ws);
        return;
      }
      if (!isSignalMessage(msg)) return;
      // 源控制是单向的：房主只能广播状态，不能给自己发指令
      if (type === 'playback-command') return;
      if (type === 'playback-state' && !isPlaybackState(msg)) return;
      // 房主的信令默认广播给所有观众；带了 to 就只发给指定观众
      // （多观众时 SDP 必须点对点，否则 A 的 answer 会把 B 搞崩）
      const outbound = type === 'chat' ? { ...msg, name: hostName } : msg;
      const to = (msg as { to?: unknown }).to;
      if (typeof to === 'string' && to.length > 0) {
        const target = room.viewers.get(to);
        if (!target) {
          sendTo(ws, { type: 'error', reason: 'viewer-not-found' });
          return;
        }
        sendTo(target.socket, outbound);
        return;
      }
      broadcastToViewers(room, outbound);
      return;
    }

    // 房主指令只有房主能发；观众发过来直接拒掉，也不要转给房主
    if (isHostCommand(msg)) {
      sendTo(ws, { type: 'error', reason: 'host-only' });
      return;
    }

    if (!isSignalMessage(msg)) return;
    // 源控制状态只有房主能广播；观众伪造一条 playback-state 会让房主界面
    // 显示错误的权威状态，直接在服务端丢掉，不给它转发到房主的机会。
    if (type === 'playback-state') return;
    // 动作白名单：isSignalMessage 只看 type，这里必须再验一次
    if (type === 'playback-command' && !isPlaybackCommand(msg)) return;
    // 观众的信令默认发给房主；带了 to 就发给同房间的另一个观众
    // （观众的摄像头是彼此直连的，SDP 必须点对点）
    // 顺手盖上 from（覆盖客户端自带的值，防止冒充）
    const from = join?.session.viewerId;
    if (!from) return;
    const to = (msg as { to?: unknown }).to;
    if (typeof to === 'string' && to.length > 0) {
      if (to === from) return;
      const target = room.viewers.get(to);
      if (!target) {
        sendTo(ws, { type: 'error', reason: 'viewer-not-found' });
        return;
      }
      sendTo(target.socket, { ...msg, from });
      return;
    }
    // 聊天在服务端再验一次长度和类型：客户端截断只是体验，别把它当信任边界
    if (type === 'chat') {
      const text = (msg as { text?: unknown }).text;
      if (typeof text !== 'string' || text.trim().length === 0 || text.length > CHAT_MAX_LENGTH) return;
    }
    // 聊天带上名字；其他信令不带，免得多余字段在转发链路上露出去
    const outbound = { ...msg, from, ...(type === 'chat' ? { name: viewerName } : {}) };
    sendTo(room.host, outbound);

    // 观众之间的聊天 / 弹幕也要互通：转发给同房间的其它观众。
    // 不回给自己（本地已经 add 过一条 mine），否则自己会看到两遍。
    if (type === 'chat') {
      for (const [viewerId, viewer] of room.viewers) {
        if (viewerId === from) continue;
        sendTo(viewer.socket, outbound);
      }
    }
  });

  ws.on('close', () => {

    if (role === 'host') {
      if (room.host === ws) {
        room.host = null;
        broadcastToViewers(room, { type: 'host-offline' });
        console.log(`[signal] host left ${room.id}`);
      }
      return;
    }

    // 被顶替 / 被踢的会话，表里那条记录已经不指向自己了，
    // 收尾由当时的人做（顶替时不该给房主闪一条离线通知）
    const session = join?.session;
    if (!session || room.viewers.get(session.viewerId) !== session || session.socket !== ws) return;

    room.viewers.delete(session.viewerId);
    sendTo(room.host, {
      type: 'viewer-offline',
      viewerId: session.viewerId,
      joinedAt: session.joinedAt,
      reason: 'left',
      ...roomStatus(room),
    });
    broadcastToOtherViewers(room, session.viewerId, {
      type: 'viewer-offline',
      viewerId: session.viewerId,
      joinedAt: session.joinedAt,
      reason: 'left',
      ...roomStatus(room),
    });
    pushViewerList(room);
    console.log(`[signal] viewer ${session.viewerId} left ${room.id} (${room.viewers.size} viewers)`);
  });

  ws.on('error', () => {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  });
}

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

await accounts.init();
loadPersistentRooms();
if (accounts.enabled) {
  if (!persistenceWritable) throw new Error('房间文件有损坏，拒绝自动迁移');
  await accounts.migrate([...rooms.values()].map(r => ({id:r.id, name:r.name,hostKey:r.hostKey,passwordHash:r.passwordHash,salt:r.salt,createdAt:r.createdAt})));
  const stored = await accounts.roomData() as StoredRoom[];
  rooms.clear();
  for (const item of stored) {
    if (!item?.id || !item.hostKey || !ROOM_ID_SHAPE.test(item.id)) throw new Error('数据库房间记录损坏');
    rooms.set(item.id, {...item,host:null,viewers:new Map()});
  }
  savePersistentRooms();
}

server.listen(PORT, HOST, () => {
  const hasTurn = ICE_SERVERS.some((s) => String(s.urls).includes('turn:'));
  console.log('');
  console.log(`  looklook 已启动  (${HOST}:${PORT})`);
  console.log(`  → 首页    http://localhost:${PORT}/  （列出全部房间，可按名称/房间码搜索）`);
  console.log(`  → 房主端  http://localhost:${PORT}/host`);
  console.log(`  → 观众端  http://localhost:${PORT}/w/<房间码>`);
  console.log(`  → 房间    ${rooms.size} 个，数据文件 ${ROOMS_FILE}（房间永不过期）`);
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
