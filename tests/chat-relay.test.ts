/**
 * 聊天 / 弹幕的服务端转发规则。
 *
 * 观众之间也要能看见彼此说话（以前只转给房主，观众 B 完全看不到观众 A 的弹幕）。
 * 这几条是硬规矩：
 *   - 观众发的聊天：房主收到，其它观众也收到，**自己不回环**（本地已经加过一条）；
 *   - 房主发的聊天：所有观众都收到；
 *   - 空消息 / 超长消息不转发（长度在服务端再验一次，不当客户端是可信的）。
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
const PORT = 29000 + Math.floor(Math.random() * 8000);
const BASE = `http://127.0.0.1:${PORT}`;

let child: ChildProcess | null = null;
let dataDir = '';
let serverLog = '';

class Client {
  readonly ws: WebSocket;
  readonly messages: Array<Record<string, unknown>> = [];
  private readonly used = new Set<number>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data: unknown) => {
      try {
        const parsed: unknown = JSON.parse(String(data));
        if (parsed && typeof parsed === 'object') this.messages.push(parsed as Record<string, unknown>);
      } catch {
        /* 忽略坏消息 */
      }
    });
  }

  static async open(query: string): Promise<Client> {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/signal?${query}`);
    const client = new Client(ws);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接超时')), 5000);
      ws.on('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.on('error', (error: Error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    await client.waitFor((msg) => msg.type === 'hello');
    return client;
  }

  send(message: unknown): void {
    this.ws.send(JSON.stringify(message));
  }

  async waitFor(
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 2000,
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (let index = 0; index < this.messages.length; index += 1) {
        if (this.used.has(index)) continue;
        const message = this.messages[index];
        if (message && predicate(message)) {
          this.used.add(index);
          return message;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('等待消息超时');
  }

  async expectNone(predicate: (msg: Record<string, unknown>) => boolean, waitMs = 500): Promise<boolean> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      for (let index = 0; index < this.messages.length; index += 1) {
        if (this.used.has(index)) continue;
        const message = this.messages[index];
        if (message && predicate(message)) return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return true;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

async function postJson(path: string, body: unknown): Promise<Response> {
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

before(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'looklook-chat-'));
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

async function makeRoom(): Promise<{ roomId: string; hostKey: string; token: string }> {
  const roomId = `chat-${Math.random().toString(36).slice(2, 8)}`;
  const created = await postJson('/api/room/persistent', { id: roomId, password: 'secret123' });
  assert.equal(created.status, 200);
  const { hostKey } = (await created.json()) as { hostKey: string };
  const unlocked = await postJson(`/api/room/${roomId}/unlock`, { password: 'secret123' });
  assert.equal(unlocked.status, 200);
  const { token } = (await unlocked.json()) as { token: string };
  return { roomId, hostKey, token };
}

describe('聊天 / 弹幕转发', () => {
  it('观众发的弹幕：房主收到、其它观众也收到、自己不回环', async () => {
    const { roomId, hostKey, token } = await makeRoom();
    const host = await Client.open(`room=${roomId}&role=host&key=${encodeURIComponent(hostKey)}`);
    const viewerA = await Client.open(`room=${roomId}&role=viewer&token=${encodeURIComponent(token)}`);
    const viewerB = await Client.open(`room=${roomId}&role=viewer&token=${encodeURIComponent(token)}`);
    try {
      // 等两边都进房（房主要先知道有观众，观众要知道自己的 id）
      await host.waitFor((msg) => msg.type === 'viewer-online');
      await new Promise((resolve) => setTimeout(resolve, 200));

      viewerA.send({ type: 'chat', text: 'A 的弹幕', at: Date.now(), danmaku: true });

      const atHost = await host.waitFor((msg) => msg.type === 'chat');
      assert.equal(atHost.text, 'A 的弹幕');
      assert.equal(typeof atHost.name, 'string');
      assert.equal(atHost.danmaku, true);

      const atB = await viewerB.waitFor((msg) => msg.type === 'chat');
      assert.equal(atB.text, 'A 的弹幕');
      assert.equal(typeof atB.name, 'string');
      // from 由服务端盖上，客户端伪造不了
      assert.equal(atB.from, atHost.from);

      assert.equal(await viewerA.expectNone((msg) => msg.type === 'chat'), true);
    } finally {
      host.close();
      viewerA.close();
      viewerB.close();
    }
  });

  it('房主发的聊天：所有观众都收到', async () => {
    const { roomId, hostKey, token } = await makeRoom();
    const host = await Client.open(`room=${roomId}&role=host&key=${encodeURIComponent(hostKey)}`);
    const viewerA = await Client.open(`room=${roomId}&role=viewer&token=${encodeURIComponent(token)}`);
    const viewerB = await Client.open(`room=${roomId}&role=viewer&token=${encodeURIComponent(token)}`);
    try {
      await host.waitFor((msg) => msg.type === 'viewer-online');
      await new Promise((resolve) => setTimeout(resolve, 200));

      host.send({ type: 'chat', text: '房主说话', at: Date.now() });

      assert.equal((await viewerA.waitFor((msg) => msg.type === 'chat')).text, '房主说话');
      assert.equal((await viewerB.waitFor((msg) => msg.type === 'chat')).text, '房主说话');
    } finally {
      host.close();
      viewerA.close();
      viewerB.close();
    }
  });

  it('空消息和超长消息不转发', async () => {
    const { roomId, hostKey, token } = await makeRoom();
    const host = await Client.open(`room=${roomId}&role=host&key=${encodeURIComponent(hostKey)}`);
    const viewer = await Client.open(`room=${roomId}&role=viewer&token=${encodeURIComponent(token)}`);
    try {
      await host.waitFor((msg) => msg.type === 'viewer-online');
      viewer.send({ type: 'chat', text: '   ', at: Date.now() });
      viewer.send({ type: 'chat', text: 'x'.repeat(5000), at: Date.now() });
      assert.equal(await host.expectNone((msg) => msg.type === 'chat'), true);
    } finally {
      host.close();
      viewer.close();
    }
  });
});
