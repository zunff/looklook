/**
 * 房间接口的集成测试。
 *
 * 跑法（不用编译，Node 24 自带类型擦除）：
 *   node --test tests/rooms.test.ts
 *
 * 每个用例共用一个临时 DATA_DIR 的子进程服务端，验证的是这次重构立下的几条硬规矩：
 *   1. 建房只有「带密码」这一条路，字段有长度上限；
 *   2. 临时房间接口已经下线，没有任何地方能匿名删房间；
 *   3. 房间列表不吐出任何凭证；
 *   4. 观众的 token 只能由密码换取，不能从列表/详情里白拿；
 *   5. 试错次数过多会被限流。
 *
 * 刻意不测「不会过期」—— 那需要改系统时钟，测起来比实现还脆。
 * 这一条由「服务端没有任何定时删房间的代码」来保证。
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';

const SERVER_ENTRY = fileURLToPath(new URL('../dist/server/index.js', import.meta.url));

const PORT = 21000 + Math.floor(Math.random() * 8000);
const BASE = `http://127.0.0.1:${PORT}`;

let child: ChildProcess | null = null;
let dataDir = '';
let serverLog = '';

function postJson(path: string, body: unknown): Promise<Response> {
  return fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function waitForServer(): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(BASE + '/api/health');
      if (res.ok) return;
    } catch {
      /* 还没起来 */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`服务端没能启动：\n${serverLog}`);
}

/** 打开一条信令连接：看服务端有没有发 hello，以及被拒时的 close code */
function signalOutcome(query: string): Promise<{ helloSent: boolean; code: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/signal?${query}`);
    let helloSent = false;
    let settled = false;
    const timer = setTimeout(() => finish(0), 5000);

    function finish(code: number): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve({ helloSent, code });
    }

    ws.on('message', () => {
      helloSent = true;
      finish(0);
    });
    ws.on('close', (code: number) => finish(code));
    ws.on('error', () => finish(0));
  });
}

before(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'looklook-rooms-'));
  child = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      ICE_SERVERS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    serverLog += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    serverLog += chunk.toString();
  });
  await waitForServer();
});

after(async () => {
  child?.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 300));
  await rm(dataDir, { recursive: true, force: true });
});

describe('建房', () => {
  it('没有密码就建不了房', async () => {
    const res = await postJson('/api/room/persistent', { id: 'test-room' });
    assert.equal(res.status, 400);
  });

  it('房间码和密码都有长度上限', async () => {
    assert.equal((await postJson('/api/room/persistent', { id: 'a', password: '1234' })).status, 400);
    assert.equal(
      (await postJson('/api/room/persistent', { id: '-bad-', password: '1234' })).status,
      400,
    );
    assert.equal(
      (await postJson('/api/room/persistent', { id: 'a'.repeat(33), password: '1234' })).status,
      400,
    );
    assert.equal(
      (await postJson('/api/room/persistent', { id: 'ok-room', password: '123' })).status,
      400,
    );
    assert.equal(
      (await postJson('/api/room/persistent', { id: 'ok-room', password: 'x'.repeat(129) })).status,
      400,
    );
  });

  it('建房成功后房间码重复会被拒绝', async () => {
    const res = await postJson('/api/room/persistent', {
      id: 'test-room',
      name: '测试房间',
      password: 'secret123',
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as { roomId?: string; hostKey?: string; name?: string };
    assert.equal(data.roomId, 'test-room');
    assert.equal(data.name, '测试房间');
    assert.ok(data.hostKey && data.hostKey.length > 10);

    const again = await postJson('/api/room/persistent', { id: 'test-room', password: 'whatever' });
    assert.equal(again.status, 409);
  });

  it('临时房间接口已经下线', async () => {
    const res = await fetch(BASE + '/api/room', { method: 'POST' });
    assert.equal(res.status, 410);
  });
});

describe('房间列表', () => {
  it('列出房间且不泄露任何凭证', async () => {
    const res = await fetch(BASE + '/api/rooms');
    assert.equal(res.status, 200);
    const text = await res.text();
    const data = JSON.parse(text) as { rooms?: Array<Record<string, unknown>> };

    assert.ok(Array.isArray(data.rooms));
    const room = data.rooms.find((item) => item.id === 'test-room');
    assert.ok(room, '新房间应该出现在列表里');
    assert.equal(room.name, '测试房间');
    assert.equal(room.needsPassword, true);
    assert.equal(room.hostOnline, false);

    // 关键：列表里绝不能出现房主凭证或密码哈希
    assert.ok(!text.includes('hostKey'));
    assert.ok(!text.includes('passwordHash'));
    assert.ok(!text.includes('salt'));
  });

  it('房间详情也不泄露凭证', async () => {
    const res = await fetch(BASE + '/api/room/test-room');
    assert.equal(res.status, 200);
    const text = await res.text();
    const data = JSON.parse(text) as Record<string, unknown>;
    assert.equal(data.exists, true);
    assert.equal(data.needsPassword, true);
    assert.ok(!text.includes('hostKey'));
    assert.ok(!text.includes('passwordHash'));
  });

  it('不存在的房间是 404', async () => {
    assert.equal((await fetch(BASE + '/api/room/nope-nope')).status, 404);
    assert.equal((await fetch(BASE + '/api/room/nope-nope/unlock', { method: 'POST' })).status, 404);
  });
});

describe('密码与信令', () => {
  it('密码不对换不到 token，密码对了可以', async () => {
    const wrong = await postJson('/api/room/test-room/unlock', { password: 'wrong-password' });
    assert.equal(wrong.status, 401);

    const right = await postJson('/api/room/test-room/unlock', { password: 'secret123' });
    assert.equal(right.status, 200);
    const data = (await right.json()) as { token?: string };
    assert.ok(data.token && data.token.length > 10);
  });

  it('没有 token 的观众连不上，带 token 才能进', async () => {
    const denied = await signalOutcome('room=test-room&role=viewer');
    assert.equal(denied.helloSent, false);
    assert.equal(denied.code, 4005);

    const unlock = await postJson('/api/room/test-room/unlock', { password: 'secret123' });
    const { token } = (await unlock.json()) as { token: string };
    const allowed = await signalOutcome(
      `room=test-room&role=viewer&token=${encodeURIComponent(token)}`,
    );
    assert.equal(allowed.helloSent, true);
  });

  it('房主没有对的 hostKey 连不上，有了能连上', async () => {
    const bad = await signalOutcome('room=test-room&role=host&key=not-the-key');
    assert.equal(bad.helloSent, false);
    assert.equal(bad.code, 4003);

    // hostKey 只在建房时返回一次；这里重新建一个房间取它
    const created = await postJson('/api/room/persistent', { id: 'host-room', password: 'secret123' });
    const { hostKey } = (await created.json()) as { hostKey: string };
    const good = await signalOutcome(`room=host-room&role=host&key=${encodeURIComponent(hostKey)}`);
    assert.equal(good.helloSent, true);
  });
});

describe('删除入口', () => {
  it('没有任何匿名删房间的接口', async () => {
    const del = await fetch(BASE + '/api/room/test-room', { method: 'DELETE' });
    assert.notEqual(del.status, 200);

    const delAll = await fetch(BASE + '/api/rooms', { method: 'DELETE' });
    assert.notEqual(delAll.status, 200);

    // 房间还在
    const info = await fetch(BASE + '/api/room/test-room');
    assert.equal(info.status, 200);
  });
});

describe('试错限流', () => {
  it('连续输错会被挡住', async () => {
    await postJson('/api/room/persistent', { id: 'rate-room', password: 'secret123' });

    let throttled = false;
    for (let i = 0; i < 30; i += 1) {
      const res = await postJson('/api/room/rate-room/unlock', { password: `wrong-${i}` });
      if (res.status === 429) {
        throttled = true;
        break;
      }
      assert.equal(res.status, 401);
    }
    assert.ok(throttled, '试错这么多次之后应该返回 429');
  });
});