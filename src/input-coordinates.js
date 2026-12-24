'use strict';

// 渲染层 getBoundingClientRect() 返回网页 CSS 像素；Electron sendInputEvent
// 的坐标按目标 webContents 的窗口 DIP 解释，需要乘以其 zoomFactor 换算。
// 2026-12-22 统信 UOS arm64 实测：MiMo zoomFactor=4/3，未换算的 (1020,542)
// 落到页面 (765,406.5)，正好点偏发送键；乘以 4/3 后命中 home_send_btn。
function normalizeZoom(zoom) {
  const n = Number(zoom);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function scalePoint(x, y, zoom) {
  const s = normalizeZoom(zoom);
  return { x: Number(x) * s, y: Number(y) * s };
}

module.exports = { normalizeZoom, scalePoint };
