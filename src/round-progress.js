'use strict';

// 更新一轮的最新进度，并判断是否刚刚结束等待点选。主进程和单测共用，
// 避免 IPC 回调里出现“先读取 choices、后声明”的暂时性死区问题。
function applyRoundProgress(pending, data, choices, now = Date.now()) {
  const wasWaitingChoice = !!(pending.progress &&
    Array.isArray(pending.progress.choices) && pending.progress.choices.length);
  const nowWaitingChoice = choices.length > 0;
  pending.progress = data;
  pending.progressAt = now;
  let restartWatchdog = false;
  if (!wasWaitingChoice && nowWaitingChoice) {
    // 每一轮新的点选等待各自享有最多 2 小时宽限，不沿用上一组选项的累计值。
    pending.choiceGraceMs = 0;
  } else if (wasWaitingChoice && !nowWaitingChoice) {
    // 全部点选完成、恢复生成：从当前时刻重新计算正常看门狗时限，避免用户在
    // 接近 25 分钟时才操作，后续回答/总结却立即被旧截止时间强杀。
    pending.choiceGraceMs = 0;
    pending.watchdogRestartedAt = now;
    restartWatchdog = true;
  }
  return { wasWaitingChoice, nowWaitingChoice, restartWatchdog };
}

module.exports = { applyRoundProgress };
