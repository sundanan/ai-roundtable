/* global roundtable */
/**
 * 引擎核心（平台无关层）。
 *
 * 职责：与具体界面零耦合的圆桌自动化原语——
 *  - 注入脚本构建器（输入框准备/填值/发送点击/发送定位/填入校验/发送校验/回复抓取）
 *  - 回复清洗与判稳纯函数（cleanReply / normText / NOISE_LABELS）
 *  - 轻量 Markdown 渲染（renderMarkdown）
 *  - 错误分类（detectErrorCategory）
 *  - 执行通道与三段降级发送（execInPanel / sendToPanel / waitWebviewReady / sleep）
 *
 * 对宿主的全部依赖只有两个注入点：webview 句柄（参数传入）与 roundtable 桥
 * （Electron 下由 preload 提供；其他宿主提供同接口即可复用，如安卓端 CDP 桥）。
 * 本文件顶层不触碰 document/window，可在 Node 中直接 require（见文末导出），供单元测试。
 */

// V5：错误分类。风控关键词直判；再探一次页面是否停在登录/验证页（风控高发期
// 典型表现是被重定向/弹验证层，抓取端只看到"超时"）；最后才归超时/发送失败。
const RISK_KEYWORDS = ['登录', '登入', '验证', '风控', '扫码', '拦截', '封禁', '账号', '人机', '滑块'];
const TIMEOUT_KEYWORDS = ['未取到', '超时', 'timeout'];
// 页面级风控探测：URL 含登录/验证路径，或标题含登录/验证字样（正文关键词易误伤，不用）
const RISK_PROBE = `(function () {
  var u = location.href.toLowerCase();
  if (/login|passport|account|verify|captcha|sec\\./.test(u)) return true;
  return /登录|登入|验证|安全/.test(document.title || '');
})()`;
async function detectErrorCategory(p, hintText) {
  const t = String(hintText || '');
  if (RISK_KEYWORDS.some((k) => t.includes(k))) return 'risk';
  // 探测优先于超时归类：风控页常表现为"抓不到回复超时"，按关键词会漏判
  try {
    if (await execInPanel(p.webview, RISK_PROBE)) return 'risk';
  } catch {}
  if (TIMEOUT_KEYWORDS.some((k) => t.includes(k))) return 'timeout';
  return 'sendfail';
}

// ================= 注入脚本（在 webview 内执行） =================
// 第一步：找输入框并准备接收文本。
// textarea/input 默认 JS 填值；适配器标记 preferTrustedInput 或填值校验失败时，
// 选中文本并由主进程 insertText 可信注入；contenteditable 同样只聚焦后可信注入。
function buildPrepareScript(adapter, forceTrusted = false, forceValue = false) {
  const cfg = JSON.stringify({
    inputSelectors: adapter.inputSelectors,
    preferTrustedInput: !forceValue && (!!adapter.preferTrustedInput || !!forceTrusted),
  });
  return `(function () {
    var cfg = ${cfg};
    // 给当前文档打标。发送途中若页面被整页替换（站点登录跳转、自刷新），标记随旧文档
    // 一起消失，后续各步校验据此区分「输入框因换页而清空」与「已发送」。
    var docId = null;
    try {
      window.__rtDocId = window.__rtDocId || (Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
      docId = window.__rtDocId;
    } catch (e) {}
    function visible(el) {
      if (!el) return false;
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }
    function find(list) {
      for (var i = 0; i < list.length; i++) {
        try {
          var els = Array.prototype.slice.call(document.querySelectorAll(list[i]));
          for (var j = 0; j < els.length; j++) if (visible(els[j])) return els[j];
        } catch (e) {}
      }
      return null;
    }
    var input = find(cfg.inputSelectors) || find(['textarea', '[contenteditable="true"]']);
    if (!input) return { ok: false, error: '找不到输入框（可能未登录或选择器失效）' };
    var tag = input.tagName;
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      input.focus();
      if (cfg.preferTrustedInput) {
        // 选中旧内容：后续可信 insertText 会替换选区，失败重试不会重复追加。
        try { input.select(); } catch (e) {}
        return { ok: true, mode: 'trusted-value', docId: docId };
      }
      return { ok: true, mode: 'value', docId: docId };
    }
    input.click();
    input.focus();
    var sel = window.getSelection();
    var range = document.createRange();
    range.selectNodeContents(input);
    sel.removeAllRanges();
    sel.addRange(range);
    // 先清空编辑器：自动化发送的是完整问题文本，insertText 是追加语义，
    // 发送失败重试时会再插一遍导致"重复录入"（2026-09-22 千问实测）
    try { document.execCommand('delete'); } catch (e) {}
    range = document.createRange();
    range.selectNodeContents(input);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    return { ok: true, mode: 'trusted', docId: docId };
  })()`;
}

// 发送各步共用的两道闸门（注入到点击/定位脚本里）：
//  - docId：与准备输入框时打的文档标记不一致＝页面已被整页替换，停止后续点击；
//  - requireInput：输入框为空时不点发送。按结构定位发送键的站点（MiMo）在输入为空时
//    发送键禁用，「取最后一个可用按钮」会落到上传/工具键上（2026-12-24 实测点到上传键）。
const SEND_GUARD_HELPERS = `function replacedDoc() {
    return !!(cfg.docId && (!window.__rtDocId || window.__rtDocId !== cfg.docId));
  }
  function emptyInput() {
    var list = cfg.inputSelectors || [];
    var input = null;
    for (var i = 0; i < list.length && !input; i++) {
      try { input = document.querySelector(list[i]); } catch (e) {}
    }
    if (!input) return false; // 未定位到输入框时不拦截，沿用原流程
    var tag = input.tagName;
    var text = (tag === 'TEXTAREA' || tag === 'INPUT') ? input.value : input.innerText;
    return !String(text || '').trim();
  }`;

// 第二步（textarea/input 模式）：JS 填值
function buildFillScript(text, docId) {
  const cfg = JSON.stringify({ text, docId: docId || '' });
  return `(function () {
    var cfg = ${cfg};
    ${SEND_GUARD_HELPERS}
    if (replacedDoc()) return { ok: false, docReplaced: true, error: 'doc-replaced' };
    var input = document.activeElement;
    if (!input || (input.tagName !== 'TEXTAREA' && input.tagName !== 'INPUT')) {
      input = document.querySelector('textarea') || document.querySelector('input[type="text"]');
    }
    if (!input) return { ok: false, error: '填值时找不到输入框' };
    var tag = input.tagName;
    var proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, cfg.text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true };
  })()`;
}

// 第三步：轮询等待发送按钮激活并点击（输入后按钮常是异步激活）
function buildClickSendScript(adapter, docId) {
  const cfg = JSON.stringify({
    sendSelectors: adapter.sendSelectors,
    sendPrioritySelectors: adapter.sendPrioritySelectors || [],
    sendPickLast: !!adapter.sendPickLast,
    inputSelectors: adapter.inputSelectors || [],
    requireInput: !!adapter.sendRequireInput,
    docId: docId || '',
  });
  return `(async function () {
    var cfg = ${cfg};
    ${SEND_GUARD_HELPERS}
    if (replacedDoc()) return { ok: false, docReplaced: true, error: 'doc-replaced' };
    if (cfg.requireInput && emptyInput()) return { ok: false, error: 'input-empty' };
    function visible(el) {
      if (!el) return false;
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }
    function enabled(btn) {
      return btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true';
    }
    var sendList = cfg.sendSelectors.concat([
      'button[aria-label*="发送"]', 'button[aria-label*="Send"]',
      'button[data-testid*="send"]',
      'button[class*="send" i]:not([disabled])',
      '[role="button"][class*="send" i]',
      // MiniMax 2026-08-27 实测：发送键可为 div 等非 button 元素，仅有 testid/aria 标识
      '[data-testid*="send" i]', '[aria-label*="发送" i]', '[aria-label*="Send" i]',
      'a[class*="send" i]', '[class*="send-btn" i]', '[class*="sendBtn" i]'
    ]);
    function findAll(list) {
      var out = [];
      for (var i = 0; i < list.length; i++) {
        try {
          var els = Array.prototype.slice.call(document.querySelectorAll(list[i]));
          for (var j = 0; j < els.length; j++) if (visible(els[j])) out.push(els[j]);
        } catch (e) {}
      }
      return out;
    }
    var btn = null;
    for (var t = 0; t < 12; t++) {
      // 明确的高置信度发送键优先，避免旧结构选择器把翻译/上传等工具键混入。
      var priority = findAll(cfg.sendPrioritySelectors).filter(function (b) { return enabled(b); });
      // 无高置信度命中时保留原有选择器顺序：sendPickLast 依赖这一顺序，
      // 不要按元素去重后把首次出现位置保留下来，否则末尾可能让给工具键。
      var cands = priority.length
        ? priority
        : findAll(sendList).filter(function (b) { return enabled(b); });
      if (cands.length) {
        btn = cfg.sendPickLast ? cands[cands.length - 1] : cands[0];
        btn.click();
        return { ok: true, via: 'button', aria: btn.getAttribute('aria-label') || '' };
      }
      await new Promise(function (r) { setTimeout(r, 200); });
    }
    return { ok: false, error: 'no-button' };
  })()`;
}

// 发送按钮定位（供可信鼠标点击）：返回按钮中心坐标
function buildSendRectScript(adapter, docId) {
  const cfg = JSON.stringify({
    sendSelectors: adapter.sendSelectors,
    sendPrioritySelectors: adapter.sendPrioritySelectors || [],
    sendPickLast: !!adapter.sendPickLast,
    inputSelectors: adapter.inputSelectors || [],
    requireInput: !!adapter.sendRequireInput,
    docId: docId || '',
  });
  return `(function () {
    var cfg = ${cfg};
    ${SEND_GUARD_HELPERS}
    if (replacedDoc()) return { ok: false, docReplaced: true, error: 'doc-replaced' };
    if (cfg.requireInput && emptyInput()) return { ok: false, error: 'input-empty' };
    function visible(el) {
      if (!el) return false;
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }
    function enabled(btn) {
      return btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true';
    }
    var sendList = cfg.sendSelectors.concat([
      'button[aria-label*="发送"]', 'button[aria-label*="Send"]',
      'button[data-testid*="send"]',
      'button[class*="send" i]:not([disabled])',
      '[role="button"][class*="send" i]',
      // MiniMax 2026-08-27 实测：发送键可为 div 等非 button 元素，仅有 testid/aria 标识
      '[data-testid*="send" i]', '[aria-label*="发送" i]', '[aria-label*="Send" i]',
      'a[class*="send" i]', '[class*="send-btn" i]', '[class*="sendBtn" i]'
    ]);
    function findAll(list) {
      var out = [];
      for (var i = 0; i < list.length; i++) {
        try {
          var els = Array.prototype.slice.call(document.querySelectorAll(list[i]));
          for (var j = 0; j < els.length; j++) if (visible(els[j])) out.push(els[j]);
        } catch (e) {}
      }
      return out;
    }
    // 与 buildClickSendScript 使用同一优先级和候选顺序。
    var priority = findAll(cfg.sendPrioritySelectors).filter(function (b) { return enabled(b); });
    var cands = priority.length
      ? priority
      : findAll(sendList).filter(function (b) { return enabled(b); });
    if (!cands.length) return { ok: false, error: 'no-enabled-send-button' };
    var btn = cfg.sendPickLast ? cands[cands.length - 1] : cands[0];
    var r = btn.getBoundingClientRect();
    return {
      ok: true,
      x: r.x + r.width / 2,
      y: r.y + r.height / 2,
      aria: btn.getAttribute('aria-label') || '',
      track: btn.getAttribute('data-track-id') || ''
    };
  })()`;
}

// 注入后确认内容确实进了输入框：Kimi(Lexical) 偶发"看似填了实则没进编辑器状态"，
// 此时点发送会报错、只能刷新重发（2026-08 超时根因之一），靠这个校验尽早发现
function buildVerifyFilledScript(adapter, text) {
  const cfg = JSON.stringify({ inputSelectors: adapter.inputSelectors, text });
  return `(function () {
    var cfg = ${cfg};
    var docId = (typeof window !== 'undefined' && window.__rtDocId) || null;
    function find(list) {
      for (var i = 0; i < list.length; i++) {
        try {
          var els = Array.prototype.slice.call(document.querySelectorAll(list[i]));
          if (els.length) return els[0];
        } catch (e) {}
      }
      return null;
    }
    var input = find(cfg.inputSelectors) || find(['textarea', '[contenteditable="true"]']);
    if (!input) return { filled: false, docId: docId };
    var tag = input.tagName;
    var rawContent = ((tag === 'TEXTAREA' || tag === 'INPUT') ? input.value : input.innerText) || '';
    var content = rawContent.trim();
    // 长度阈值放宽到一半：contenteditable 的 innerText 与原文存在换行/空白差异
    return {
      filled: content.length > 0 && content.length >= Math.min(cfg.text.trim().length, 100) * 0.5,
      length: content.length,
      docId: docId
    };
  })()`;
}

// 发送是否生效的判据：输入框被清空（各站发送后都会清空输入框）。
// 适配器可用 sentUrlPattern 追加条件（如 MiMo 要求发送后进入 #/chat/ 会话路由）：
// 输入框空了但页面仍停在首页，说明问题被站点丢弃，不能当成功。
// docId 回传当前文档标记，供调用方识别「发送途中页面被整页替换」。
function buildVerifySentScript(adapter) {
  const cfg = JSON.stringify({
    inputSelectors: adapter.inputSelectors,
    sentUrlPattern: adapter.sentUrlPattern || '',
  });
  return `(function () {
    var cfg = ${cfg};
    var docId = (typeof window !== 'undefined' && window.__rtDocId) || null;
    function find(list) {
      for (var i = 0; i < list.length; i++) {
        try {
          var els = Array.prototype.slice.call(document.querySelectorAll(list[i]));
          if (els.length) return els[0];
        } catch (e) {}
      }
      return null;
    }
    var input = find(cfg.inputSelectors) || find(['textarea', '[contenteditable="true"]']);
    if (!input) return { sent: false, docId: docId };
    var tag = input.tagName;
    var text = (tag === 'TEXTAREA' || tag === 'INPUT') ? input.value : input.innerText;
    text = text || '';
    var urlOk = !cfg.sentUrlPattern || String(location.href).indexOf(cfg.sentUrlPattern) !== -1;
    return { sent: !text.trim() && urlOk, valueLength: text.trim().length, docId: docId, urlOk: urlOk };
  })()`;
}

// 抓取最后一条回复。防误判：
//  - 排除用户气泡（class/testid 含 user/human/question/request 的容器内节点）
//  - 排除与问题原文相同、或主要内容就是问题原文的节点（任务卡片/回音）
//  - 命中「正在搜索/思考中」等占位文本时返回 pending，由轮询继续等待
function buildScrapeScript(adapter, question) {
  const cfg = JSON.stringify({
    responseSelectors: adapter.responseSelectors,
    question: (question || '').trim(),
    watchStop: !!adapter.watchStop,
    stopSelectors: adapter.stopSelectors || [],
    // 选项交互可能出现在多家：默认启用通用识别；站点误报时可显式 detectChoices:false。
    detectChoices: adapter.detectChoices !== false,
    choiceContainerSelectors: adapter.choiceContainerSelectors || [],
    choiceContextPattern: CHOICE_CONTEXT_SOURCE,
    choiceExcludeLabels: CHOICE_EXCLUDE_LABELS,
    pruneSelectors: adapter.pruneSelectors || [],
    // strictResponse：只用适配器专属选择器，跳过通用兜底。
    // 适用于「兜底选择器会误中首页元素」的站点：MiMo 首页示例问题按钮类名含 message，
    // 发送阶段（页面重载回首页时轮询已在跑）兜底 [class*="message"] 误抓示例文本并
    // 稳定 3 轮误判完成，真正回复被忽略（2026-08-23 实测三轮均如此）
    strict: !!adapter.strictResponse,
  });
  return `(function () {
    var cfg = ${cfg};
    // 风控/人机验证拦截：阿里系（_____tmd_____/punish）等站点检测到自动化后
    // 弹出验证 iframe，回答被卡在 loading——立即上报，由轮询判错提示人工处理
    // （2026-08-24 实测千问：会话已建、答案卡验证，旧逻辑空等 180s 才判超时）
    var punishIframe = document.querySelector(
      'iframe[src*="punish"], iframe[src*="_____tmd_____"], iframe[src*="captcha"], iframe[src*="verify"]');
    if (punishIframe) return { ok: true, blocked: '站点风控验证' };
    var USER_BOX = '[class*="user" i], [class*="human" i], [class*="question" i], ' +
      '[class*="request" i], [data-testid*="user" i]';
    var PENDING = /^(正在|搜索中|思考中|生成中|加载中)|正在(搜索|思考|生成|联网|整理|执行)|请稍候|searching|thinking|需要补充|^用户(想|问|需要)/i;
    // 归一化：去空白与标点，用于"问题回音"的模糊排除
    // （豆包会把问题重新排版渲染，逐字比较会漏判，2026-08 曾把回音当答案）
    function norm(s) {
      return String(s).replace(/[\\s\\u00a0\\u200b]+/g, '').replace(/[\\p{P}\\p{S}]/gu, '');
    }
    var nq = cfg.question ? norm(cfg.question) : '';
    // watchStop 家专用：短文本且"停止生成"按钮仍可见 → 还在思考/搜索，继续等待
    function stopVisible() {
      if (!cfg.watchStop) return false;
      // 适配器专属停止态优先：Kimi 2026-12 的停止键是无 aria-label/testid 的
      // div.send-button-container.stop，通用选择器识别不到。
      var stopSels = cfg.stopSelectors.concat([
        'button[aria-label*="停止"], button[aria-label*="stop" i], [data-testid*="stop" i], ' +
        '[class*="stop-btn" i], [class*="stop_btn" i], [class*="stopBtn" i], ' +
        '[class*="stop-generat" i], [class*="stopGenerat" i]'
      ]);
      var els = document.querySelectorAll(stopSels.join(','));
      for (var k = 0; k < els.length; k++) {
        var r = els[k].getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return true;
      }
      return false;
    }
    // MiniMax 等 Agent 会在回复末尾给可点击的方案/澄清卡片。只收集最新回复容器内
    // 的按钮/卡片，且必须同时出现明确选择语境；不自动点击、不替用户决定。
    // 普通正文里的 A/B/C 或“技术选型应选择……”不会仅因出现 button 就触发。
    function detectChoices(root) {
      if (!cfg.detectChoices || !root) return [];
      var contextText = String(root.innerText || root.textContent || '').slice(-1200);
      var contextRe = new RegExp(cfg.choiceContextPattern, 'i');
      var hasChoiceContext = contextRe.test(contextText);
      var choiceSels = [
        'button', '[role="button"]',
        '[data-testid*="option" i]', '[data-testid*="choice" i]',
        '[class*="option-card" i]', '[class*="choice-card" i]',
        '[class*="quick-reply" i]', '[class*="interactive-option" i]'
      ].join(',');
      var candidates = root.querySelectorAll(choiceSels);
      var out = [];
      var seen = Object.create(null);
      var excludeRe = new RegExp('^(?:' + cfg.choiceExcludeLabels.join('|') + ')$', 'i');
      for (var ci = 0; ci < candidates.length; ci++) {
        var el = candidates[ci];
        try {
          if (el.closest('[data-testid="message-actions"], [data-testid="message-feedback-actions"], ' +
              '[data-testid*="message-actions" i], [data-testid*="feedback" i], ' +
              '[data-testid*="suggest" i], [data-testid*="recommend" i], ' +
              '[class*="suggest" i], [class*="recommend" i], ' +
              '[data-testid="deliver-assets-card"], [data-testid="file-display"], ' +
              '[data-testid*="asset" i], [class*="file-card" i], ' +
              'textarea, input, [contenteditable="true"]')) continue;
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
          var label = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '')
            .replace(/\\s+/g, ' ').trim();
          if (!label || label.length > 200) continue;
          var compact = label.replace(/[\\s\\p{P}\\p{S}]/gu, '');
          if (!compact || excludeRe.test(compact)) continue;
          var rect = el.getBoundingClientRect();
          if (rect.width < 24 || rect.height < 16 || rect.width > 640 || rect.height > 180) continue;
          if (seen[compact]) continue;
          seen[compact] = true;
          var strong = !!el.closest('[data-testid*="option" i], [data-testid*="choice" i], ' +
            '[class*="option-card" i], [class*="choice-card" i], ' +
            '[class*="quick-reply" i], [class*="interactive-option" i]');
          out.push({ label: label.slice(0, 200), strong: strong });
          if (out.length >= 8) break;
        } catch (e) {}
      }
      // 明确的 option/choice 组件可直接认定为选项；普通按钮则必须同时满足
      // “请选择/你想哪个”等语境且至少两个候选，避免把文件/详情/操作键当选项。
      var hasStrong = out.some(function (x) { return x.strong; });
      if (!hasStrong && (!hasChoiceContext || out.length < 2)) return [];
      return out.map(function (x) { return x.label; });
    }
    var sels = cfg.strict
      ? cfg.responseSelectors
      : cfg.responseSelectors.concat(['[class*="markdown"]', '[class*="message"]']);
    function collect(sel, skipUserBox) {
      var out = [];
      try {
        var nodes = document.querySelectorAll(sel);
        for (var j = 0; j < nodes.length; j++) {
          var el = nodes[j];
          if (!el.innerText) continue;
          var t = el.innerText.trim();
          // 阈值放宽到 2：精准选择器命中的短回复（如"2 啊 😄"）也是有效答案；
          // 噪音由 用户气泡排除/问题排除/最外层节点/取最后一条 等逻辑兜底
          if (t.length < 2) continue;
          if (skipUserBox && el.closest(USER_BOX)) continue;
          // 适配器级排除：思考块/工具调用块等不算答案（如 Kimi thinking-container）
          if (cfg.pruneSelectors.length) {
            var excluded = false;
            for (var ps = 0; ps < cfg.pruneSelectors.length; ps++) {
              try { if (el.closest(cfg.pruneSelectors[ps])) { excluded = true; break; } } catch (e) {}
            }
            if (excluded) continue;
          }
          if (nq) {
            var nt = norm(t);
            if (nt === nq) continue;
            if (nt.indexOf(nq) !== -1 && nt.length < nq.length + 100) continue;
          }
          out.push(el);
        }
      } catch (e) {}
      // 只保留最外层节点：嵌套命中（如 ds-markdown 与 ds-markdown-paragraph）时，
      // 取最后一个才不会只抓到末段一小节
      return out.filter(function (el) {
        return !out.some(function (other) { return other !== el && other.contains(el); });
      });
    }
    for (var i = 0; i < sels.length; i++) {
      var nodes = collect(sels[i], true);
      if (!nodes.length) nodes = collect(sels[i], false); // 用户气泡启发式误伤时回退
      if (nodes.length) {
        var liveReplyNode = nodes[nodes.length - 1];
        var choiceRoot = liveReplyNode;
        // 未配置专属容器时，优先限定在“该条助手消息”内；找不到则只检查回复节点
        // 的直接父层。不能扫整个会话，否则历史选项/侧栏按钮会误报为当前待操作。
        var messageContainer = liveReplyNode.closest(
          '[data-testid*="message-item" i], [data-testid*="assistant-message" i], ' +
          '[data-testid*="answer-message" i], [class*="message-item" i], ' +
          '[class*="assistant-message" i], [class*="answer-item" i], [class*="reply-item" i]'
        );
        if (messageContainer) choiceRoot = messageContainer;
        else if (liveReplyNode.parentElement) choiceRoot = liveReplyNode.parentElement;
        if (cfg.choiceContainerSelectors.length) {
          for (var cc = 0; cc < cfg.choiceContainerSelectors.length; cc++) {
            try {
              var matchedChoiceContainer = false;
              var containers = document.querySelectorAll(cfg.choiceContainerSelectors[cc]);
              for (var cj = containers.length - 1; cj >= 0; cj--) {
                if (containers[cj] === liveReplyNode || containers[cj].contains(liveReplyNode)) {
                  choiceRoot = containers[cj];
                  matchedChoiceContainer = true;
                  break;
                }
              }
              // 只有当前选择器已命中包含回复的容器时才停止；否则继续尝试后续选择器。
              if (matchedChoiceContainer) break;
            } catch (e) {}
          }
        }
        var choices = detectChoices(choiceRoot);
        // 克隆后剔除推荐追问/建议等子树再取文本（如豆包的 suggest-message 列表）
        var clone = liveReplyNode.cloneNode(true);
        try {
          var junk = clone.querySelectorAll(
            '[class*="suggest" i], [class*="recommend" i], [data-testid*="suggest" i], ' +
            '[class*="video-card" i], [class*="carousel" i]');
          for (var k = 0; k < junk.length; k++) junk[k].remove();
          // 适配器级剪枝：兜住外层容器命中但内容全是思考/工具块的情况
          for (var pp = 0; pp < cfg.pruneSelectors.length; pp++) {
            var pe = clone.querySelectorAll(cfg.pruneSelectors[pp]);
            for (var qq = 0; qq < pe.length; qq++) pe[qq].remove();
          }
        } catch (e) {}
        // 表格转 Markdown 管道语法：innerText 会把表格单元格直接拍平丢失行列结构，
        // 先换成 <pre> 文本（pre 的换行能被 innerText 保留），完成态渲染时还原成表格
        try {
          var tbls = clone.querySelectorAll('table');
          for (var tb = 0; tb < tbls.length; tb++) {
            var mdRows = [];
            var trs = tbls[tb].querySelectorAll('tr');
            for (var ri = 0; ri < trs.length; ri++) {
              var cells = trs[ri].querySelectorAll('th,td');
              var vals = [];
              for (var ci = 0; ci < cells.length; ci++) {
                vals.push(cells[ci].innerText.trim().replace(/\\|/g, '/').replace(/\\s+/g, ' '));
              }
              if (vals.length) mdRows.push('| ' + vals.join(' | ') + ' |');
            }
            if (mdRows.length >= 2) {
              var sep = '|' + ' --- |'.repeat(mdRows[0].split('|').length - 2);
              mdRows.splice(1, 0, sep);
            }
            var pre = document.createElement('pre');
            // 首尾换行包进 pre 文本内部：innerText 不会在 pre 边界自动补换行，
            // 不包的话表头会粘在前文句尾、末行会粘住后文
            pre.textContent = '\\n' + mdRows.join('\\n') + '\\n';
            tbls[tb].replaceWith(pre);
          }
        } catch (e) {}
        // innerText 依赖渲染布局：DeepSeek 等用块级 div/p 排版（无 <br>），换行完全来自布局；
        // 克隆节点脱离 DOM 后无布局，innerText 会丢失全部块级换行（2026-08-18 实测：
        // 活节点 27 换行 / 脱离克隆 0 换行 / 重新挂回 27 换行）。故把修剪好的克隆临时挂到
        // 屏外（保留布局但不可见）再取 innerText，取完立即移除，不改动真实页面。
        // 隐藏方式必须用 opacity:0 而非 visibility:hidden：Chromium 150（Electron 43）起
        // visibility:hidden 子树按"未渲染"处理，innerText 直接返回空串（2026-08-18 实测：
        // 活节点 602 字/34 行，visibility:hidden 克隆 0 字，opacity:0 克隆 602 字/34 行，
        // 曾致所有站点抓取 ok:false、轮次全部 420s 超时）。
        var text = '';
        var holder = document.createElement('div');
        holder.style.cssText = 'position:absolute;left:-99999px;top:0;opacity:0;';
        holder.appendChild(clone);
        document.body.appendChild(holder);
        try {
          text = clone.innerText.trim();
          // 兜底：个别站点（2026-08-24 千问 qk-markdown 实测）克隆脱离原布局上下文后
          // innerText 返回空串，而 textContent 正常——此时退回 textContent，
          // 并给块级标签补换行，尽量保留段落结构（innerText 正常时此分支不触发）。
          if (text.length < 2 && (clone.textContent || '').trim().length >= 2) {
            try {
              var blocks = clone.querySelectorAll('p,div,li,tr,br,h1,h2,h3,h4,h5,h6,pre,section,article');
              for (var bb = 0; bb < blocks.length; bb++) blocks[bb].insertAdjacentText('afterend', '\\n');
            } catch (e2) {}
            text = clone.textContent.replace(/[ \\t]+/g, ' ').trim();
          }
        } finally {
          holder.remove();
        }
        if (text.length < 2) continue; // 剪完没有答案内容 → 换下一个选择器/继续等待
        if (text.length < 300 && PENDING.test(text)) {
          return { ok: true, pending: true, text: '', choices: choices };
        }
        // watchStop 家（智谱/Kimi/MiniMax/总结者）："停止生成"按钮仍可见 = 站点仍在生成，
        // 一律 pending。旧判据只保护 <200 字短文本——智谱深度思考的长推理流（>300 字）
        // 在流内停顿 ≥3 个轮询周期就被当成完整答案交卷（2026-08-27 实测 24 点题：
        // 626 字推理被当回复）。生成中不管文本多长都不能判完成；按钮消失后自然走稳定判卷。
        if (stopVisible()) return { ok: true, pending: true, text: '', choices: choices };
        // 长回复不静默截断：此前 8000 字硬截断会丢长答案尾部，展开全文/历史/导出/
        // 总结附录拿到的都是截断版；且截断后文本不再变化，可能被稳定判据提前交卷。
        // 仅留超高分母防异常页面 innerText 爆炸，超限显式带 truncated 标记由界面提示
        var MAX_REPLY_CHARS = 200000;
        return {
          ok: true,
          text: text.slice(0, MAX_REPLY_CHARS),
          truncated: text.length > MAX_REPLY_CHARS,
          choices: choices,
        };
      }
    }
    return { ok: false, error: '未抓取到回复内容' };
  })()`;
}

// 整条"回复"恰为界面标签/按钮文字的噪声：不是答案，返回空让轮询继续等待、
// 最终按未取到处理（2026-08-18 实测：文心把「深度思考」模式切换按钮的 4 字标签当交卷答案）
// 明确要求用户选择的语境。只看回复末尾 1200 字，避免长答案前半段讨论“选型”
// 或用户原始问题中的“请选择”触发误报。
const CHOICE_CONTEXT_SOURCE =
  '(?:请|请你|请您|需要你|需要您|麻烦你|麻烦您|你可以|您可以|你想|您想|你希望|您希望|你要|您要)' +
  '[^\\n]{0,30}?(?:选择|选一下|点选|挑选|确认|选一个|选哪|走哪|要哪)|' +
  '(?:选择|点选|挑选)(?:以下|下列|一个|其中|合适的)|' +
  '以下(?:选项|方案|方向)[^\\n]{0,20}(?:选择|点选|确认)|' +
  '(?:点击|点按)(?:下方|下面|上述|回复下方)[^\\n]{0,30}(?:选项|方案|卡片)|' +
  '回复(?:序号|数字|字母)[^\\n]{0,20}(?:选择|确认)';
const CHOICE_CONTEXT_RE = new RegExp(CHOICE_CONTEXT_SOURCE, 'i');
// 回复区常见操作键不是“选项”。匹配前会去空白和标点。
const CHOICE_EXCLUDE_LABELS = [
  '复制', '复制代码', '分享', '重新生成', '重试', '编辑', '删除', '收藏', '举报', '反馈',
  '赞', '点赞', '点踩', '取消点赞', '取消点踩', '朗读', '听全文', '引用', '追问', '保存',
  '导出', '下载', '打开', '打开文件', '查看详情', '更多', '全部已读', '关闭', '取消',
  '确认', '发送', '上传', '附件', '运行', '停止', '深度研究', '文档', '构建应用', '表格',
  '设计', '幻灯片', '思维导图', 'PPT', '3DMake',
];

function isChoiceContext(text) {
  const tail = String(text || '').slice(-1200);
  return CHOICE_CONTEXT_RE.test(tail);
}

const NOISE_LABELS = new Set([
  '深度思考', '深度思考中', '联网搜索', '全网搜索', '通知', '思考中', '生成中',
  '复制', '重新生成', '展开', '收起', '查看更多', '加载更多',
]);

// 归一化（与抓取脚本同规则）：去空白与标点，用于比对"问题回音"
const normText = (s) =>
  String(s).replace(/[\s\u00a0\u200b]+/g, '').replace(/[\p{P}\p{S}]/gu, '');

// 多句行动计划前奏：如「我先检索资料，再核对数据，然后给出建议。」
// 2026-12-07 孙处反馈 Kimi 复杂问题会先报计划，旧过滤只覆盖单句过渡话，这类
// "先……再……然后……"会漏过并在文本短暂稳定后被判完成。不能直接删除：用户问
// "你会怎么做/分几步"时，同样的话可能就是最终答案。因此只用于延长观察期，
// 给后文留出到达时间；含换行、数字、冒号或已经展开的内容不视为纯计划前奏。
const PLAN_START = /^(好的?[，,。!！]?)?(我会|我|让我|接下来我|下面我)/;
const PLAN_SEQUENCE =
  /先.{0,80}?(再|然后|接着|随后).{0,80}?(给出|提出|形成|提供|归纳|总结|说明|回答|分析|整理|梳理|核对|查询|查找|搜索|检索|研究|看看)/;

function isPlanPrelude(text) {
  const out = String(text || '').trim();
  if (!out || out.length > 120 || out.includes('\n') || /[0-9：:]/.test(out)) return false;
  const normOut = out.replace(/\s+/g, '');
  const sentences = normOut.split(/[。！？；]/).filter(Boolean);
  return sentences.length <= 2 && PLAN_START.test(normOut) && PLAN_SEQUENCE.test(normOut);
}

// 判完成所需的稳定轮数（每轮约 3s）：普通正文 3 轮（约 12s，含变化首轮），
// 超短噪声 8 轮，计划前奏 30 轮（约 90s）。计划前奏只延长等待、不丢弃文本。
function requiredStableRounds(text) {
  if (String(text || '').length < 10) return 8;
  if (isPlanPrelude(text)) return 30;
  return 3;
}

// 清洗抓到的回复：截断「猜你想问」类推荐区块，去掉尾部按钮文字（编辑/复制/分享…）；
// 传入 question 时额外剔除首行的"问题回音"（千问等会把问题复述成第一行再接正文，
// 节点级排除兜不住这种"回音独立成行"的情况，曾混进总结附录）
function cleanReply(text, question) {
  const CUT_MARKERS = /^(你可能想问|猜你想问|相关问题|相关视频|为你推荐|推荐问题|推荐追问|继续提问|继续追问)/;
  const TRAIL = /^(编辑|复制|分享|重新生成|收藏|朗读|听全文|点赞|点踩|举报|转发|反馈|引用|追问|换个话题)$/;
  const lines = String(text || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (CUT_MARKERS.test(lines[i].trim())) { lines.length = i; break; }
  }
  while (lines.length && (lines[lines.length - 1].trim() === '' || TRAIL.test(lines[lines.length - 1].trim()))) {
    lines.pop();
  }
  let out = lines.join('\n').trim();
  if (NOISE_LABELS.has(out)) return '';
  if (question) {
    const nq = normText(question);
    if (nq) {
      const ls = out.split('\n');
      while (ls.length) {
        const nl = normText(ls[0]);
        // 首行与问题相同、或为问题的开头一段（回音可能被换行截断），剔除
        if (nl && nl.length >= 4 && (nl === nq || nq.startsWith(nl))) ls.shift();
        else break;
      }
      out = ls.join('\n').trim();
      // 不在此提前 return：回音剔除后仍须过下方过渡句过滤——此前该路径直接返回，
      // 而真实圆桌调用总带 question，导致 Kimi"我先帮你查一下"等过渡句漏过过滤
      // 被判交卷（2026-11-26 审计确认的绕过路径）
    }
  }
  // 整条回复只是"过渡句/状态行"：返回空让轮询继续等真答案。均为实测踩坑——
  // Kimi 搜索前先报"使用 0 个工具"（曾被判交卷）；附件 圆桌总结任务.docx 收到后
  // 先回"理解1个DOCX文件"（千问）；开搜前先应一句"我来帮你查一下……"（Kimi，
  // 2026-09-07 实测 12s 稳定即交卷，真答案随后生成却无人抓取）。
  // 判定收紧：仅当"整条回复就是一句过渡话"（单句、不含数字/冒号等实质标记、≤60 字）
  // 才过滤——真答案即使以过渡句开头，后面跟实质内容的仍会保留。
  const normOut = out.replace(/\s+/g, '');
  const TRANS_START = /^(好的?[，,。!！]?)?(我|让我|为您|给你)?(现在|先|马上)?(来)?(帮你|为您)?(查一下|搜索一下|查询|查找|看看|想一想|思考一下|分析一下|梳理一下|整理一下|总结一下|浏览一下|了解一下)/;
  const normSentences = normOut.split(/[。！？；]/).filter(Boolean);
  if (
    /^使用\d+个工具$/.test(normOut) ||
    /^理解\d+个\S{0,8}文件$/.test(normOut) ||
    (!isPlanPrelude(out) &&
      normSentences.length === 1 &&
      normOut.length <= 60 &&
      !/[0-9：:]/.test(normOut) &&
      TRANS_START.test(normOut))
  ) {
    return '';
  }
  return out;
}

// 登录态只读探测（与 scripts/selector-check.js 同口径）：输入框可见 = 已登录；
// URL/标题命中登录/验证特征 = 未登录。webview 尚未加载完时 input=false 且 href
// 仍指向 about:blank 等入口——调用方须把「未加载」与「未登录」区分开（首启向导
// 用 dot 未 ready 判未加载），避免冷启动把加载中的家误报成未登录。
function buildLoginProbeScript(adapter) {
  const cfg = JSON.stringify({ inputSelectors: adapter.inputSelectors });
  return `(function () {
    var cfg = ${cfg};
    function visible(el) {
      if (!el) return false;
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }
    function find(list) {
      for (var i = 0; i < list.length; i++) {
        try {
          var els = Array.prototype.slice.call(document.querySelectorAll(list[i]));
          for (var j = 0; j < els.length; j++) if (visible(els[j])) return els[j];
        } catch (e) {}
      }
      return null;
    }
    var input = find(cfg.inputSelectors) || find(['textarea', '[contenteditable="true"]']);
    var href = String(location.href || '');
    var loginLike = /login|passport|verify|captcha|account\\./.test(href.toLowerCase()) ||
      /登录|登入|安全验证/.test(document.title || '');
    return { input: !!input, loginLike: loginLike, href: href };
  })()`;
}

// ================= 执行通道 =================
const EXEC_TIMEOUT = 15000;

// 经主进程在 webview 内执行脚本（带超时），比 webview.executeJavaScript 可靠
function execInPanel(webview, script) {
  let id;
  try {
    id = webview.getWebContentsId();
  } catch {
    return Promise.reject(new Error('webview 尚未加载完成'));
  }
  return Promise.race([
    roundtable.execInWebview(id, script),
    new Promise((_, reject) => setTimeout(() => reject(new Error('执行超时')), EXEC_TIMEOUT)),
  ]);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// 单家发送：准备输入框 → 注入文本 → 校验已填入 → JS点发送 → 验证；不行则可信鼠标点击 → 验证；
// 再不行可信回车 → 验证。部分站点（如豆包）程序化 click 无效，必须可信事件。
// 坐标定位与按钮点击使用同一套候选顺序，避免两条降级路径选中不同按钮。
//
// 发送途中页面可能被整页替换。MiMo 实测（2026-12-24 录制复现）：登录态过期时点发送，
// 站点自己跳小米账号 SSO 再跳回工作室，问题随旧页面一起丢失；跳回的新页面输入框
// 同样是空的，旧逻辑把「输入框为空」当成已发送，随后空等 7 分钟超时。
// 现在每一步都核对文档标记：发现被替换就不再在新页面上继续点击（否则「补点发送」
// 会落到上传等工具键），改为等新页面就绪后重新填值发送。
const SEND_MAX_RESTARTS = 2;
async function sendToPanel(adapter, webview, text) {
  let res = null;
  let restarts = 0;
  for (;; restarts++) {
    res = await sendToPanelOnce(adapter, webview, text, restarts > 0);
    if (!res || !res.docReplaced || restarts >= SEND_MAX_RESTARTS) break;
  }
  if (res && res.docReplaced) {
    return { ok: false, error: '发送途中页面反复跳转/重载，问题未发出', detail: { restarts } };
  }
  if (res && res.ok && restarts > 0) res.restarts = restarts;
  return res;
}

async function sendToPanelOnce(adapter, webview, text, waitReady) {
  let prep = null;
  if (waitReady) {
    // 新文档需要时间启动（MiMo 登录跳回后约 5~6s 才出现输入框）：轮询准备，最多 20s
    for (let w = 0; w < 40; w++) {
      prep = await execInPanel(webview, buildPrepareScript(adapter)).catch(() => null);
      if (prep && prep.ok) break;
      await sleep(500);
    }
  } else {
    prep = await execInPanel(webview, buildPrepareScript(adapter));
  }
  if (!prep || !prep.ok) return prep || { ok: false, error: '准备失败' };

  const wcId = webview.getWebContentsId();
  const docId = prep.docId || null;
  // 校验结果携带的文档标记与准备时不一致（或缺失）＝这一步已落在另一份文档上
  const replaced = (r) => !!(docId && r && typeof r === 'object' && 'docId' in r && r.docId !== docId);
  const replacedResult = (stage) => ({ ok: false, docReplaced: true, error: '发送途中页面跳转/重载', detail: { stage } });

  let inputMode = prep.mode;
  let filled = null;
  if (prep.mode === 'value') {
    const fill = await execInPanel(webview, buildFillScript(text, docId));
    if (replaced(fill)) return replacedResult('fill');
    if (!fill || !fill.ok) return fill || { ok: false, error: '填值失败' };
    // 受控 textarea 可能出现 DOM value 已变、站点状态未更新的情况。先核对，
    // 异常时改用可信输入；不能只凭 value setter 返回 ok 就继续点发送。
    filled = await execInPanel(webview, buildVerifyFilledScript(adapter, text)).catch(() => null);
    if (replaced(filled)) return replacedResult('fill-verify');
    if (filled && !filled.filled) {
      inputMode = 'trusted-value';
      await execInPanel(webview, buildPrepareScript(adapter, true)).catch(() => null);
      await sleep(200);
      // 统一在下方可信输入分支注入一次，避免这里与分支入口重复 insertText。
    }
  }
  if (inputMode === 'trusted-value' || inputMode === 'trusted') {
    await roundtable.insertText(wcId, text);
    await sleep(300);
    // 可信注入后确认内容真进了编辑器；没进去就重新聚焦再注入一次
    filled = await execInPanel(webview, buildVerifyFilledScript(adapter, text)).catch(() => null);
    if (replaced(filled)) return replacedResult('trusted-fill');
    if (filled && !filled.filled) {
      await execInPanel(webview, buildPrepareScript(adapter, true)).catch(() => null);
      await sleep(300);
      await roundtable.insertText(wcId, text);
      await sleep(300);
      filled = await execInPanel(webview, buildVerifyFilledScript(adapter, text)).catch(() => null);
      if (replaced(filled)) return replacedResult('trusted-fill-retry');
    }
    // 某些 Linux 桌面/输入法环境下 insertText 可能静默无效。MiMo 等普通
    // textarea 仍可使用原生 setter + input 事件，因此可信路径失败后再兜底，
    // 不要只重复同一失败方式。contenteditable 的 prep 不会返回 value，自动跳过。
    if (!filled || !filled.filled) {
      const valuePrep = await execInPanel(webview, buildPrepareScript(adapter, false, true)).catch(() => null);
      if (valuePrep && valuePrep.mode === 'value') {
        const fill = await execInPanel(webview, buildFillScript(text, docId)).catch(() => null);
        if (fill && fill.ok) {
          await sleep(300);
          const valueFilled = await execInPanel(webview, buildVerifyFilledScript(adapter, text)).catch(() => null);
          if (valueFilled && valueFilled.filled) {
            filled = valueFilled;
            inputMode = 'value-fallback';
          }
        }
      }
    }
  }

  const verify = () => execInPanel(webview, buildVerifySentScript(adapter)).catch(() => null);

  // 1) 程序化点击
  const click = await execInPanel(webview, buildClickSendScript(adapter, docId))
    .catch(() => null);
  if (replaced(click)) return replacedResult('click');
  if (click && click.ok) {
    await sleep(2000);
    const v = await verify();
    if (replaced(v)) return replacedResult('click-verify');
    if (v && v.sent) return { ok: true, via: 'button', inputMode };
  }

  // 2) 可信鼠标点击发送按钮
  const rect = await execInPanel(webview, buildSendRectScript(adapter, docId)).catch(() => null);
  if (replaced(rect)) return replacedResult('rect');
  if (rect && rect.ok) {
    await roundtable.clickAt(wcId, rect.x, rect.y);
    await sleep(2000);
    const v = await verify();
    if (replaced(v)) return replacedResult('trusted-click-verify');
    if (v && v.sent) return { ok: true, via: 'trusted-click', inputMode };
  }

  // 3) 可信回车
  await roundtable.sendEnter(wcId);
  await sleep(1500);
  const v = await verify();
  if (replaced(v)) return replacedResult('enter-verify');
  if (v && v.sent) return { ok: true, via: 'enter', inputMode };

  // 4) 附件可能仍在上传：站点在此期间静默吞掉发送。等 5 秒再补一轮点击
  //    （2026-09-22 deepseek/minimax/mimo 实测：附件就绪后同一按钮即可发出）
  await sleep(5000);
  const click2 = await execInPanel(webview, buildClickSendScript(adapter, docId)).catch(() => null);
  if (replaced(click2)) return replacedResult('click-retry');
  if (click2 && click2.ok) {
    await sleep(2000);
    const v2 = await verify();
    if (replaced(v2)) return replacedResult('click-retry-verify');
    if (v2 && v2.sent) return { ok: true, via: 'button-retry', inputMode };
  }
  const rect2 = await execInPanel(webview, buildSendRectScript(adapter, docId)).catch(() => null);
  if (replaced(rect2)) return replacedResult('rect-retry');
  if (rect2 && rect2.ok) {
    await roundtable.clickAt(wcId, rect2.x, rect2.y);
    await sleep(2000);
    const v2 = await verify();
    if (replaced(v2)) return replacedResult('trusted-click-retry-verify');
    if (v2 && v2.sent) return { ok: true, via: 'trusted-click-retry', inputMode };
  }
  // 能读到输入框且内容仍在 → 确实没发出去，如实报失败（此前返回 ok:unverified，
  // 把"填了没提交"当成功，只能等陈旧检测超时兜底——Kimi 超时假象的来源之一）
  if (v) {
    return {
      ok: false,
      error: v.valueLength === 0 ? '发送未生效（页面未进入会话）' : '发送未生效（内容仍在输入框）',
      detail: {
        inputMode,
        filled: filled ? { filled: !!filled.filled, length: filled.length } : null,
        click: click ? { ok: !!click.ok, via: click.via || '', aria: click.aria || '', error: click.error || '' } : null,
        rect: rect ? { ok: !!rect.ok, x: rect.x, y: rect.y, aria: rect.aria || '', track: rect.track || '', error: rect.error || '' } : null,
        final: { sent: !!v.sent, valueLength: v.valueLength }
      }
    };
  }
  return { ok: true, via: 'unverified', inputMode }; // 仅验证脚本本身失败才兜底放行
}

// 等 webview 刷新后重新就绪（dom-ready 或超时兜底），供"刷新重发"恢复用
function waitWebviewReady(webview, timeoutMs = 45000) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    function done() {
      clearTimeout(timer);
      webview.removeEventListener('dom-ready', done);
      resolve();
    }
    webview.addEventListener('dom-ready', done);
  });
}

// 输入框就绪探测脚本（异步发送/切回路由后，页面 SPA 可能稍晚才挂出输入框）
function buildInputReadyScript(adapter) {
  const sels = JSON.stringify((adapter && adapter.inputSelectors) || []);
  return `(function () {
    function vis(el) { if (!el) return false; var r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }
    var sels = ${sels};
    for (var i = 0; i < sels.length; i++) {
      try {
        var els = document.querySelectorAll(sels[i]);
        for (var j = 0; j < els.length; j++) if (vis(els[j])) return true;
      } catch (e) {}
    }
    return false;
  })()`;
}

// 重载面板入口页并等就绪。MiMo 等 hash 路由站点（#/c → #/chat/<id>）再次
// loadURL('#/c') 只是同文档 hash 跳转，Chromium 不会触发 dom-ready——旧流程
// 依赖 waitWebviewReady 会空等 45 秒，期间输入框一直为空、不填值也不发送。
// 适配器标记 hashRouteReset 时改等 loadURL 完成 + 输入框就绪；其他站点保持
// 原 dom-ready 等待路径不变。
async function resetPanelPage(adapter, webview) {
  let nav = null;
  try { nav = webview.loadURL(adapter.url); } catch {}
  if (adapter && adapter.hashRouteReset) {
    await Promise.race([Promise.resolve(nav).catch(() => {}), sleep(8000)]);
    await sleep(600); // 等 SPA 路由完成视图切换（实测 MiMo 约 300ms）
    for (let w = 0; w < 25; w++) {
      const ready = await execInPanel(webview, buildInputReadyScript(adapter)).catch(() => false);
      if (ready) break;
      await sleep(300);
    }
    await sleep(600);
    return;
  }
  await waitWebviewReady(webview);
  await sleep(4000); // 等 SPA 初始化出输入框
}

// 轻量 Markdown 渲染（先转义 HTML，支持标题/列表/表格/加粗/行内代码/段落）
function renderMarkdown(md) {
  const esc = md.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const inline = (s) =>
    s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');
  const lines = esc.split('\n');
  let html = '';
  let list = null; // 'ul' | 'ol' | null
  const closeList = () => {
    if (list) { html += `</${list}>`; list = null; }
  };
  const isTableLine = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isTableSep = (l) => /^\s*\|[\s:|-]+\|\s*$/.test(l);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if (isTableLine(line)) {
      // 表格块：连续管道行；首行为表头，分隔行（|---|）跳过
      closeList();
      const tbl = [];
      while (i < lines.length && isTableLine(lines[i])) { tbl.push(lines[i]); i++; }
      i--;
      const rows = tbl.filter((l) => !isTableSep(l));
      html += '<table>';
      rows.forEach((r, ri) => {
        const cells = r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|')
          .map((c) => inline(c.trim()));
        const tag = ri === 0 ? 'th' : 'td';
        html += '<tr>' + cells.map((c) => `<${tag}>${c}</${tag}>`).join('') + '</tr>';
      });
      html += '</table>';
      continue;
    }
    if ((m = line.match(/^(#{1,3})\s+(.*)/))) {
      closeList();
      html += `<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`;
    } else if ((m = line.match(/^([一二三四五])、\s*(.*)/))) {
      // 中文一级标题（一、~五、）：五段结构段首
      closeList();
      html += `<h2 class="lv1">${inline(line)}</h2>`;
    } else if (/^附录/.test(line.trim())) {
      closeList();
      html += `<h2 class="appendix">${inline(line)}</h2>`;
    } else if ((m = line.match(/^（[一二三四五六七八九十]+）、?\s*(.*)/))) {
      // 中文二级标题（（一）（二）…）
      closeList();
      html += `<h3 class="lv2">${inline(line)}</h3>`;
    } else if (/^【.+?】/.test(line.trim())) {
      // 【家名】：附录各家小节标题
      closeList();
      html += `<h3 class="family">${inline(line)}</h3>`;
    } else if ((m = line.match(/^[-*]\s+(.*)/))) {
      if (list !== 'ul') { closeList(); html += '<ul>'; list = 'ul'; }
      html += `<li>${inline(m[1])}</li>`;
    } else if ((m = line.match(/^\d+\.\s+(.*)/))) {
      if (list !== 'ol') { closeList(); html += '<ol>'; list = 'ol'; }
      html += `<li>${inline(m[1])}</li>`;
    } else if (line.trim() === '') {
      closeList();
    } else {
      closeList();
      html += `<p>${inline(line)}</p>`;
    }
  }
  closeList();
  return html;
}

// Node 侧引用（单元测试等）；渲染层按浏览器脚本加载时此分支无害
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    detectErrorCategory,
    buildPrepareScript,
    buildFillScript,
    buildClickSendScript,
    buildSendRectScript,
    buildVerifyFilledScript,
    buildVerifySentScript,
    buildScrapeScript,
    buildLoginProbeScript,
    buildInputReadyScript,
    normText,
    cleanReply,
    isChoiceContext,
    CHOICE_EXCLUDE_LABELS,
    isPlanPrelude,
    requiredStableRounds,
    execInPanel,
    sleep,
    sendToPanel,
    waitWebviewReady,
    resetPanelPage,
    renderMarkdown,
  };
}
