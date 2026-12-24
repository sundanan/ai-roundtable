const { test } = require('node:test');
const assert = require('node:assert');
const { normalizeZoom, scalePoint } = require('../src/input-coordinates');

test('鼠标坐标按目标 webContents 的 zoomFactor 换算', () => {
  assert.deepStrictEqual(scalePoint(1020, 542, 4 / 3), { x: 1360, y: 722.6666666666666 });
  assert.deepStrictEqual(scalePoint(100, 200, 1), { x: 100, y: 200 });
});

test('异常缩放值安全回退为 1，不产生 NaN 坐标', () => {
  for (const z of [undefined, null, 0, -1, NaN, 'not-a-number']) {
    assert.strictEqual(normalizeZoom(z), 1);
    assert.deepStrictEqual(scalePoint(10, 20, z), { x: 10, y: 20 });
  }
});
