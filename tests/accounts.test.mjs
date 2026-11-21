// Integration test: run after pnpm build with ACCOUNT_TEST_DB_* pointing at an isolated MySQL database ending in _test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

test('MySQL account permissions, sessions, and administrator room deletion', { skip: !process.env.ACCOUNT_TEST_DB_HOST, timeout: 60000 }, async () => {
  const database = process.env.ACCOUNT_TEST_DB_NAME ?? '';
  assert.match(database, /_test$/, 'Only run against an isolated test database');
  const data = await mkdtemp(join(tmpdir(), 'looklook-accounts-'));
  const suffix = randomBytes(4).toString('hex'), admin = 'admin-' + suffix, password = randomBytes(16).toString('hex');
  const port = process.env.ACCOUNT_TEST_PORT ?? '18086', base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env,
    HOST: '127.0.0.1', PORT: port, DATA_DIR: data,
    DB_HOST: process.env.ACCOUNT_TEST_DB_HOST, DB_PORT: process.env.ACCOUNT_TEST_DB_PORT ?? '3306',
    DB_USER: process.env.ACCOUNT_TEST_DB_USER, DB_PASSWORD: process.env.ACCOUNT_TEST_DB_PASSWORD, DB_NAME: database,
    BOOTSTRAP_ADMIN_USER: admin, BOOTSTRAP_ADMIN_PASSWORD: password,
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let ready = false;
    for (let i = 0; i < 150; i++) {
      try { if ((await fetch(base + '/api/health')).ok) { ready = true; break; } } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert(ready, 'Account server starts with MySQL');
    async function request(path, body, cookie) {
      const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : {'content-type': 'application/json'}) }, ...(body === undefined ? {} : {body: JSON.stringify(body)}) });
      return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0], headers: response.headers };
    }
    let result = await request('/api/account/register', {username: 'user-' + suffix, password});
    assert.equal(result.status, 200); assert.equal(result.body.user.role, 'user');
    assert.match(result.headers.get('set-cookie'), /HttpOnly/); assert.match(result.headers.get('set-cookie'), /Max-Age=2592000/);
    const owner = result.cookie;
    result = await request('/api/account/login', {username: admin, password});
    assert.equal(result.body.user.role, 'admin'); const administrator = result.cookie;
    result = await request('/api/room/persistent', {id: 'owned-' + suffix, password: 'room-password'}, owner);
    assert.equal(result.status, 200); const id = result.body.roomId;
    result = await request('/api/account/rooms', undefined, owner); assert(result.body.rooms.some(room => room.id === id));
    result = await request('/api/room/persistent', {id: 'anon-' + suffix, password: 'room-password'}); assert.equal(result.status, 401);
    result = await request('/api/account/register', {username: 'other-' + suffix, password}); const other = result.cookie;
    assert.equal((await request(`/api/account/rooms/${id}/host`, {}, other)).status, 403);
    assert.equal((await request(`/api/account/rooms/${id}/delete`, {confirm: id}, other)).status, 403);
    assert.equal((await request(`/api/account/rooms/${id}/delete`, {confirm: 'wrong'}, administrator)).status, 400);
    assert.equal((await request(`/api/account/rooms/${id}/delete`, {confirm: id}, administrator)).status, 200);
    assert.equal((await request('/api/room/' + id)).status, 404);
    assert.equal((await request('/api/account/logout', {}, owner)).status, 200);
    assert.equal((await request('/api/account/me', undefined, owner)).body.user, null);
  } finally {
    const exit = new Promise(resolve => child.once('exit', resolve));
    if (child.exitCode === null) { child.kill('SIGTERM'); await exit; }
    await rm(data, {recursive: true, force: true});
  }
});
