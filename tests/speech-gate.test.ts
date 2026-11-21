import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SPEECH_GATE_DEFAULTS, SpeechGate } from '../dist/lib/client/speech-gate.js';

/** 按 120ms 一帧喂电平，返回每帧之后是否算「在说话」 */
function run(levels: number[], gate = new SpeechGate()): boolean[] {
  const step = 120;
  return levels.map((level, i) => gate.push(level, i * step));
}

test('一直安静时不会误判成说话', () => {
  const out = run([0, 0.02, 0.05, 0.08, 0.09, 0, 0.05]);
  assert.deepEqual(out, [false, false, false, false, false, false, false]);
});

test('电平冲上去立刻算说话', () => {
  const gate = new SpeechGate();
  assert.equal(gate.push(0.4, 0), true);
  assert.equal(gate.push(0.4, 120), true);
});

test('句间短停顿不会把视频音量放回去', () => {
  const gate = new SpeechGate({ holdMs: 500 });
  // 说 0.96 秒，停 240ms（两帧），再说
  const levels = [...Array(8).fill(0.4), 0.02, 0.02, 0.4, 0.4];
  const out = run(levels, gate);
  assert.ok(out.slice(8, 10).every(Boolean), '短停顿期间也得保持压低，否则会一顿一顿的');
  assert.equal(out[out.length - 1], true);
});

test('安静超过 hold 才回到不压低', () => {
  // 帧间隔 120ms：第 3 帧（t=240）开始安静，hold 240ms → t=480 那一帧才关
  const gate = new SpeechGate({ holdMs: 240 });
  const out = run([0.4, 0.4, 0.02, 0.02, 0.02, 0.02], gate);
  assert.deepEqual(out, [true, true, true, true, false, false]);
});

test('中间带不会把已经关掉的判决重新打开', () => {
  const middle = (SPEECH_GATE_DEFAULTS.closeLevel + SPEECH_GATE_DEFAULTS.openLevel) / 2;
  const gate = new SpeechGate();
  assert.equal(gate.push(middle, 0), false);
  assert.equal(gate.push(middle, 120), false);
});

test('中间带不会一直擦掉静音计时，底噪蹭着也能关', () => {
  const gate = new SpeechGate({ holdMs: 240 });
  // 说话 → 掉到底噪 → 蹭一下中间带 → 再掉回去
  const out = run([0.4, 0.4, 0.02, 0.14, 0.02, 0.02], gate);
  assert.equal(out[3], true, '中间带这一帧还没到 hold，应该还压着');
  assert.equal(out[out.length - 1], false, '总时长超过 hold 就该把音量放回去');
});

test('reset 之后重新从安静开始', () => {
  const gate = new SpeechGate();
  gate.push(0.4, 0);
  gate.reset();
  assert.equal(gate.push(0.02, 10_000), false);
});
