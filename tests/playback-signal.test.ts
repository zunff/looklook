/**
 * 源控制消息的服务端路由测试。
 *
 * 重点不是「转发得通」，而是方向：
 *   - 观众的 playback-command 可以到房主（带服务端盖的 from）；
 *   - 观众伪造的 playback-state 绝不能到房主（否则房主界面会显示假状态）；
 *   - 房主的 playback-state 广播给观众，但房主的 playback-command 没有意义，丢弃；
 *   - 动作白名单 / 字段类型不合法的消息一律不转发。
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

/** 带缓冲区的信令连接：waitFor 只消费一次消息，expectNone 用来断言「没有转发」 */
class SignalClient {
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

  static async open(query: string): Promise<SignalClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/signal?${query}`);
    const client = new SignalClient(ws);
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

  /** true = 在等待窗口内没有出现匹配消息 */
  async expectNone(predicate: (msg: Record<string, unknown>) => boolean, waitMs = 400): Promise<boolean> {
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
  dataDir = await mkdtemp(join(tmpdir(), 'looklook-playback-'));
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

describe('源控制消息路由', () => {
  it('只转发合法指令，且 playback-state 只能由房主广播', async () => {
    const roomId = `pb-${Math.random().toString(36).slice(2, 8)}`;
    const created = await postJson('/api/room/persistent', { id: roomId, password: 'secret123' });
    assert.equal(created.status, 200);
    const { hostKey } = (await created.json()) as { hostKey: string };

    const unlocked = await postJson(`/api/room/${roomId}/unlock`, { password: 'secret123' });
    assert.equal(unlocked.status, 200);
    const { token } = (await unlocked.json()) as { token: string };

    const host = await SignalClient.open(`room=${roomId}&role=host&key=${encodeURIComponent(hostKey)}`);
    const viewer = await SignalClient.open(
      `room=${roomId}&role=viewer&token=${encodeURIComponent(token)}`,
    );

    try {
      const viewerHello = viewer.messages.find((msg) => msg.type === 'hello');
      assert.ok(viewerHello && typeof viewerHello.viewerId === 'string');
      const viewerId = viewerHello.viewerId as string;
      // 等房主拿到 viewer-online，确保房间成员关系已经建立
      await host.waitFor((msg) => msg.type === 'viewer-online' && msg.viewerId === viewerId);

      // 1. 观众的合法指令 → 房主，且 from 由服务端盖上
      viewer.send({ type: 'playback-command', action: 'pause', from: 'forged-id' });
      const command = await host.waitFor((msg) => msg.type === 'playback-command');
      assert.equal(command.action, 'pause');
      assert.equal(command.from, viewerId);

      // 2. 动作不在白名单 → 不转发
      viewer.send({ type: 'playback-command', action: 'seek' });
      assert.equal(await host.expectNone((msg) => msg.type === 'playback-command'), true);

      // 3. 观众伪造房主状态 → 不转发（否则房主界面会显示假状态）
      viewer.send({
        type: 'playback-state',
        available: true,
        paused: true,
        reason: 'ok',
        at: Date.now(),
      });
      assert.equal(await host.expectNone((msg) => msg.type === 'playback-state'), true);

      // 4. 房主的合法状态 → 广播给观众
      host.send({
        type: 'playback-state',
        available: true,
        paused: true,
        reason: 'ok',
        message: '源视频已暂停',
        at: 1234,
      });
      const state = await viewer.waitFor((msg) => msg.type === 'playback-state');
      assert.equal(state.available, true);
      assert.equal(state.paused, true);
      assert.equal(state.message, '源视频已暂停');
      assert.equal(state.at, 1234);

      // 5. 房主发指令没有意义 → 观众收不到
      host.send({ type: 'playback-command', action: 'pause' });
      assert.equal(await viewer.expectNone((msg) => msg.type === 'playback-command'), true);

      // 6. 字段不合法的房主状态 → 不广播
      host.send({ type: 'playback-state', available: 'yes', paused: true, reason: 'ok', at: 1 });
      assert.equal(await viewer.expectNone((msg) => msg.type === 'playback-state'), true);

      // 7. 房主点对点状态仍然走 to 路由
      host.send({
        type: 'playback-state',
        available: false,
        paused: null,
        reason: 'unavailable',
        at: 5678,
        to: viewerId,
      });
      const targeted = await viewer.waitFor(
        (msg) => msg.type === 'playback-state' && msg.at === 5678,
      );
      assert.equal(targeted.available, false);
      assert.equal(targeted.paused, null);
      assert.equal(targeted.reason, 'unavailable');
    } finally {
      viewer.close();
      host.close();
    }
  });
});