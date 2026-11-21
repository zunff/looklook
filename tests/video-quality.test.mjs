import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readQuality, resolutionScale, isVideoQuality } from '../dist/public/client/video-quality.js';

test('清晰度只按目标下采样，不放大低清源', () => {
  assert.equal(resolutionScale(1080, '720p'), 1.5);
  assert.equal(resolutionScale(2160, '1080p'), 2);
  assert.equal(resolutionScale(270, '1080p'), 1);
  assert.equal(resolutionScale(0, '720p'), 1);
  assert.equal(resolutionScale(1080, 'auto'), 1);
});
test('清晰度按房间恢复且容忍无效数据和禁用存储', () => {
  const storage = { getItem: key => ({'looklook.quality.one':'1080p','looklook.quality.two':'720p','looklook.quality.bad':'4k'})[key] ?? null };
  assert.equal(readQuality('one', storage), '1080p');
  assert.equal(readQuality('two', storage), '720p');
  assert.equal(readQuality('bad', storage), 'auto');
  assert.equal(readQuality('missing', storage), 'auto');
  assert.equal(readQuality('one', {getItem: () => {throw new Error('disabled');}}), 'auto');
  assert.equal(isVideoQuality('720p'), true);
  assert.equal(isVideoQuality('other'), false);
});
