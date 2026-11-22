/**
 * /api/ice 的中继拼装：Cloudflare TURN 凭证的获取、缓存和失败回退。
 *
 * 这块最容易出的事不是「拿不到凭证」（那只是退回直连），而是
 * 「Cloudflare 抽风时把 STUN 也一起丢了」—— 那样连打洞的机会都没有。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

const BASE = [
  { urls: ['stun:stun.l.google.com:19302'] },
  { urls: ['stun:stun.qq.com:3478'] },
];

function withEnv(env, run) {
  const saved = {};
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  return run().finally(restore);
}

/** 每个用例用带 query 的 import 绕开模块级缓存 */
let seq = 0;
async function freshModule() {
  seq += 1;
  return import(`../src/server/turn.ts?case=${seq}`);
}

test('没配 Cloudflare 时原样返回，一个请求都不发', async () => {
  const turn = await freshModule();
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error('不该被调用');
  };

  await withEnv({ CF_TURN_KEY_ID: undefined, CF_TURN_API_TOKEN: undefined }, async () => {
    assert.deepEqual(await turn.resolveIceServers(BASE), BASE);
    assert.equal(turn.turnMode(BASE), 'none');
  });
  assert.equal(calls, 0);
});

test('配了 Cloudflare：把短期凭证拼在 STUN 后面，并且有缓存', async () => {
  const turn = await freshModule();
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return {
      ok: true,
      json: async () => ({
        iceServers: {
          urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478?transport=udp'],
          username: 'user-1',
          credential: 'cred-1',
        },
      }),
    };
  };

  await withEnv({ CF_TURN_KEY_ID: 'key-1', CF_TURN_API_TOKEN: 'token-1' }, async () => {
    const first = await turn.resolveIceServers(BASE);
    assert.equal(first.length, 3);
    assert.deepEqual(first.slice(0, 2), BASE);
    assert.deepEqual(first[2], {
      urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478?transport=udp'],
      username: 'user-1',
      credential: 'cred-1',
    });
    assert.equal(turn.turnMode(BASE), 'cloudflare');

    // 第二次走缓存，不再打 Cloudflare 的接口
    const second = await turn.resolveIceServers(BASE);
    assert.deepEqual(second, first);
    assert.equal(calls, 1);
  });
});

test('Cloudflare 出错时只丢中继，STUN 照常给', async () => {
  const turn = await freshModule();
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => 'unavailable' });

  await withEnv({ CF_TURN_KEY_ID: 'key-2', CF_TURN_API_TOKEN: 'token-2' }, async () => {
    const servers = await turn.resolveIceServers(BASE);
    assert.deepEqual(servers, BASE);
  });
});

test('返回里缺字段时也当失败处理，不会塞半条坏配置进去', async () => {
  const turn = await freshModule();
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ iceServers: { urls: ['turn:turn.cloudflare.com:3478?transport=udp'] } }),
  });

  await withEnv({ CF_TURN_KEY_ID: 'key-3', CF_TURN_API_TOKEN: 'token-3' }, async () => {
    assert.deepEqual(await turn.resolveIceServers(BASE), BASE);
  });
});
