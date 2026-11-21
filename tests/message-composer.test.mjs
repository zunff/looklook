import { test } from 'node:test';
import assert from 'node:assert/strict';
import { composerPlacement } from '../dist/public/client/message-composer.js';

test('independent input row remains within short keyboard viewports', () => {
  for (const height of [70, 90, 110, 180, 390]) {
    const contentHeight = height < 110 ? 60 : 82;
    const result = composerPlacement({left: 0, top: 25, width: 844, height}, contentHeight);
    assert(result.top >= 25);
    assert(result.top + contentHeight <= 25 + height);
    assert.equal(result.width, 828);
  }
});
test('composer uses viewport offset, not a duplicated keyboard bottom offset', () => {
  assert.deepEqual(composerPlacement({left: 12, top: 80, width: 390, height: 160}, 82), {left:20,top:150,width:374});
});
