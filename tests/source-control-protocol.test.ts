import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PLAYBACK_UNAVAILABLE_MESSAGE,
  isPlaybackAction,
  isPlaybackCommand,
  isPlaybackState,
  isSignalMessage,
} from '../src/shared/protocol.ts';

const validState = {
  type: 'playback-state',
  available: true,
  paused: false,
  reason: 'ok',
  at: 1_700_000_000_000,
};

test('源控制动作只接受 pause / play / toggle', () => {
  for (const action of ['pause', 'play', 'toggle']) assert.equal(isPlaybackAction(action), true);
  for (const action of ['', 'PAUSE', 'seek', 'pause;alert(1)', null, undefined, 1, {}]) {
    assert.equal(isPlaybackAction(action), false);
  }
});

test('playback-command 必须有合法动作，不能只靠 type 混过服务端', () => {
  assert.equal(isPlaybackCommand({ type: 'playback-command', action: 'pause' }), true);
  assert.equal(isPlaybackCommand({ type: 'playback-command', action: 'toggle', from: 'x' }), true);
  assert.equal(isPlaybackCommand({ type: 'playback-command', action: 'seek' }), false);
  assert.equal(isPlaybackCommand({ type: 'playback-command' }), false);
  assert.equal(isPlaybackCommand({ type: 'playback-command', action: null }), false);
  assert.equal(isPlaybackCommand('playback-command'), false);
  assert.equal(isPlaybackCommand(null), false);
  assert.equal(isPlaybackCommand(['playback-command']), false);
});

test('playback-state 校验字段类型、原因白名单和说明长度', () => {
  assert.equal(isPlaybackState(validState), true);
  assert.equal(isPlaybackState({ ...validState, paused: null }), true);
  assert.equal(isPlaybackState({ ...validState, available: false, paused: null, reason: 'unavailable' }), true);
  assert.equal(isPlaybackState({ ...validState, message: '源标签页已关闭' }), true);

  assert.equal(isPlaybackState({ ...validState, available: 'yes' }), false);
  assert.equal(isPlaybackState({ ...validState, paused: 'no' }), false);
  assert.equal(isPlaybackState({ ...validState, reason: 'hacked' }), false);
  assert.equal(isPlaybackState({ ...validState, at: Number.NaN }), false);
  assert.equal(isPlaybackState({ ...validState, at: 'now' }), false);
  assert.equal(isPlaybackState({ ...validState, message: 'x'.repeat(201) }), false);
  assert.equal(isPlaybackState({ ...validState, type: 'playback-command' }), false);
  assert.equal(isPlaybackState({ ...validState, available: undefined }), false);
  assert.equal(isPlaybackState(undefined), false);
});

test('新增的源控制消息属于端到端信令，服务端会转发', () => {
  assert.equal(isSignalMessage({ type: 'playback-command', action: 'play' }), true);
  assert.equal(isSignalMessage({ ...validState }), true);
  assert.equal(isSignalMessage({ type: 'playback-state' }), true);
});

test('不可用文案保持一条，房主端和观众端不会各说各的', () => {
  assert.ok(PLAYBACK_UNAVAILABLE_MESSAGE.includes('源控制扩展'));
});