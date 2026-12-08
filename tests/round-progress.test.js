const { test } = require('node:test');
const assert = require('node:assert/strict');
const { applyRoundProgress } = require('../src/round-progress');

function progress(choices) {
  return {
    requestId: 'async-test',
    done: 1,
    total: 10,
    generating: 9,
    error: 0,
    choices,
  };
}

test('首次出现多家选项时进入等待并重置本轮宽限', () => {
  const pending = { choiceGraceMs: 300000 };
  const choices = [
    { id: 'minimax', name: 'MiniMax', options: ['方案一', '方案二'] },
    { id: 'zhipu', name: '智谱', options: ['继续', '调整'] },
  ];
  const data = progress(choices);
  const result = applyRoundProgress(pending, data, choices, 1000);

  assert.deepEqual(result, {
    wasWaitingChoice: false,
    nowWaitingChoice: true,
    restartWatchdog: false,
  });
  assert.equal(pending.progress, data);
  assert.equal(pending.progressAt, 1000);
  assert.equal(pending.choiceGraceMs, 0);
  assert.equal(pending.watchdogRestartedAt, undefined);
});

test('持续等待点选时不重置看门狗；全部点选后才重新计时', () => {
  const pending = {};
  const firstChoices = [{ id: 'minimax', name: 'MiniMax', options: ['A', 'B'] }];
  applyRoundProgress(pending, progress(firstChoices), firstChoices, 1000);

  const waiting = applyRoundProgress(pending, progress(firstChoices), firstChoices, 4000);
  assert.equal(waiting.wasWaitingChoice, true);
  assert.equal(waiting.nowWaitingChoice, true);
  assert.equal(waiting.restartWatchdog, false);
  assert.equal(pending.progressAt, 4000);

  const secondChoices = [
    { id: 'minimax', name: 'MiniMax', options: ['新方案一', '新方案二'] },
    { id: 'zhipu', name: '智谱', options: ['继续', '调整'] },
  ];
  const changed = applyRoundProgress(pending, progress(secondChoices), secondChoices, 8000);
  assert.equal(changed.restartWatchdog, false, '选项内容变化但仍在等待时不应重启正常看门狗');

  const resumed = applyRoundProgress(pending, progress([]), [], 12000);
  assert.deepEqual(resumed, {
    wasWaitingChoice: true,
    nowWaitingChoice: false,
    restartWatchdog: true,
  });
  assert.equal(pending.watchdogRestartedAt, 12000);
  assert.equal(pending.choiceGraceMs, 0);

  const running = applyRoundProgress(pending, progress([]), [], 15000);
  assert.equal(running.restartWatchdog, false, '恢复生成后的普通进度不应反复重启看门狗');
  assert.equal(pending.watchdogRestartedAt, 12000);
});

test('没有选项的普通进度不会触发看门狗重启', () => {
  const pending = {};
  const result = applyRoundProgress(pending, progress([]), [], 2000);
  assert.equal(result.restartWatchdog, false);
  assert.equal(pending.progressAt, 2000);
  assert.equal(pending.watchdogRestartedAt, undefined);
});
