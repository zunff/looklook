/**
 * 输出音量 / iOS 混音台的单测：用假的 AudioContext 顶替浏览器。
 *
 * 这里守的是三条容易被改坏的约定：
 *   - 只有 iOS（needsWebAudio）那条路才建节点，桌面端一个节点都不建；
 *   - 总音量管所有流，压低系数只管画面那一路，语音不跟着变小；
 *   - retain() 只拆自己这一组，别把画面那条也顺手拆了。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VolumeGain } from '../src/client/volume-gain.ts';

class FakeParam {
  value = 1;
}

class FakeNode {
  connected: FakeNode[] = [];
  disconnected = false;
  connect(target: FakeNode): FakeNode {
    this.connected.push(target);
    return target;
  }
  disconnect(): void {
    this.disconnected = true;
  }
}

class FakeGain extends FakeNode {
  gain = new FakeParam();
}

class FakeContext {
  state: 'suspended' | 'running' = 'suspended';
  onstatechange: (() => void) | null = null;
  destination = new FakeNode();
  sources: FakeNode[] = [];
  gains: FakeGain[] = [];

  async resume(): Promise<void> {
    this.state = 'running';
    this.onstatechange?.();
  }

  createMediaStreamSource(): FakeNode {
    const node = new FakeNode();
    this.sources.push(node);
    return node;
  }

  createGain(): FakeGain {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }
}

function installFakeContext(): { contexts: FakeContext[] } {
  const contexts: FakeContext[] = [];
  (globalThis as unknown as { window: unknown }).window = {
    AudioContext: function FakeCtor(this: FakeContext) {
      const ctx = new FakeContext();
      contexts.push(ctx);
      return ctx;
    },
  };
  return { contexts };
}

const streamA = { id: 'a' } as unknown as MediaStream;
const streamB = { id: 'b' } as unknown as MediaStream;

test('桌面端（元素音量可写）一个节点都不建', async () => {
  const { contexts } = installFakeContext();
  const gain = new VolumeGain(false);
  assert.equal(gain.ready, true);
  assert.equal(await gain.ensure(), true);
  gain.attach(streamA, 'voice');
  gain.setVolume(0.3);
  assert.equal(contexts.length, 0);
});

test('iOS：接进图的流跟着总音量，压低只作用于单独设了系数的那路', async () => {
  installFakeContext();
  const gain = new VolumeGain(true);
  // 上下文还没起来：只登记，不建节点
  gain.attach(streamA, 'voice');
  gain.attach(streamB, 'media');
  assert.equal(await gain.ensure(), true);

  const nodes = [...appliedGains(gain)];
  assert.equal(nodes.length, 2);

  gain.setVolume(0.5);
  assert.deepEqual(appliedGains(gain), [0.5, 0.5]);

  // 画面那一路被「对方说话」压低，语音不动
  gain.setStreamFactor(streamB, 0.22);
  assert.deepEqual(appliedGains(gain), [0.5, 0.11]);

  // 语音单独调也一样只影响自己
  gain.setStreamFactor(streamA, 0.5);
  assert.deepEqual(appliedGains(gain), [0.25, 0.11]);

  // 取样系数后回到跟随总音量
  gain.setStreamFactor(streamA, null);
  assert.deepEqual(appliedGains(gain), [0.5, 0.11]);
});

test('iOS：retain 只拆自己这一组，画面那条留着', async () => {
  installFakeContext();
  const gain = new VolumeGain(true);
  gain.attach(streamA, 'voice');
  gain.attach(streamB, 'media');
  await gain.ensure();
  assert.equal(appliedGains(gain).length, 2);

  gain.retain('voice', []);
  const left = appliedGains(gain);
  assert.equal(left.length, 1);
  assert.equal(left[0], 1);

  // 再挂回来不会加倍
  gain.attach(streamA, 'voice');
  assert.equal(appliedGains(gain).length, 2);
});

test('上下文被挂起再恢复时整张图重建（iOS 切后台之后的那个坑）', async () => {
  const { contexts } = installFakeContext();
  const gain = new VolumeGain(true);
  gain.attach(streamA, 'voice');
  await gain.ensure();
  const ctx = contexts[0]!;
  assert.equal(ctx.sources.length, 1);

  // 系统挂起
  ctx.state = 'suspended';
  ctx.onstatechange?.();
  // 回到前台：resume + 重建
  assert.equal(await gain.resume(), true);
  assert.equal(ctx.sources.length, 2);
  assert.equal(appliedGains(gain).length, 1);
});

test('上下文起不来时如实说不能调', async () => {
  (globalThis as unknown as { window: unknown }).window = {
    AudioContext: function StuckCtor(this: FakeContext) {
      const ctx = new FakeContext();
      ctx.resume = async () => {};
      return ctx;
    },
  };
  const gain = new VolumeGain(true);
  assert.equal(await gain.ensure(), false);
  assert.equal(gain.ready, false);
});

/** 图里每一路现在的增益值，按接入顺序 */
function appliedGains(gain: VolumeGain): number[] {
  const ctx = (gain as unknown as { ctx: FakeContext | null }).ctx;
  if (!ctx) return [];
  return ctx.gains
    .filter((node) => !node.disconnected)
    .map((node) => node.gain.value);
}