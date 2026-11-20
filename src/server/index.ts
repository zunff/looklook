import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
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
  hostKey: string;
  host: WebSocket | null;
  viewer: WebSocket | null;
  createdAt: number;
  lastActive: number;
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

function createRoom(): Room {
  let id = newRoomId();
  while (rooms.has(id)) id = newRoomId();
  const room: Room = {
    id,
    hostKey: secret(),
    host: null,
    viewer: null,
    createdAt: Date.now(),
    lastActive: Date.now(),
  };
  rooms.set(id, room);
  return room;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms) {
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
