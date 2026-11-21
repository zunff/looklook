import mysql from 'mysql2/promise';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';

export interface Account { id: number; username: string; role: 'user' | 'admin' }
export interface ManagedRoom { id: string; name: string; createdAt: number; viewerCount: number; hostOnline: boolean }
interface Hooks {
  list: () => ManagedRoom[];
  exists: (id: string) => boolean;
  verifyClaim: (id: string, key: string) => boolean;
  hostKey: (id: string) => string | null;
  remove: (id: string) => void;
}
const COOKIE = 'looklook_session';
const SESSION_DAYS = 30;
function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }
async function passwordHash(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => scrypt(password, salt, 64, (err, key) => err ? reject(err) : resolve(key.toString('hex'))));
}
function equal(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}
export class Accounts {
  private pool: Pool | null = null;
  private attempts = new Map<string, { count: number; until: number }>();
  get enabled(): boolean { return this.pool !== null; }
  async init(): Promise<void> {
    if (!process.env.DB_HOST) return;
    if (!process.env.DB_PASSWORD || !process.env.DB_USER || !process.env.DB_NAME) throw new Error('数据库配置不完整');
    this.pool = mysql.createPool({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, connectionLimit: 3, waitForConnections: true, queueLimit: 20, connectTimeout: 8000, timezone: 'Z' });
    await this.pool.execute(`CREATE TABLE IF NOT EXISTS users (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(32) NOT NULL UNIQUE,
      password_hash CHAR(128) NOT NULL,
      salt CHAR(48) NOT NULL,
      role ENUM('user','admin') NOT NULL DEFAULT 'user',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`);
    await this.pool.execute(`CREATE TABLE IF NOT EXISTS sessions (
      token_hash CHAR(64) NOT NULL PRIMARY KEY,
      user_id BIGINT UNSIGNED NOT NULL,
      expires_at DATETIME NOT NULL,
      INDEX(user_id), INDEX(expires_at),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB`);
    await this.pool.execute(`CREATE TABLE IF NOT EXISTS room_owners (
      room_id VARCHAR(32) NOT NULL PRIMARY KEY,
      user_id BIGINT UNSIGNED NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB`);
    // 房间媒体连接仍在内存；凭证和持久元数据独立保存在数据库中。
    await this.pool.execute(`CREATE TABLE IF NOT EXISTS room_data (
      room_id VARCHAR(32) NOT NULL PRIMARY KEY,
      payload JSON NOT NULL
    ) ENGINE=InnoDB`);
    await this.pool.execute('DELETE FROM sessions WHERE expires_at < UTC_TIMESTAMP()');
    // 仅显式初始化管理员；不把第一个注册用户自动提升为管理员。
    const name = process.env.BOOTSTRAP_ADMIN_USER;
    const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
    if (name && password) {
      if (!/^[a-z0-9_-]{3,32}$/.test(name) || password.length < 12 || password.length > 128) throw new Error('管理员初始化参数不合要求');
      const [rows] = await this.pool.execute<RowDataPacket[]>('SELECT id FROM users WHERE username=?', [name]);
      if (!rows.length) {
        const salt = randomBytes(24).toString('hex');
        await this.pool.execute("INSERT INTO users(username,password_hash,salt,role) VALUES(?,?,?,'admin')", [name, await passwordHash(password, salt), salt]);
        console.log('[accounts] 初始管理员已创建');
      }
    }
  }
  async hasOwner(id: string): Promise<boolean> {
    if (!this.pool) return false;
    const [rows] = await this.pool.execute<RowDataPacket[]>('SELECT user_id FROM room_owners WHERE room_id=?', [id]);
    return rows.length > 0;
  }
  async migrate(legacy: Array<{id: string}>): Promise<void> {
    if (!this.pool) return;
    await this.pool.execute('CREATE TABLE IF NOT EXISTS migrations (name VARCHAR(64) PRIMARY KEY) ENGINE=InnoDB');
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      const [done] = await connection.execute<RowDataPacket[]>('SELECT name FROM migrations WHERE name=?', ['rooms-json-v1']);
      if (!done.length) {
        for (const item of legacy) await connection.execute('INSERT IGNORE INTO room_data(room_id,payload) VALUES(?,?)', [item.id, JSON.stringify(item)]);
        await connection.execute('INSERT INTO migrations(name) VALUES(?)', ['rooms-json-v1']);
      }
      await connection.commit();
    } catch (err) { await connection.rollback(); throw err; } finally { connection.release(); }
  }
  async roomData(): Promise<unknown[]> {
    if (!this.pool) return [];
    const [rows] = await this.pool.execute<RowDataPacket[]>('SELECT payload FROM room_data');
    return rows.map(r => typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload);
  }
  async importRoom(id: string, payload: unknown): Promise<void> {
    await this.pool?.execute('INSERT IGNORE INTO room_data(room_id,payload) VALUES(?,?)', [id, JSON.stringify(payload)]);
  }
  async saveRoom(id: string, payload: unknown): Promise<void> {
    await this.pool?.execute('INSERT INTO room_data(room_id,payload) VALUES(?,?) ON DUPLICATE KEY UPDATE payload=VALUES(payload)', [id, JSON.stringify(payload)]);
  }
  async saveOwnedRoom(id: string, payload: unknown, user: Account): Promise<void> {
    const connection = await this.pool!.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute('INSERT INTO room_data(room_id,payload) VALUES(?,?)', [id, JSON.stringify(payload)]);
      await connection.execute('INSERT INTO room_owners(room_id,user_id) VALUES(?,?)', [id, user.id]);
      await connection.commit();
    } catch (err) { await connection.rollback(); throw err; } finally { connection.release(); }
  }
  async user(req: IncomingMessage): Promise<Account | null> {
    if (!this.pool) return null;
    const token = (req.headers.cookie ?? '').split(';').map(v => v.trim()).find(v => v.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
    const [rows] = await this.pool.execute<RowDataPacket[]>('SELECT u.id,u.username,u.role FROM sessions s JOIN users u ON s.user_id=u.id WHERE s.token_hash=? AND s.expires_at>UTC_TIMESTAMP()', [digest(token)]);
    return rows[0] ? { id: Number(rows[0].id), username: rows[0].username, role: rows[0].role } : null;
  }
  async own(id: string, user: Account): Promise<boolean> {
    if (user.role === 'admin') return true;
    const [rows] = await this.pool!.execute<RowDataPacket[]>('SELECT user_id FROM room_owners WHERE room_id=?', [id]);
    return Number(rows[0]?.user_id) === user.id;
  }
  async bind(id: string, user: Account): Promise<void> {
    await this.pool!.execute('INSERT INTO room_owners(room_id,user_id) VALUES(?,?)', [id, user.id]);
  }
  private cookie(req: IncomingMessage, value: string, age: number): string {
    const secure = 'encrypted' in req.socket || req.headers['x-forwarded-proto'] === 'https';
    return `${COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${age}${secure ? '; Secure' : ''}`;
  }
  async handle(req: IncomingMessage, res: ServerResponse, url: URL, hooks: Hooks): Promise<boolean> {
    const path = url.pathname;
    if (!path.startsWith('/api/account/')) return false;
    const send = (status: number, data: unknown): void => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)); };
    if (!this.pool) { send(503, { error: '账号数据库尚未配置完成' }); return true; }
    // Same-origin 防止跨站注册、认领、删除或注销。
    if (req.method !== 'GET') {
      const origin = req.headers.origin;
      if (req.headers['sec-fetch-site'] === 'cross-site' || (origin && new URL(origin).host !== req.headers.host)) { send(403, { error: '不允许跨站操作' }); return true; }
    }
    let body: Record<string, unknown> = {};
    if (req.method === 'POST') {
      try {
        let size = 0; const chunks: Buffer[] = [];
        for await (const chunk of req) { size += chunk.length; if (size > 8192) throw new Error('body too large'); chunks.push(chunk); }
        body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('object required');
      } catch { send(400, { error: '请求内容不正确' }); return true; }
    }
    if ((path === '/api/account/register' || path === '/api/account/login') && req.method === 'POST') {
      const ip = req.socket.remoteAddress ?? 'unknown', now = Date.now();
      for (const [key, value] of this.attempts) if (value.until < now) this.attempts.delete(key);
      const attempt = this.attempts.get(ip) ?? { count: 0, until: now + 15 * 60_000 };
      if (attempt.count >= 20 || this.attempts.size > 10000) { send(429, { error: '尝试过于频繁，请稍后再试' }); return true; }
      attempt.count++; this.attempts.set(ip, attempt);
      const username = String(body.username ?? '').trim().toLowerCase(), password = String(body.password ?? '');
      if (!/^[a-z0-9_-]{3,32}$/.test(username) || password.length < 8 || password.length > 128) { send(400, { error: '用户名为3–32位字母数字或_-，密码为8–128位' }); return true; }
      if (path.endsWith('/register')) {
        const salt = randomBytes(24).toString('hex');
        try { await this.pool.execute('INSERT INTO users(username,password_hash,salt) VALUES(?,?,?)', [username, await passwordHash(password, salt), salt]); }
        catch (err) { if ((err as { code?: string }).code === 'ER_DUP_ENTRY') { send(409, { error: '用户名已存在' }); return true; } throw err; }
      }
      const [rows] = await this.pool.execute<RowDataPacket[]>('SELECT id,username,role,salt,password_hash FROM users WHERE username=?', [username]);
      const row = rows[0];
      const candidate = await passwordHash(password, row?.salt ?? '000000000000000000000000000000000000000000000000');
      if (!row || !equal(candidate, row.password_hash)) { send(401, { error: '用户名或密码不正确' }); return true; }
      const token = randomBytes(32).toString('hex');
      await this.pool.execute('DELETE FROM sessions WHERE expires_at < UTC_TIMESTAMP()');
      await this.pool.execute('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 30 DAY))', [digest(token), row.id]);
      res.setHeader('Set-Cookie', this.cookie(req, token, SESSION_DAYS * 86400));
      send(200, { user: { id: Number(row.id), username: row.username, role: row.role }, sessionDays: SESSION_DAYS }); return true;
    }
    const user = await this.user(req);
    if (path === '/api/account/me' && req.method === 'GET') { send(200, { user, sessionDays: SESSION_DAYS }); return true; }
    if (!user) { send(401, { error: '请先登录' }); return true; }
    if (path === '/api/account/logout' && req.method === 'POST') {
      const token = (req.headers.cookie ?? '').split(';').map(v => v.trim()).find(v => v.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
      if (token) await this.pool.execute('DELETE FROM sessions WHERE token_hash=?', [digest(token)]);
      res.setHeader('Set-Cookie', this.cookie(req, '', 0)); send(200, { ok: true }); return true;
    }
    if (path === '/api/account/rooms' && req.method === 'GET') {
      const [owners] = await this.pool.execute<RowDataPacket[]>('SELECT r.room_id,u.username,r.user_id FROM room_owners r JOIN users u ON u.id=r.user_id');
      const list = hooks.list().filter(r => user.role === 'admin' || owners.some(o => o.room_id === r.id && Number(o.user_id) === user.id)).map(r => ({ ...r, owner: owners.find(o => o.room_id === r.id)?.username ?? null }));
      send(200, { rooms: list }); return true;
    }
    const match = /^\/api\/account\/rooms\/([a-z0-9-]{1,32})\/(claim|host|delete)$/.exec(path);
    if (match && req.method === 'POST') {
      const [, id, action] = match;
      if (!id || !hooks.exists(id)) { send(404, { error: '房间不存在' }); return true; }
      if (action === 'claim') {
        const [rows] = await this.pool.execute<RowDataPacket[]>('SELECT user_id FROM room_owners WHERE room_id=?', [id]);
        if (rows.length) { send(409, { error: '房间已经绑定账号' }); return true; }
        if (!hooks.verifyClaim(id, String(body.hostKey ?? ''))) { send(403, { error: '需要原浏览器的房主凭证；仅知道观众密码不能认领' }); return true; }
        try { await this.bind(id, user); } catch (err) { if ((err as {code?:string}).code !== 'ER_DUP_ENTRY') throw err; send(409, {error:'房间已经绑定账号'}); return true; }
        send(200, { ok: true }); return true;
      }
      if (!await this.own(id, user)) { send(403, { error: '没有管理此房间的权限' }); return true; }
      if (action === 'host') { send(200, { roomId: id, hostKey: hooks.hostKey(id) }); return true; }
      if (body.confirm !== id) { send(400, { error: '请输入房间码确认删除' }); return true; }
      // 先落库再断连接；持久记录删除后旧凭证不能再进。
      const connection = await this.pool.getConnection();
      try { await connection.beginTransaction(); await connection.execute('DELETE FROM room_owners WHERE room_id=?', [id]); await connection.execute('DELETE FROM room_data WHERE room_id=?', [id]); await connection.commit(); }
      catch (err) { await connection.rollback(); throw err; } finally { connection.release(); }
      hooks.remove(id); send(200, { ok: true }); return true;
    }
    send(404, { error: '接口不存在' }); return true;
  }
}
