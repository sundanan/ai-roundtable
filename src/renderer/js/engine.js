/* global roundtable */
/**
 * 轮次生命周期层（引擎宿主侧）。
 * 职责：广播、轮询抓取与判稳、单家补发、停止、进度汇总、发送/停止一体按钮、
 * 服务编排（HTTP/agent 经 IPC 触发轮次）与桌面总结落库薄封装。
 * 依赖：js/core.js（注入脚本/发送/清洗/错误分类）、js/panels.js（面板与视觉状态）、
 * js/summary.js（总结，调用期引用）。
 */

// ================= 广播 =================
const promptEl = document.getElementById('prompt');
const sendBtn = document.getElementById('send-btn');
const summarizeBtn = document.getElementById('summarize-btn');
const progressText = document.getElementById('progress-text');
const progressFill = document.getElementById('progress-fill');

// 发送/停止一体按钮：同一元素双形态——空闲为蓝色「发送」；本轮任一家处于
// sending/generating 时原地变红色「⏹ 停止」。只切文案与配色类，不增删节点，
// 右上按钮组布局恒定（旧独立停止按钮插入网格会把「总结」挤列，整排按钮抖动）。
// 形态由 updateProgress 依面板计数统一驱动，广播/单家补发/停止三条路径都覆盖。
function syncSendStopButton(stopping) {
  const mode = stopping ? 'stop' : 'send';
  if (sendBtn.dataset.mode === mode) return;
  sendBtn.dataset.mode = mode;
  sendBtn.classList.toggle('stopping', stopping);
  sendBtn.textContent = stopping ? '⏹ 停止' : '发送';
  sendBtn.disabled = false;
  sendBtn.title = stopping
    ? '停止本轮：中断等待与轮询，已交卷的回复保留'
    : '发送到勾选各家（Ctrl+Enter）';
}

let currentQuestion = ''; // 本轮问题原文，抓取时用于排除"把问题当答案"
let attachThisRound = false; // 本轮是否携带输入框附件（仅桌面 GUI 发送为 true）
let activeRoundIds = null; // 本轮参与面板 id 集合；null=全部（改进2 可选子集）
let desktopRoundSaved = false; // 改进1：桌面端本轮是否已落库（防重复总结时重复落库）
let roundSettleHandled = false; // 本轮"全部到终态"收尾是否已做（完成通知/自动总结只触发一次）

// V5：失败态文案（视觉分级见 panels.setCardState；分类逻辑在 core.detectErrorCategory）
const ERR_LABELS = { risk: '🛡 需人工验证', timeout: '⏱ 超时可重试', sendfail: '⚠ 发送失败' };

// 单家发送任务：重置会话 → 抓基线 → 发送（失败重试一次 → 标记的家刷新重发）→ 更新状态。
// 广播与单家补发共用。
// 动态节流（改进A）：sending/generating 的面板关闭节流（隐藏窗口下流式渲染不停摆），
// 终态恢复节流（空闲页面省 CPU、允许 Chromium 回收后台资源）。仅在状态跨越时发 IPC
let roundActiveSynced = false;

function applyPanelThrottling(p) {
  const shouldThrottle = p.state !== 'sending' && p.state !== 'generating';
  if (p.throttling === shouldThrottle) return;
  p.throttling = shouldThrottle;
  try {
    roundtable.setThrottling(p.webview.getWebContentsId(), shouldThrottle);
  } catch {}
}
async function runSendTask(p, text) {
  p.lastActivityAt = Date.now(); // 活动看门狗起点：广播与 ↻ 单家补发共用此路径
  // 每轮开新会话：先回站点入口页再提问，避免上一轮问答留在模型上下文里
  // （2026-08-18 实测 deepseek 面板连续三轮进同一会话，回答互相污染、
  // 交叉验证失真；总结者面板一直是同样做法）。适配器可设 resetBeforeSend:false 退出。
  if (p.adapter.resetBeforeSend !== false) {
    // 开屏后从未用过的家（pageDirty=false）：页面已是干净新会话，跳过重载，
    // 只等输入框就绪即发送——首发送快 8~12s（2026-09-07 用户要求"打开即用"）。
    // 手动全屏看过（focusPanel 标脏）或本轮已用过的家：照旧重载保上下文干净。
    let skipped = false;
    if (p.pageDirty === false) {
      const waitReady = `(function () {
        function vis(el) { if (!el) return false; var r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }
        var sels = ${JSON.stringify(p.adapter.inputSelectors)};
        for (var i = 0; i < sels.length; i++) {
          try { var els = document.querySelectorAll(sels[i]); for (var j = 0; j < els.length; j++) if (vis(els[j])) return true; } catch (e) {}
        }
        return false;
      })()`;
      for (let w = 0; w < 30; w++) {
        try { if (await execInPanel(p.webview, waitReady)) { skipped = true; break; } } catch {}
        await sleep(700);
      }
    }
    if (skipped) {
      setStatus(p.statusEl, '页面就绪');
    } else {
      try { p.webview.loadURL(p.adapter.url).catch(() => {}); } catch {}
      await waitWebviewReady(p.webview);
      await sleep(4000); // 等 SPA 初始化出输入框
    }
    p.pageDirty = false;
  }
  // 发送前先抓当前"上一条回复"作基线：本轮若始终抓到同样的内容，说明是新回复没到，
  // 不能把上一轮遗留当成本轮答案（曾导致 4 家回陈旧内容）。
  try {
    const pre = await execInPanel(p.webview, buildScrapeScript(p.adapter, ''));
    if (pre && pre.ok && !pre.pending) p.baselineText = cleanReply(pre.text);
  } catch {}
  // 附件（随问题分发）：按各家 attach 配置上传，chip 校验失败自动降级纯文本
  p.attachNote = '';
  p.attachDropped = false; // 附件半路被放弃（阻塞发送兜底）时置位，完成态在行上标注
    p.replyTruncated = false; // 回复超过抓取安全上限被显式截断时置位
  resetChoiceState(p);
  const att = typeof getActiveAttachment === 'function' ? getActiveAttachment() : null;
  if (att && attachThisRound && p.adapter.attach &&
      p.adapter.maxAttachMB && Math.ceil((att.size || 0) / 1048576) > p.adapter.maxAttachMB) {
    // 单文件超平台上限：直接纯文本（如 Kimi 10MB 硬限制，2026-10-17 实测）
    setStatus(p.statusEl, `该家单文件上限 ${p.adapter.maxAttachMB}MB，纯文本发送`);
    diagEvent('attach-oversize', p.adapter.id);
  } else if (att && attachThisRound && p.adapter.attach) {
    setStatus(p.statusEl, '上传附件…');
    const attRes = await roundtable
      .attachFile(p.webview.getWebContentsId(), att.path, att.name, p.adapter.attach)
      .catch(() => null);
    if (attRes && attRes.ok) {
      p.attachNote = '📎';
      diagEvent('attach-ok', p.adapter.id);
      // 附件上传后发送键有禁用窗口（MiMo 曾"发送未生效"卡住）：轮询等按钮恢复可点，
      // 最多 12s；探测失败不阻塞，交给 sendToPanel 的三段降级自行处理
      setStatus(p.statusEl, '等待发送就绪…');
      const probe = `(function () {
        function vis(el) { if (!el) return false; var r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }
        function ready(b) {
          return !b.disabled && b.getAttribute('aria-disabled') !== 'true' && getComputedStyle(b).cursor !== 'not-allowed';
        }
        var sels = ${JSON.stringify(p.adapter.sendSelectors || [])};
        // MiMo 等结构定位（按钮无 send 标识）限定在 textarea 容器内找，避免误配侧栏按钮
        if (!sels.length) sels = ['div:has(> div > textarea) button:last-child'];
        for (var i = 0; i < sels.length; i++) {
          try {
            var els = document.querySelectorAll(sels[i]);
            for (var j = 0; j < els.length; j++) {
              if (!vis(els[j])) continue;
              // MiMo 的 button:last-child 可能命中多个容器：要求邻近 textarea（2 层内）
              var near = els[j].closest('div') || els[j];
              var box = near.parentElement && near.parentElement.parentElement ? near.parentElement.parentElement : near;
              if (!box.querySelector('textarea')) continue;
              return ready(els[j]);
            }
          } catch (e) {}
        }
        return true; // 专属选择器全未命中（页面改版等）不阻塞，交给 sendToPanel 报错
      })()`;
      await sleep(2500); // 起步等待：附件解析上传普遍有 1~3s 禁用窗口
      // 大附件（10MB+）站点上传完成后才启用发送键，等待放宽到 60s
      for (let w = 0; w < 30; w++) {
        try { if (await execInPanel(p.webview, probe)) break; } catch {}
        await sleep(2000);
      }
    } else {
      setStatus(p.statusEl, '附件不可用，纯文本发送');
      diagEvent('attach-fail', p.adapter.id);
    }
  }
  try {
    let res = await sendToPanel(p.adapter, p.webview, text);
    // 改进4：发送失败自动重试一次（间隔 1.5s），治偶发的注入/发送失败
    if (!res || !res.ok) {
      setStatus(p.statusEl, '重试中…');
      await sleep(1500);
      res = await sendToPanel(p.adapter, p.webview, text);
    }
    // 刷新重发恢复（仅 reloadOnSendFail 标记的家，如 Kimi）：页面会话状态损坏时
    // 内容填进输入框也提交报错，手动「刷新+重贴」可恢复——自动化做同样的事
    if ((!res || !res.ok) && p.adapter.reloadOnSendFail) {
      setStatus(p.statusEl, '刷新页面重发中…');
      setCardState(p, '发送异常，刷新页面重发中…', 'warn');
      p.webview.reload();
      await waitWebviewReady(p.webview);
      await sleep(4000); // 等 SPA 初始化出输入框
      res = await sendToPanel(p.adapter, p.webview, text);
      if (!res || !res.ok) {
        await sleep(1500);
        res = await sendToPanel(p.adapter, p.webview, text);
      }
    }
    // 附件兜底（2026-09-22 实测）：附件未真正就绪时部分站点（deepseek/minimax/mimo）
    // 内部禁用发送键（DOM 属性看不出、cursor:not-allowed），点击/回车全被静默吞掉，
    // 表现为"文字和附件都在、就是发不出去"。此时放弃附件、重载页面纯文本重发，
    // 保证本轮有答案、无需用户手动点击。
    if ((!res || !res.ok) && p.attachNote === '📎') {
      setStatus(p.statusEl, '附件阻塞发送，改纯文本重发…');
      p.attachNote = '';
      p.attachDropped = true; // 完成态行上标注「附件未就绪降级纯文本」，不再静默
      diagEvent('attach-dropped', p.adapter.id);
      try { p.webview.loadURL(p.adapter.url).catch(() => {}); } catch {}
      await waitWebviewReady(p.webview);
      await sleep(4000);
      res = await sendToPanel(p.adapter, p.webview, text);
    }
    if (res && res.ok) {
      p.pageDirty = true;
      if (p.state === 'sending') {
        p.state = 'generating';
        p.genStart = Date.now();
        setCardState(p, '生成中…', 'warn');
        p.rowBodyEl.className = 'row-body placeholder';
        p.rowBodyEl.textContent = '等待回复…';
      }
      if (!roundAborted) setStatus(p.statusEl, '已发送'); // 停止后不改写「已停止」
      diagEvent('sent', p.adapter.id);
    } else {
      p.state = 'error';
      p.pageDirty = true;
      const msg = (res && res.error) || '注入失败';
      diagEvent('send-failed', `${p.adapter.id} ${msg}`);
      setStatus(p.statusEl, msg);
      const cat = await detectErrorCategory(p, msg);
      setCardState(p, ERR_LABELS[cat], 'err', cat);
      p.rowBodyEl.className = 'row-body error';
      p.rowBodyEl.textContent =
        msg + (cat === 'risk'
          ? '。页面可能需要登录/验证：点「🛡 去验证」全屏处理，回来后自动补发。'
          : '。可点行尾 ↻ 仅重发该家，或全屏手动发送。');
    }
  } catch (e) {
    p.state = 'error';
    p.pageDirty = true;
    const msg = String(e.message || e).slice(0, 60);
    setStatus(p.statusEl, `失败：${msg}`);
    const cat = await detectErrorCategory(p, msg);
    setCardState(p, ERR_LABELS[cat], 'err', cat);
    p.rowBodyEl.className = 'row-body error';
    p.rowBodyEl.textContent =
      msg + (cat === 'risk'
        ? '。页面可能需要登录/验证：点「🛡 去验证」全屏处理，回来后自动补发。'
        : '。可点行尾 ↻ 仅重发该家，或全屏手动发送。');
  }
  updateProgress();
}

async function broadcast(text, siteIds) {
  roundAborted = false; // 新一轮开始，清除上一轮的停止标记
  diagStart(text); // 轻量诊断：本轮时间线开始（收尾在 checkRoundSettled）
  // 按钮切「⏹ 停止」不在这里手工改写：下方标记面板 sending 后由 updateProgress 统一驱动
  currentQuestion = text;
  // 微信/agent 发起的轮次：问题同步显示到输入框（桌面端 submit 本就来自输入框）
  promptEl.value = text;
  autoGrow();
  desktopRoundSaved = false;
  roundSettleHandled = false;
  // 计算本轮参与面板（改进2：可选子集；缺省全部）
  const scope =
    siteIds && siteIds.length
      ? [...panels.values()].filter((p) => siteIds.includes(p.adapter.id))
      : [...panels.values()];
  activeRoundIds = new Set(scope.map((p) => p.adapter.id));

  for (const p of panels.values()) {
    collapseRow(p); // I2：新一轮开始，收起上一轮展开的行
    if (activeRoundIds.has(p.adapter.id)) {
      p.reply = '';
      p.lastText = '';
      p.stableCount = 0;
      p.staleCount = 0; // 连续抓到陈旧回复的次数
      p.baselineText = ''; // 发送前的上一条回复（陈旧检测基线）
      p.genStart = null;
      resetChoiceState(p);
      p.state = 'sending';
      p.row.style.display = ''; // 优化4：参与的家显示
      setStatus(p.statusEl, '发送中…');
      setCardState(p, '发送中…', 'info');
      p.rowBodyEl.className = 'row-body placeholder';
      p.rowBodyEl.textContent = '正在发送…';
    } else {
      // 未参与的家只隐藏行、标"本轮未参与"，保留其 reply（子集广播不该清空别家成果）
      p.state = 'idle';
      p.row.style.display = 'none'; // 优化4：未参与的家隐藏，回复区更聚焦
      setStatus(p.statusEl, '本轮未参与');
      setCardState(p, '本轮未参与', '');
    }
  }
  updateProgress();
  startPoller();

  const tasks = scope.map((p) => runSendTask(p, text));
  await Promise.allSettled(tasks);
  updateProgress(); // 发送阶段结束：是否仍有家在生成，由面板计数统一决定按钮形态
}

// I3：「去验证」返回后自动补发（等页面稳定再发，避免刚收起就打字失败）。
// 多家同时待补发时依次排队；该家已在发送/生成中则跳过。
function scheduleVerifyResends() {
  for (const p of panels.values()) {
    if (!p.pendingVerifyResend) continue;
    p.pendingVerifyResend = false;
    if (p.rowVerifyBtn) p.rowVerifyBtn.hidden = true;
    const target = p;
    setTimeout(() => {
      if (target.state === 'sending' || target.state === 'generating') return;
      if (!currentQuestion) return; // 没有本轮问题无从补发
      setCardState(target, '验证后补发…', 'info');
      resendPanel(target.adapter.id);
    }, 1500);
  }
}

// 单家补发（行尾 ↻ 按钮）：只重发该家，不清空其他家回复，不影响本轮总结范围
async function resendPanel(id) {
  const p = panels.get(id);
  if (!p || !currentQuestion) return;
  if (p.state === 'sending' || p.state === 'generating') return; // 正在发送/生成，不重复发
  if (!activeRoundIds) activeRoundIds = new Set([...panels.keys()]);
  activeRoundIds.add(id); // 之前未参与的家补发后也纳入本轮
  roundSettleHandled = false; // 补发后重新允许"全部到终态"收尾（通知/自动总结）
  attachThisRound = true;
  p.row.style.display = '';
  p.reply = '';
  p.lastText = '';
  p.stableCount = 0;
  p.staleCount = 0;
  p.baselineText = '';
  p.genStart = null;
  resetChoiceState(p);
  p.state = 'sending';
  setStatus(p.statusEl, '发送中…');
  setCardState(p, '补发中…', 'info');
  p.rowBodyEl.className = 'row-body placeholder';
  p.rowBodyEl.textContent = '正在补发…';
  updateProgress();
  startPoller();
  await runSendTask(p, currentQuestion);
}

function submit() {
  const text = promptEl.value.trim();
  if (!text) return;
  // 本轮仍在进行时不受理新广播（快捷键入口同样拦住；界面此时按钮已是「停止」）
  if ([...panels.values()].some((p) => p.state === 'sending' || p.state === 'generating')) {
    progressText.textContent = '本轮仍在进行，可点「⏹ 停止」结束后再提问';
    return;
  }
  // HTTP/agent 服务轮次进行中（含其总结阶段）同样不受理：此时广播会覆写
  // currentQuestion/roundScope，让在途服务轮拿到错题错答、总结拼上空附录
  if (serviceBusy || activeServiceRequestId) {
    progressText.textContent = '服务轮次处理中（HTTP/agent 触发），结束后再提问';
    return;
  }
  // 发送后保留输入文本（便于对照/改问再发）；清空请用「新问题」按钮
  const selected = getSelectedIds();
  if (!selected.length) {
    progressText.textContent = '未选择参与家，请在「设置」里勾选';
    return;
  }
  attachThisRound = true; // 桌面发送携带输入框附件（若有）
  broadcast(text, selected);
}

sendBtn.addEventListener('click', () => {
  if (sendBtn.dataset.mode === 'stop') stopRound();
  else submit();
});

// ================= 轮询抓取回复 =================
const POLL_INTERVAL = 3000;
// 面板级活动看门狗：发送后持续这么久抓取毫无进展（既非 pending 也抓不到文本，
// 如执行异常/返回空）→ 判错误。兜底"静默卡死"盲区——陈旧检测只覆盖"抓到与基线
// 相同的旧文本"，抓空/异常会无限空转到轮次上限（2026-08-24 实测千问改版后
// 420s 零回复且不判错，白白吃满整轮）。
// 180s 曾误杀正常生成：深度思考/联网研究阶段页面可能长时间无可读文本
// （DeepSeek/MiMo 的思考块还会被剪枝），2026-09 按用户反馈放宽到 7 分钟；
// 个别家可用适配器 stallTimeout 覆盖。
const PANEL_STALL_MS = 420000;
let poller = null;

function startPoller() {
  if (poller) return;
  poller = setInterval(pollOnce, POLL_INTERVAL);
}

function stopPoller() {
  if (poller) {
    clearInterval(poller);
    poller = null;
  }
}

// ================= 停止本轮（右上角 ⏹ 按钮） =================
// 语义：中断等待与轮询；已交卷的回复原样保留，未完的家标记「已停止」（可 ↻ 重发）。
// 发送管线（runSendTask）不强行中断--网页里可能已实际发出，只是不再等它的回复。
let roundAborted = false;

function stopRound() {
  if (sendBtn.dataset.mode !== 'stop') return;
  roundAborted = true;
  stopPoller();
  for (const p of roundScope()) {
    if (p.state === 'sending' || p.state === 'generating') {
      p.state = 'error';
      p.genStart = null;
      resetChoiceState(p);
      setCardState(p, '⏹ 已停止', 'warn');
      p.rowBodyEl.className = 'row-body placeholder';
      p.rowBodyEl.textContent = '已手动停止，可点 ↻ 重发';
      setStatus(p.statusEl, '已停止');
    }
  }
  updateProgress(); // 面板到终态后由 syncSendStopButton 自动复原「发送」
}

// ================= 轻量诊断时间线（P2，2026-11-26 审计建议10）=================
// 每轮记录关键时间点（开始/附件/发送/首次正文/完成/总结），收尾时整条推给主进程
// 留存最近 20 轮（HTTP GET /diagnostics 读取）。目的：排障时直接判断慢在
// 发送、上传、生成、抓取还是总结哪一段，减少"再测一轮看看"的盲排查。
const DIAG_MAX_ROUNDS = 20; // 主进程侧同样按此上限留存
let diagCur = null;

function diagStart(question) {
  diagCur = {
    startedAt: Date.now(),
    question: String(question || '').slice(0, 200),
    events: [{ t: 0, type: 'round-start' }],
  };
}

function diagEvent(type, detail) {
  if (!diagCur) return;
  const ev = { t: Date.now() - diagCur.startedAt, type };
  if (detail !== undefined) ev.detail = String(detail).slice(0, 120);
  diagCur.events.push(ev);
}

function diagFinish() {
  if (!diagCur) return;
  const round = diagCur;
  diagCur = null;
  try {
    roundtable.reportDiag(round); // 主进程留存（脱敏不做：仅本机 127.0.0.1 可读，同历史接口）
  } catch {}
}

// 「＋ 新问题」配套复位：除清空输入框（ui.js 已做）外，把轮次相关界面全部归位
// 待命——回复行回「待发送/尚未发送」（含被隐藏的未参与行重新显示）、进度归零、
// 总结/发送按钮复原、总结面板复位空态骨架（lastSummary 同步清空）。
// 轮次/总结进行中不做复位，只清输入框。
function resetToStandby() {
  if ([...panels.values()].some((p) => p.state === 'sending' || p.state === 'generating')) return;
  if (serviceBusy || summarizeBusy || activeServiceRequestId) return;
  roundAborted = false;
  stopPoller();
  currentQuestion = '';
  desktopRoundSaved = false;
  activeRoundIds = null;
  for (const p of panels.values()) {
    collapseRow(p);
    p.reply = '';
    p.lastText = '';
    p.stableCount = 0;
    p.staleCount = 0;
    p.baselineText = '';
    p.genStart = null;
    p.pendingVerifyResend = false;
    p.attachNote = '';
    p.attachDropped = false;
    p.replyTruncated = false;
    resetChoiceState(p);
    p.state = 'idle';
    p.row.style.display = '';
    p.row.classList.remove('failed');
    setStatus(p.statusEl, '');
    setCardState(p, '待发送', '');
    p.rowBodyEl.className = 'row-body placeholder';
    p.rowBodyEl.textContent = '尚未发送';
  }
  clearAttachmentChips();
  progressText.textContent = '尚未开始';
  progressFill.style.width = '0%';
  progressFill.className = '';
  summarizeBtn.disabled = true;
  summarizeBtn.textContent = '总结';
  summarizeBtn.title = '4 家交卷后可提前总结';
  syncSendStopButton(false);
  resetSummaryPanel();
}

// ================= 可点击选项：人工点选后继续抓取 =================
// 不自动代选、不重发问题。choiceRequired 期间 p.state 仍是 generating，因此
// 不会进入 done/error、不会触发总结；稳定计数持续清零，轮询继续观察后续回答。
function resetChoiceState(p) {
  p.choiceRequired = false;
  p.choiceOptions = [];
  p.choiceNotified = false;
  p.choiceNotifySignature = '';
  p.choiceWaitStartedAt = null;
  p.choiceMissingRounds = 0;
  p.choiceText = '';
  p.hasFreshReply = false;
  if (p.rowChoiceBtn) p.rowChoiceBtn.hidden = true;
  if (p.row) p.row.classList.remove('choice-waiting');
}

function updateChoiceWaiting(p, rawChoices, { pending = false, text = '' } = {}) {
  const options = Array.isArray(rawChoices)
    ? rawChoices.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8)
    : [];
  if (options.length) {
    const isNew = !p.choiceRequired;
    p.choiceRequired = true;
    p.choiceOptions = options;
    p.choiceMissingRounds = 0;
    p.stableCount = 0;
    if (text) p.choiceText = text;
    if (isNew) {
      p.choiceWaitStartedAt = Date.now();
      diagEvent('choice-required', `${p.adapter.id}: ${options.join(' / ')}`);
      if (!p.lastText) {
        p.rowBodyEl.className = 'row-body placeholder';
        p.rowBodyEl.textContent = '检测到可点击选项，请点「👆 去点选」或打开该家页面操作；选择后自动继续抓取。';
      }
    }
    const notifySignature = options.join('\u0001');
    if (!p.choiceNotified || p.choiceNotifySignature !== notifySignature) {
      p.choiceNotified = true;
      p.choiceNotifySignature = notifySignature;
      notify('AI 圆桌', `${p.adapter.name} 有选项待你点选`);
    }
    setStatus(p.statusEl, '等待手动点选选项');
    setCardState(p, `待点选 ${options.length} 项`, 'warn');
    p.rowStateEl.title = `请在 ${p.adapter.name} 页面点选：${options.join(' / ')}。选择后继续抓取，不会重发原问题。`;
    return true;
  }
  if (!p.choiceRequired) return false;
  // 点击后页面可能重渲染，选项会短暂消失。连续两轮确认消失，或已进入 pending /
  // 抓到不同文本，才解除等待，避免选项尚未重新挂载就误判完成。
  p.choiceMissingRounds = (p.choiceMissingRounds || 0) + 1;
  const textChanged = !!text && !!p.choiceText && text !== p.choiceText;
  if (!pending && !textChanged && p.choiceMissingRounds < 2) {
    p.stableCount = 0;
    return true;
  }
  p.choiceRequired = false;
  p.choiceOptions = [];
  p.choiceNotified = false;
  p.choiceNotifySignature = '';
  p.choiceWaitStartedAt = null;
  p.choiceMissingRounds = 0;
  p.choiceText = '';
  if (p.rowChoiceBtn) p.rowChoiceBtn.hidden = true;
  p.row.classList.remove('choice-waiting');
  setStatus(p.statusEl, '已点选，继续抓取…');
  setCardState(p, '生成中…', 'warn');
  return false;
}

async function pollOnce() {
  const tasks = [...panels.values()].map(async (p) => {
    if (p.state === 'done' || p.state === 'idle') return;
    // 活动看门狗：发送后长时间抓取毫无进展（执行超时/返回空，既非 pending 也无文本）
    // → 判错误，不再静默空转到轮次上限。error 面板不查（保留"迟到回复复活"机会）。
    if ((p.state === 'sending' || p.state === 'generating') && p.lastActivityAt && !p.choiceRequired) {
      const stallMs = (p.adapter && p.adapter.stallTimeout) || PANEL_STALL_MS;
      if (Date.now() - p.lastActivityAt > stallMs) {
        p.state = 'error';
        p.genStart = null;
        resetChoiceState(p);
        setStatus(p.statusEl, '抓取超时（页面无进展）');
        setCardState(p, '抓取超时', 'err');
        p.rowBodyEl.className = 'row-body error';
        p.rowBodyEl.textContent = '长时间未取到回复进展。可点行尾 ↻ 仅重发该家，或点行首家名全屏手动查看。';
        updateProgress();
        return;
      }
    }
    let res;
    try {
      res = await execInPanel(p.webview, buildScrapeScript(p.adapter, currentQuestion));
    } catch {
      return; // 超时下轮再试（不计活动，累计无进展由看门狗兜底）
    }
    if (!res || !res.ok) return; // 抓空不计活动，同上
    p.lastActivityAt = Date.now(); // 有进展（pending 或抓到内容）：刷新看门狗
    p.replyTruncated = !!res.truncated; // 超安全上限被显式截断（界面完成态提示）
    // 站点风控/人机验证拦截：立即判错并提示人工处理，不再空等
    if (res.blocked) {
      p.state = 'error';
      p.genStart = null;
      resetChoiceState(p);
      setStatus(p.statusEl, res.blocked + '（需人工）');
      setCardState(p, res.blocked, 'err');
      p.rowBodyEl.className = 'row-body error';
      p.rowBodyEl.textContent = '该站点触发了人机验证，点行内「🛡 去验证」或行首家名全屏完成验证后，点行尾 ↻ 重发该家。';
      updateProgress();
      return;
    }
    // 页面还在「搜索中/思考中」等占位状态：保持生成中，不计稳定、不判完成
    if (res.pending) {
      p.stableCount = 0;
      p.staleCount = 0; // pending 说明页面有动静，陈旧计数清零，避免误杀慢思考/研究
      const pendingText = cleanReply(res.text, currentQuestion);
      const freshPendingText = pendingText && (!p.baselineText || pendingText !== p.baselineText);
      if (freshPendingText) p.hasFreshReply = true;
      if (p.hasFreshReply || p.choiceRequired) {
        updateChoiceWaiting(p, res.choices, { pending: true, text: pendingText });
      }
      if (p.state !== 'generating') {
        p.state = 'generating';
        p.genStart = Date.now();
        setStatus(p.statusEl, '生成中…');
        setCardState(p, '生成中…', 'warn');
      }
      // 首次发现选项可能发生在 sending → generating 的同一轮，不能让上面的
      // 默认“生成中”覆盖“待点选”状态和按钮。
      if (p.choiceRequired) {
        setStatus(p.statusEl, '等待手动点选选项');
        setCardState(p, `待点选 ${p.choiceOptions.length} 项`, 'warn');
      }
      updateProgress();
      return;
    }
    const text = cleanReply(res.text, currentQuestion);
    if (!text) {
      if (p.choiceRequired) {
        updateChoiceWaiting(p, res.choices, { text: '' });
        updateProgress();
      }
      return;
    }
    // 陈旧检测：抓到的仍是发送前的旧回复 → 本轮新回复还没到，绝不能判完成
    const isBaseline = !!(p.baselineText && text === p.baselineText);
    let choiceWaiting = false;
    // 旧轮次遗留的选项不能在新问题刚发送时误报。只有文本已区别于发送前基线，
    // 或该家此前已进入点选等待，才接受本轮选项状态。
    if (!isBaseline) p.hasFreshReply = true;
    if (p.hasFreshReply || p.choiceRequired) {
      choiceWaiting = updateChoiceWaiting(p, res.choices, { text });
    }
    if (isBaseline) {
      p.stableCount = 0;
      if (choiceWaiting || p.choiceRequired) {
        // 等待点选期间页面可能仍显示上一条回复；不能按“陈旧回复”误杀。
        p.staleCount = 0;
        updateProgress();
        return;
      }
      p.staleCount += 1;
      // 持续陈旧超过容忍轮数：判定本轮未取到新答案，标记失败，避免拿旧回复充数/一直空等。
      // 默认 8 轮（约 24s）；适配器可用 staleMax 放宽（如 Kimi 联网研究要几分钟）
      const staleMax = (p.adapter && p.adapter.staleMax) || 8;
      if (p.staleCount >= staleMax && p.state !== 'error') {
        p.state = 'error';
        resetChoiceState(p);
        // V5：抓取超时先探页面是否停在登录/验证（风控高发期的典型表现），
        // 是则归为「需人工验证」并给「去验证」入口（I3），否则按超时可重试
        const cat = await detectErrorCategory(p, '未取到本轮回复');
        setCardState(p, ERR_LABELS[cat], 'err', cat);
        setStatus(p.statusEl, cat === 'risk' ? '页面停在登录/验证（风控）' : '未取到本轮回复（超时）');
        p.rowStateEl.title = cat === 'risk'
          ? '页面停在登录/验证，点「🛡 去验证」全屏处理，回来后自动补发'
          : '未取到本轮回复，可点右侧「↻ 重发」';
      }
      updateProgress();
      return;
    }
    p.staleCount = 0;
    if (text === p.lastText) {
      p.stableCount += 1;
    } else {
      p.lastText = text;
      p.stableCount = 0;
      if (p.state !== 'generating') {
        p.state = 'generating';
        p.genStart = Date.now();
        setStatus(p.statusEl, '生成中…');
        setCardState(p, '生成中…', 'warn');
        diagEvent('first-content', p.adapter.id); // 首次抓到实质正文
      }
      // 已进入生成中后，状态文字交给 1s 计时器维护（生成中… Ns），这里不再覆盖
      p.rowBodyEl.className = 'row-body';
      p.rowBodyEl.textContent = text;
      if (!p.rowFullEl.hidden) renderRowFull(p); // I2：展开态下同步刷新全文
    }
    // 若刚从 sending 进入 generating，上面的“生成中”会覆盖待点选胶囊，重新应用。
    if (choiceWaiting && p.choiceRequired) {
      setStatus(p.statusEl, '等待手动点选选项');
      setCardState(p, `待点选 ${p.choiceOptions.length} 项`, 'warn');
    }
    // 选项尚在 / 刚消失的确认期：绝不完成，等用户点选后的新回答。
    if (choiceWaiting) {
      updateProgress();
      return;
    }
    // 连续多轮抓到相同文本才判完成：普通正文约 12s，超短噪声约 24s；
    // Kimi 计划式前奏（"我先……再……然后……"）延长到约 90s，给后文留出时间。
    // 前奏期间文本一旦变化，stableCount 清零，继续抓完整答案。
    const needStable = requiredStableRounds(text);
    if (p.stableCount >= needStable) {
      p.state = 'done';
      p.reply = text;
      p.genStart = null;
      setStatus(p.statusEl, p.replyTruncated ? '已完成（超长截断）' : '已完成');
      setCardState(p, '已完成 ✓', 'ok');
      // 完成态行上标注异常语义：附件半路被放弃 / 回复超长被截断，不再静默
      p.rowStateEl.title =
        (p.attachDropped ? '已完成（附件未就绪，已降级纯文本）· ' : '') +
        (p.replyTruncated ? '已完成（回复超长已截断）· ' : '') +
        '点击跳转总结原文';
      // 预览固定多行纯文本（超出裁剪）；全文点行就地展开（I2）
      p.rowBodyEl.className = 'row-body';
      p.rowBodyEl.textContent = text;
      if (!p.rowFullEl.hidden) renderRowFull(p);
      diagEvent('done', p.adapter.id);
    }
    updateProgress();
  });
  await Promise.allSettled(tasks);
}

// 生成等待计时（问题3）：让"慢"可见——生成中每秒刷新已等待秒数；
// 超过 90s 提示"仍在生成"（tooltip 给出全屏查看入口），避免用户误判卡死
setInterval(() => {
  for (const p of panels.values()) {
    if (p.state !== 'generating' || !p.genStart || p.choiceRequired) continue;
    const s = Math.floor((Date.now() - p.genStart) / 1000);
    if (s >= 90) {
      setCardState(p, `仍在生成 ${s}s`, 'warn');
      p.rowStateEl.title = '生成较慢，可单击行首家名全屏查看';
    } else {
      setCardState(p, `生成中… ${s}s`, 'warn');
      p.rowStateEl.title = '正在生成回复';
    }
  }
}, 1000);

// 系统通知：仅窗口不在焦点时发（盯著界面时不打扰）
function notify(title, body) {
  try {
    if (!document.hasFocus()) new Notification(title, { body });
  } catch {}
}

// 本轮全部到终态后的收尾（每轮只触发一次）：完成通知 + 可选自动总结。
// 服务轮次（HTTP/agent 触发）本身固定会总结，不在这里重复触发
function checkRoundSettled() {
  if (roundSettleHandled) return;
  const scope = roundScope();
  if (!scope.length) return;
  if (!scope.every((p) => p.state === 'done' || p.state === 'error')) return;
  const doneCount = scope.filter((p) => p.state === 'done').length;
  if (!doneCount) return;
  roundSettleHandled = true;
  diagEvent('round-settled', `${doneCount}/${scope.length}`);
  diagFinish(); // 本轮时间线落盘（经主进程留存，GET /diagnostics 读取）
  notify('AI 圆桌', `本轮 ${doneCount}/${scope.length} 家已交卷`);
  if (getAutoSummary() && !activeServiceRequestId) summarizeDesktop().catch(() => {});
}

function updateProgress() {
  const scope = roundScope();
  const counts = { idle: 0, sending: 0, generating: 0, done: 0, error: 0 };
  for (const p of scope) counts[p.state] += 1;
  const choices = scope
    .filter((p) => p.choiceRequired)
    .map((p) => ({ id: p.adapter.id, name: p.adapter.name, options: p.choiceOptions || [] }));
  counts.choiceRequired = choices.length;
  const total = scope.length;
  if (counts.idle === total) {
    progressText.textContent = '尚未开始';
  } else {
    progressText.textContent =
      `已完成 ${counts.done}/${total}` +
      (counts.generating ? ` · 生成中 ${counts.generating}` : '') +
      (counts.sending ? ` · 发送中 ${counts.sending}` : '') +
      (choices.length ? ` · 待点选 ${choices.length}` : '') +
      (counts.error ? ` · 失败 ${counts.error}（可跳过）` : '');
  }
  // >3 家交卷即可提前总结；整轮全部到终态后，有 1 家交卷也可总结（兼容只选少数几家）
  const roundSettled = counts.idle + counts.sending + counts.generating === 0;
  const canSummary = counts.done >= 4 || (roundSettled && counts.done >= 1);
  summarizeBtn.disabled = !canSummary;
  summarizeBtn.textContent = '总结';
  summarizeBtn.title = canSummary
    ? `生成总结（${counts.done} 家已完成${roundSettled ? '' : '，提前总结'}）`
    : '4 家交卷后可提前总结';

  // 优化3：进度条（done + error 视为已到终态）
  const settled = counts.done + counts.error;
  progressFill.style.width = total ? `${Math.round((settled / total) * 100)}%` : '0%';
  progressFill.className = counts.error ? 'err' : '';

  // 发送/停止一体按钮：有家在发送/生成中→红色「⏹ 停止」，全到终态→复原「发送」
  syncSendStopButton(counts.sending > 0 || counts.generating > 0);

  // 动态节流 + 关窗保护：按最新状态逐面板切换节流；有进行中轮次/总结时告知主进程
  for (const p of panels.values()) applyPanelThrottling(p);
  const active = counts.sending > 0 || counts.generating > 0 || summarizeBusy || serviceBusy;
  if (active !== roundActiveSynced) {
    roundActiveSynced = active;
    roundtable.setRoundActive(active);
  }

  // 服务编排：若正有 HTTP/agent 触发的轮次在跑，顺带上报进度
  if (activeServiceRequestId) {
    roundtable.reportServiceProgress({ requestId: activeServiceRequestId, total, ...counts, choices });
  }

  checkRoundSettled();
}

// 桌面端总结 + 落库（按钮与自动总结共用；同一轮防重复落库）
async function summarizeDesktop() {
  const summary = await doSummarize();
  if (!desktopRoundSaved && currentQuestion) {
    desktopRoundSaved = true;
    roundtable.saveHistory({
      id: 'desktop-' + Date.now(),
      ts: new Date().toISOString(),
      question: currentQuestion,
      source: 'desktop',
      summary: summary || '',
      summaryError: '',
      replies: collectReplies(),
    });
  }
  return summary;
}

// ================= 服务编排（本地 HTTP / agent 触发轮次） =================
// main 进程经 IPC 触发一轮圆桌：广播 → 等回复 → 总结 → 回报结果。
let activeServiceRequestId = null; // 正在跑的服务轮次 id（供 updateProgress 上报进度）
let serviceBusy = false;
// 服务轮次代号：看门狗超时复位时递增，旧流程醒来后凭代号不一致立即退出——
// 不再补总结、不再回报（回报也会被 main 丢弃），避免占着 busy 拒掉排队轮次
let serviceGen = 0;

// 本轮参与面板（改进2：子集；无则全部）
function roundScope() {
  return activeRoundIds
    ? [...panels.values()].filter((p) => activeRoundIds.has(p.adapter.id))
    : [...panels.values()];
}

// 等待本轮面板到达终态（done/error），或整体超时/被超时复位（gen 失配即提前返回）。
// 上限放宽到 15 分钟：深度研究/长思考类回答可跑到 10 分钟以上，420s 会在其
// 仍生成时截断丢答案（2026-09 按用户反馈"等单一模型完成太短"放宽）。
// 所有面板到终态会提前返回，简单轮次不受影响。
function waitForRoundComplete(timeoutMs = 900000, gen = serviceGen) {
  return new Promise((resolve) => {
    let activeWaitedMs = 0;
    let lastTick = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      const delta = now - lastTick;
      lastTick = now;
      if (gen !== serviceGen) return (clearInterval(timer), resolve()); // 已被超时复位
      // 多家任一仍在等点选时暂停整轮计时；点选后从剩余额度继续。
      const waitingChoice = roundScope().some((p) => p.choiceRequired);
      if (!waitingChoice) activeWaitedMs += delta;
      const terminal = roundScope().every((p) => p.state === 'done' || p.state === 'error');
      if (terminal || activeWaitedMs > timeoutMs) {
        clearInterval(timer);
        resolve();
      }
    }, 1000);
  });
}

// 汇总本轮各家回复（含状态），供回报 HTTP 调用方
function collectReplies() {
  return roundScope().map((p) => ({
    id: p.adapter.id,
    name: p.adapter.name,
    state: p.state,
    text: p.reply || '',
    attachDropped: !!p.attachDropped, // 该家附件半路被放弃（纯文本回答），调用方可标注
    actionRequired: !!p.choiceRequired,
    actionType: p.choiceRequired ? 'choice' : '',
    choiceOptions: p.choiceRequired ? [...(p.choiceOptions || [])] : [],
  }));
}

roundtable.onServiceAsk(async ({ requestId, question, sites }) => {
  if (serviceBusy) {
    roundtable.reportServiceResult({ requestId, error: 'busy', message: '正在处理上一条，请稍候' });
    return;
  }
  // 桌面端圆轮次或总结进行中：拒绝本轮，避免覆写 currentQuestion/roundScope
  // 造成服务轮拿到错题错答、桌面轮被中途重置（互斥锁，与 submit() 的守卫互补）
  if (
    summarizeBusy ||
    [...panels.values()].some((p) => p.state === 'sending' || p.state === 'generating')
  ) {
    roundtable.reportServiceResult({
      requestId,
      error: 'busy',
      message: '桌面端圆桌/总结进行中，请稍后再试',
    });
    return;
  }
  serviceBusy = true;
  activeServiceRequestId = requestId;
  attachThisRound = false; // HTTP/agent 轮次不携带桌面输入框附件
  const myGen = ++serviceGen;
  try {
    broadcast(question, sites); // 内部会设置 currentQuestion 并启动轮询（sites 为可选子集）
    await waitForRoundComplete(900000, myGen);
    if (myGen !== serviceGen) return; // 已被看门狗超时复位：不补总结、不回报（回报也会被丢弃）
    let summary = '';
    let summaryError = '';
    try {
      summary = await summarizeWhenIdle(); // 等可能正在进行的自动总结收尾，避免忙锁拒掉
    } catch (e) {
      summaryError = String(e.message || e);
    }
    roundtable.reportServiceResult({ requestId, summary, summaryError, replies: collectReplies() });
  } catch (e) {
    roundtable.reportServiceResult({ requestId, error: 'round-failed', message: String(e.message || e) });
  } finally {
    serviceBusy = false;
    activeServiceRequestId = null;
  }
});

// 看门狗超时复位（main 侧 25 分钟未回报时下发）：强制终止当前服务轮次的等待与
// 轮询，面板标「已超时」；serviceGen 递增让旧流程立即退出（不补总结、不回报），
// serviceBusy/activeServiceRequestId 提前让位——否则排队轮次下发后会被上面的
// busy 守卫拒掉，只能重启恢复（2026-11-26 审计）
roundtable.onServiceReset(() => {
  if (!activeServiceRequestId) return; // 轮次已自然结束：复位无从谈起
  serviceGen += 1;
  activeServiceRequestId = null;
  serviceBusy = false;
  roundAborted = true;
  stopPoller();
  for (const p of roundScope()) {
    if (p.state === 'sending' || p.state === 'generating') {
      p.state = 'error';
      p.genStart = null;
      setCardState(p, '已超时复位', 'warn');
      p.rowBodyEl.className = 'row-body placeholder';
      p.rowBodyEl.textContent = '服务等待超时，本轮已复位；可点 ↻ 重发';
      setStatus(p.statusEl, '已超时');
    }
  }
  updateProgress(); // 恢复发送/停止按钮形态
});
