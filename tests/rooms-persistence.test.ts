/**
 * 房间落盘 / 重启恢复的集成测试。
 *
 * 跑法：node --test tests/rooms-persistence.test.ts
 *
 * 这条不变量比什么都重要：房间是永久的，重启一次也不能丢，
 * 而且必须还原成「原来那个密码仍然能进、原来那个 hostKey 仍然是房主」。
 * 一旦这里坏了，房主会永久失去房间，没有任何补救手段。
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, it } from 'node:test';
import { WebSocket } from 'ws';

const SERVER_ENTRY = fileURLToPath(new URL('../dist/server/index.js', import.meta.url));

const PORT = 21000 + Math.floor(Math.random() * 8000);
const BASE = `http://127.0.0.1:${PORT}`;
const ROOM_ID = 'forever-room';
const PASSWORD = 'secret123';

let dataDir = '';
let child: ChildProcess | null = null;

async function startServer(): Promise<void> {
  child = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      ICE_SERVERS: '',
    },
    stdio: 'ignore',
  });

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(BASE + '/api/health')).ok) return;
    } catch {
      /* 还没起来 */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('服务端没能启动');
}

async function stopServer(): Promise<void> {
  if (!child) return;
  const dying = child;
  child = null;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 4000);
    dying.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    dying.kill('SIGTERM');
  });
}

function hostConnects(hostKey: string): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${PORT}/signal?room=${ROOM_ID}&role=host&key=${encodeURIComponent(hostKey)}`,
    );
    let settled = false;
    const timer = setTimeout(() => finish(false), 5000);
    function finish(ok: boolean): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve(ok);
    }
    ws.on('message', () => finish(true));
    ws.on('error', () => finish(false));
    ws.on('close', () => finish(false));
  });
}

before(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'looklook-persist-'));
  await startServer();
});

after(async () => {
  await stopServer();
  await rm(dataDir, { recursive: true, force: true });
});

it('重启之后房间、密码和房主凭证都还在', async () => {
  const created = await fetch(BASE + '/api/room/persistent', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: ROOM_ID, name: '永久房间', password: PASSWORD }),
  });
  assert.equal(created.status, 200);
  const { hostKey } = (await created.json()) as { hostKey: string };
  assert.ok(hostKey);

  // 落盘是防抖 200ms 的，等它写下去
  await new Promise((resolve) => setTimeout(resolve, 500));
  const onDisk = JSON.parse(await readFile(join(dataDir, 'rooms.json'), 'utf8')) as unknown[];
  assert.equal(onDisk.length, 1);

  await stopServer();
  await startServer();

  const list = (await (await fetch(BASE + '/api/rooms')).json()) as {
    rooms: Array<{ id: string; name: string; needsPassword: boolean }>;
  };
  const room = list.rooms.find((item) => item.id === ROOM_ID);
  assert.ok(room, '重启后房间应该还在');
  assert.equal(room.name, '永久房间');
  assert.equal(room.needsPassword, true);

  // 原来的密码还能用
  const unlock = await fetch(BASE + `/api/room/${ROOM_ID}/unlock`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(unlock.status, 200);

  // 原来的 hostKey 还是房主
  assert.equal(await hostConnects(hostKey), true);
  assert.equal(await hostConnects('some-other-key'), false);
});