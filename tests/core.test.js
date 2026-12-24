/**
 * 引擎核心纯函数单元测试（Node 内置 test runner，零依赖）。
 * 运行：npm test   （即 node --test tests/）
 * 用例大多源自 docs/交付说明.md「已修复的关键坑」——把历史事故固化为回归断言。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const {
  normText,
  cleanReply,
  isPlanPrelude,
  requiredStableRounds,
  renderMarkdown,
  buildPrepareScript,
  buildFillScript,
  buildClickSendScript,
  buildSendRectScript,
  buildVerifySentScript,
  buildVerifyFilledScript,
  buildInputReadyScript,
  sendToPanel,
  resetPanelPage,
  buildScrapeScript,
  detectErrorCategory,
  isChoiceContext,
} = require('../src/renderer/js/core.js');

// ---------- normText：回音比对的归一化 ----------
test('normText 去空白与标点', () => {
  assert.strictEqual(normText('你 好，世 界！'), '你好世界');
  assert.strictEqual(normText(' \u00a0\u200b '), '');
  assert.strictEqual(normText('1+1=2？'), '112');
});

// ---------- cleanReply：回复清洗 ----------
test('噪声标签判空（坑：文心把「通知/深度思考」当交卷）', () => {
  assert.strictEqual(cleanReply('深度思考'), '');
  assert.strictEqual(cleanReply('通知'), '');
  assert.strictEqual(cleanReply('生成中'), '');
});

test('短回复保留（坑：≤20 字有效回答曾被跳过）', () => {
  assert.strictEqual(cleanReply('2'), '2');
  assert.strictEqual(cleanReply('2 啊 😄'), '2 啊 😄');
});

test('截断「猜你想问」类推荐区块', () => {
  assert.strictEqual(cleanReply('答案正文第一行\n猜你想问\n问题A\n问题B'), '答案正文第一行');
  assert.strictEqual(cleanReply('正文\n相关问题\nX'), '正文');
});

test('剥离尾部按钮文字', () => {
  assert.strictEqual(cleanReply('正文内容\n复制\n分享\n重新生成'), '正文内容');
  assert.strictEqual(cleanReply('正文内容\n\n\n'), '正文内容');
});

test('剔除首行问题回音（坑：回音混进总结附录）', () => {
  assert.strictEqual(cleanReply('用一句话介绍杭州', '用一句话介绍杭州'), '');
  assert.strictEqual(
    cleanReply('用一句话介绍杭州\n杭州是浙江省省会。', '用一句话介绍杭州'),
    '杭州是浙江省省会。'
  );
  // 回音被站点重新排版（加标点/空格）后仍能按归一化剔除
  assert.strictEqual(
    cleanReply('用 一 句 话 介 绍 杭 州！\n杭州是浙江省省会。', '用一句话介绍杭州'),
    '杭州是浙江省省会。'
  );
  // 答案比问题长得多（含问题开头的正常正文）不应被误删
  const long = '1+1等于几？这是一道非常基础的算术题，答案是 2。';
  assert.strictEqual(cleanReply(long, '1+1等于几'), long);
});

test('空输入返回空串', () => {
  assert.strictEqual(cleanReply(''), '');
  assert.strictEqual(cleanReply(undefined), '');
});

// ---------- renderMarkdown：轻量渲染（含 XSS 转义） ----------
test('HTML 转义：模型输出的标签不会被当成 HTML 执行', () => {
  const html = renderMarkdown('<script>alert(1)</script>');
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('<script>'));
});

test('行内加粗与代码', () => {
  assert.ok(renderMarkdown('**重要**').includes('<strong>重要</strong>'));
  assert.ok(renderMarkdown('`x=1`').includes('<code>x=1</code>'));
});

test('标题层级：#/中文一级/中文二级/家名/附录', () => {
  assert.ok(renderMarkdown('# 标题').includes('<h1>标题</h1>'));
  assert.ok(renderMarkdown('一、主要共识').includes('<h2 class="lv1">'));
  assert.ok(renderMarkdown('（一）小节').includes('<h3 class="lv2">'));
  assert.ok(renderMarkdown('【千问】').includes('<h3 class="family">'));
  assert.ok(renderMarkdown('附录：各家意见（原文）').includes('<h2 class="appendix">'));
});

test('表格：表头 th、分隔行跳过、单元格含内竖线时转义（坑：表格拍平）', () => {
  const html = renderMarkdown('| 家 | 立场 |\n| --- | --- |\n| 千问 | 支持 |');
  assert.ok(html.includes('<table>'));
  assert.ok(html.includes('<th>家</th>'));
  assert.ok(html.includes('<td>千问</td>'));
  assert.strictEqual((html.match(/<tr>/g) || []).length, 2);
});

test('有序/无序列表', () => {
  assert.ok(renderMarkdown('- 甲\n- 乙').includes('<ul><li>甲</li><li>乙</li></ul>'));
  assert.ok(renderMarkdown('1. 甲\n2. 乙').includes('<ol><li>甲</li><li>乙</li></ol>'));
});

// ---------- 注入脚本构建器：内容正确 + 语法可编译 ----------
const ADAPTER = {
  inputSelectors: ['textarea[data-x]'],
  sendSelectors: ['[data-testid="send-button"]'],
  responseSelectors: ['.qk-markdown'],
  watchStop: true,
  pruneSelectors: ['.thinking-block'],
  strictResponse: true,
};

// new Function 仅编译不执行：注入脚本是字符串拼出来的，语法坏了必须在这里炸
function assertCompiles(code) {
  assert.doesNotThrow(() => new Function(code), '生成的注入脚本语法错误');
}

test('buildPrepareScript/FillScript 内容与语法', () => {
  const prep = buildPrepareScript(ADAPTER);
  assertCompiles(prep);
  assert.ok(prep.includes('textarea[data-x]'));
  assert.ok(prep.includes('找不到输入框'));
  const fill = buildFillScript('你好');
  assertCompiles(fill);
  assert.ok(fill.includes('你好'));
});

test('buildClickSendScript/RectScript：含 MiniMax 实测的通用兜底', () => {
  const click = buildClickSendScript(ADAPTER);
  assertCompiles(click);
  // 适配器专属选择器经 JSON.stringify 注入（引号被转义），查无引号子串
  assert.ok(click.includes('send-button'));
  assert.ok(click.includes('[data-testid*="send" i]')); // 2026-08-27 实测新增的非 button 兜底
  const rect = buildSendRectScript(ADAPTER);
  assertCompiles(rect);
  assert.ok(rect.includes('send-button'));
});

test('buildVerifySentScript：输入框清空即发送成功', () => {
  const v = buildVerifySentScript(ADAPTER);
  assertCompiles(v);
  assert.ok(v.includes('sent'));
});

test('MiMo 使用 2026-12 实测发送按钮与新域名，默认原生填值并保留可信兜底', () => {
  const { ADAPTERS } = require('../src/adapters.js');
  const mimo = ADAPTERS.find((a) => a.id === 'mimo');
  assert.match(mimo.url, /^https:\/\/mimo\.mi\.com\//);
  assert.strictEqual(mimo.hashRouteReset, true, 'MiMo 回入口是 hash 同文档跳转，需走专门的复位等待');
  assert.notStrictEqual(mimo.preferTrustedInput, true);
  assert.ok(mimo.sendPrioritySelectors.includes('button[aria-label="发送消息"]'));
  assert.ok(mimo.sendPrioritySelectors.includes('[data-track-id="home_send_btn"]'));
  const prep = buildPrepareScript(mimo);
  assertCompiles(prep);
  assert.ok(prep.includes('"preferTrustedInput":false'));
  // 仍保留可信输入能力：显式 forceTrusted 时 MiMo 也可走 trusted-value。
  assert.ok(buildPrepareScript(mimo, true).includes('"preferTrustedInput":true'));
  assert.ok(prep.includes("mode: 'trusted-value'"));
});

test('MiMo 高置信度发送键优先，click 与坐标定位保持相同候选顺序', () => {
  const mimo = require('../src/adapters.js').ADAPTERS.find((a) => a.id === 'mimo');
  const click = buildClickSendScript(mimo);
  const rect = buildSendRectScript(mimo);
  assertCompiles(click);
  assertCompiles(rect);
  for (const code of [click, rect]) {
    assert.ok(code.includes('cfg.sendPrioritySelectors'));
    assert.ok(code.includes('var priority = findAll(cfg.sendPrioritySelectors)'));
    assert.ok(code.includes('priority.length'));
    assert.ok(code.includes('cfg.sendPickLast'));
    assert.ok(code.includes('home_send_btn'));
    // 不能按元素去重并保留首次位置，否则 MiMo 会选中上传键。
    assert.ok(!code.includes('new Set()'));
  }
  // 回归：坐标脚本曾调用未定义的 findAll，导致可信鼠标点击分支直接异常。
  assert.match(rect, /function findAll\(list\)/);
  assert.ok(rect.includes('x: r.x + r.width / 2'));
  assert.ok(rect.includes('y: r.y + r.height / 2'));
});

// 2026-12-21 真实页面顺序：发送、翻译、解题、智拍、上传。
// 对候选去重并保留首次出现位置后，sendPickLast 会误选最后一个上传键。
test('MiMo 注入脚本在真实候选顺序下只点击发送键', async () => {
  const mimo = require('../src/adapters.js').ADAPTERS.find((a) => a.id === 'mimo');
  const defs = [
    { aria: '发送消息', track: 'home_send_btn', type: 'button' },
    { text: '翻译', type: 'button' },
    { text: '解题答疑', type: 'button' },
    { text: '智拍问答', type: 'button' },
    { track: 'home_media_upload_btn', type: 'button' },
  ];
  function makeElement(def) {
    const el = {
      disabled: false,
      attrs: {
        'aria-label': def.aria || null,
        'data-track-id': def.track || null,
        type: def.type || 'button',
      },
      innerText: def.text || '',
      clicked: 0,
      getAttribute(name) { return this.attrs[name] ?? null; },
      getBoundingClientRect() { return { x: 100, y: 100, width: 28, height: 28 }; },
      click() { this.clicked += 1; },
    };
    return el;
  }
  const buttons = defs.map(makeElement);
  function matches(el, selector) {
    if (selector === 'button[aria-label="发送消息"]') {
      return el.tagName === 'BUTTON' && el.attrs['aria-label'] === '发送消息';
    }
    if (selector === '[data-track-id="home_send_btn"]') {
      return el.attrs['data-track-id'] === 'home_send_btn';
    }
    if (selector === 'div:has(> div > textarea) button[type="button"]') {
      return el.attrs.type === 'button';
    }
    if (selector === 'div:has(> div > textarea) button:last-child') return false;
    if (/aria-label\*="发送"/.test(selector)) return el.attrs['aria-label'] === '发送消息';
    if (/aria-label\*="发送" i/.test(selector)) return el.attrs['aria-label'] === '发送消息';
    return false;
  }
  const document = {
    querySelectorAll(selector) {
      return buttons.filter((el) => matches(el, selector));
    },
  };
  const context = {
    document,
    Set,
    setTimeout,
    Promise,
    console,
  };
  vm.createContext(context);
  const clickCode = buildClickSendScript(mimo);
  const clickResult = await vm.runInContext(clickCode, context);
  assert.strictEqual(clickResult.ok, true);
  assert.strictEqual(clickResult.aria, '发送消息');
  assert.strictEqual(buttons[0].clicked, 1);
  for (const el of buttons.slice(1)) assert.strictEqual(el.clicked, 0, '不得点击工具/上传按钮');

  const rectResult = vm.runInContext(buildSendRectScript(mimo), context);
  assert.strictEqual(rectResult.ok, true);
  assert.strictEqual(rectResult.aria, '发送消息');
  assert.strictEqual(rectResult.track, 'home_send_btn');
});

test('MiMo hash 路由回入口不依赖 dom-ready，避免空等 45s 输入框一直为空', async () => {
  const mimo = require('../src/adapters.js').ADAPTERS.find((a) => a.id === 'mimo');
  const readyScript = buildInputReadyScript(mimo);
  assertCompiles(readyScript);
  assert.ok(readyScript.includes('textarea[placeholder]'));

  let loadedUrl = '';
  let inputChecks = 0;
  const webview = {
    getWebContentsId: () => 7,
    // 模拟 hash 导航：loadURL Promise 很快完成，但 dom-ready 永不触发（实测）
    loadURL: async (url) => { loadedUrl = url; },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const original = global.roundtable;
  global.roundtable = {
    execInWebview: async (id, script) => {
      assert.strictEqual(id, 7);
      inputChecks += 1;
      assert.ok(script.includes('document.querySelectorAll'));
      return true;
    },
  };
  try {
    const t0 = Date.now();
    await resetPanelPage(mimo, webview);
    const elapsed = Date.now() - t0;
    assert.strictEqual(loadedUrl, mimo.url);
    assert.ok(inputChecks >= 1, '应探测输入框就绪');
    assert.ok(elapsed < 5000, `hash 路由复位不应等满 45s，实际 ${elapsed}ms`);
  } finally {
    global.roundtable = original;
  }
});

test('textarea 填值后校验失败会降级为可信输入', async () => {
  const calls = [];
  const webview = { getWebContentsId: () => 1 };
  const bridge = {
    execInWebview: async (id, script) => {
      calls.push(script);
      if (script.includes('找不到输入框')) return { ok: true, mode: 'value' };
      if (script.includes('Object.getOwnPropertyDescriptor')) return { ok: true };
      if (script.includes('return { filled: content.length')) return { filled: false };
      if (script.includes('return { sent: !text')) return { sent: true };
      if (script.includes('no-button')) return { ok: false, error: 'no-button' };
      return { ok: false };
    },
    insertText: async () => { calls.push('insertText'); },
    clickAt: async () => {},
    sendEnter: async () => {},
  };
  const original = global.roundtable;
  global.roundtable = bridge;
  try {
    // 让等待变短；只验证在第一次点击前发生了可信注入，且清空后直接判定成功。
    const core = require('../src/renderer/js/core.js');
    const result = await core.sendToPanel({ ...ADAPTER, sendSelectors: [] }, webview, '问题');
    assert.strictEqual(result.ok, true);
    assert.ok(calls.includes('insertText'), '填值校验失败后必须调用可信 insertText');
    assert.strictEqual(calls.filter((s) => s === 'insertText').length, 2, '降级可信输入后共尝试两次，不能在分支入口重复注入');
    assert.ok(result.inputMode === 'trusted-value');
  } finally {
    global.roundtable = original;
  }
});

test('contenteditable 的 trusted 模式必须注入问题文本并判定已发送', async () => {
  const calls = [];
  let inserted = 0;
  const webview = { getWebContentsId: () => 1 };
  const bridge = {
    execInWebview: async (id, script) => {
      calls.push(script);
      if (script.includes('preferTrustedInput')) return { ok: true, mode: 'trusted' };
      if (script.includes('Object.getOwnPropertyDescriptor')) throw new Error('contenteditable 不应走原生 textarea 填值');
      if (script.includes('filled: content.length')) return { filled: inserted > 0, length: inserted > 0 ? 2 : 0 };
      if (script.includes('return { sent:')) return { sent: inserted > 0, valueLength: 0 };
      if (script.includes('no-button')) return { ok: true, via: 'button', aria: '' };
      return { ok: false };
    },
    insertText: async () => { calls.push('insertText'); inserted += 1; },
    clickAt: async () => {},
    sendEnter: async () => {},
  };
  const original = global.roundtable;
  global.roundtable = bridge;
  try {
    const adapter = { ...ADAPTER, inputSelectors: ['[contenteditable="true"]'], sendSelectors: [] };
    const result = await sendToPanel(adapter, webview, '问题');
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.via, 'button');
    assert.strictEqual(result.inputMode, 'trusted');
    assert.strictEqual(inserted, 1, 'trusted 模式必须且只注入一次问题文本');
    assert.ok(!calls.some((s) => s.includes('Object.getOwnPropertyDescriptor')), '不得误走 textarea 填值');
  } finally {
    global.roundtable = original;
  }
});

test('普通输入框原生填值成功后不再调用可信 insertText', async () => {
  const calls = [];
  let nativeFilled = false;
  const webview = { getWebContentsId: () => 1 };
  const bridge = {
    execInWebview: async (id, script) => {
      calls.push(script);
      if (script.includes('preferTrustedInput')) return { ok: true, mode: 'value' };
      if (script.includes('Object.getOwnPropertyDescriptor')) { nativeFilled = true; return { ok: true }; }
      if (script.includes('filled: content.length')) return { filled: nativeFilled, length: nativeFilled ? 2 : 0 };
      if (script.includes('return { sent:')) return { sent: true, valueLength: 0 };
      if (script.includes('no-button')) return { ok: true, via: 'button', aria: '' };
      return { ok: false };
    },
    insertText: async () => { calls.push('insertText'); },
    clickAt: async () => {},
    sendEnter: async () => {},
  };
  const original = global.roundtable;
  global.roundtable = bridge;
  try {
    const result = await sendToPanel({ ...ADAPTER, preferTrustedInput: false, sendSelectors: [] }, webview, '问题');
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.via, 'button');
    assert.strictEqual(result.inputMode, 'value');
    assert.strictEqual(calls.filter((s) => s === 'insertText').length, 0, '原生填值已成功时不得再插入可信文本');
  } finally {
    global.roundtable = original;
  }
});

test('可信输入无效时，textarea 自动降级为原生填值', async () => {
  const calls = [];
  let nativeFilled = false;
  const webview = { getWebContentsId: () => 1 };
  const bridge = {
    execInWebview: async (id, script) => {
      calls.push(script);
      if (script.includes('preferTrustedInput')) {
        return { ok: true, mode: script.includes('"preferTrustedInput":true') ? 'trusted-value' : 'value' };
      }
      if (script.includes('Object.getOwnPropertyDescriptor')) {
        nativeFilled = true;
        return { ok: true };
      }
      if (script.includes('filled: content.length')) {
        return nativeFilled ? { filled: true, length: 2 } : { filled: false, length: 0 };
      }
      if (script.includes('return { sent:')) return { sent: true, valueLength: 0 };
      if (script.includes('no-button')) return { ok: false, error: 'no-button' };
      return { ok: false };
    },
    insertText: async () => { calls.push('insertText'); },
    clickAt: async () => {},
    sendEnter: async () => {},
  };
  const original = global.roundtable;
  global.roundtable = bridge;
  try {
    const result = await sendToPanel({ ...ADAPTER, preferTrustedInput: true, sendSelectors: [] }, webview, '问题');
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.inputMode, 'value-fallback');
    assert.strictEqual(calls.filter((s) => s === 'insertText').length, 2, '可信路径最多尝试两次');
    assert.ok(calls.some((s) => s.includes('Object.getOwnPropertyDescriptor')), '必须再尝试原生填值');
  } finally {
    global.roundtable = original;
  }
});

test('发送失败诊断保留输入模式、按钮与坐标状态', async () => {
  const webview = { getWebContentsId: () => 1 };
  const bridge = {
    execInWebview: async (id, script) => {
      if (script.includes('找不到输入框')) return { ok: true, mode: 'value' };
      if (script.includes('Object.getOwnPropertyDescriptor')) return { ok: true };
      if (script.includes('filled: content.length')) return { filled: true, length: 2 };
      if (script.includes('return { sent:')) return { sent: false, valueLength: 2 };
      if (script.includes('no-button')) return { ok: false, error: 'no-button' };
      if (script.includes('no-enabled-send-button')) return { ok: false, error: 'no-enabled-send-button' };
      return { ok: false };
    },
    insertText: async () => {},
    clickAt: async () => {},
    sendEnter: async () => {},
  };
  const original = global.roundtable;
  global.roundtable = bridge;
  try {
    const result = await sendToPanel({ ...ADAPTER, sendSelectors: [] }, webview, '问题');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.detail.inputMode, 'value');
    assert.deepStrictEqual(result.detail.filled, { filled: true, length: 2 });
    assert.strictEqual(result.detail.final.valueLength, 2);
    assert.strictEqual(result.detail.rect.error, 'no-enabled-send-button');
  } finally {
    global.roundtable = original;
  }
});

// ---------- 发送途中页面被整页替换（2026-12-24 MiMo 登录跳转实测） ----------
// 真实过程：登录态过期时点发送 → 站点整页跳小米账号 SSO 再跳回 → 新页面输入框为空。
// 旧逻辑把「输入框为空」当已发送，随后空等 7 分钟；补点发送还会落到上传键上。
function makeDoc(env) {
  // 极简页面桩：一个 textarea + 可选的位置/文档标记
  const input = {
    tagName: 'TEXTAREA',
    value: env.value || '',
    innerText: env.value || '',
    focus() {},
    getBoundingClientRect() { return { width: 100, height: 20 }; },
  };
  const context = {
    window: { __rtDocId: env.docId },
    location: { href: env.href || 'https://site.test/#/c' },
    document: {
      querySelectorAll(sel) {
        if (sel === env.inputSel) return [input];
        return [];
      },
      querySelector(sel) {
        return sel === env.inputSel ? input : null;
      },
    },
    Date,
    Math,
    console,
  };
  vm.createContext(context);
  return { context, input };
}

test('prepare 给文档打标记；同一文档重复准备标记不变', () => {
  const adapter = { ...ADAPTER };
  const { context } = makeDoc({ inputSel: 'textarea[data-x]', value: '' });
  const first = vm.runInContext(buildPrepareScript(adapter), context);
  const second = vm.runInContext(buildPrepareScript(adapter), context);
  assert.strictEqual(first.ok, true);
  assert.ok(first.docId, 'prepare 必须回传文档标记');
  assert.strictEqual(second.docId, first.docId, '同一文档内标记应保持不变');
  assert.strictEqual(context.window.__rtDocId, first.docId);
  // 换了一份文档（标记不存在）→ 视为不同文档
  const other = makeDoc({ inputSel: 'textarea[data-x]', value: '' });
  assert.strictEqual(vm.runInContext(buildPrepareScript(adapter), other.context).docId !== first.docId, true);
});

test('填值/校验脚本回传文档标记，供调用方识别页面已被替换', () => {
  const adapter = { ...ADAPTER };
  const { context } = makeDoc({ inputSel: 'textarea[data-x]', value: '问题', docId: 'D1' });
  const filled = vm.runInContext(buildVerifyFilledScript(adapter, '问题'), context);
  assert.strictEqual(filled.filled, true);
  assert.strictEqual(filled.docId, 'D1');
  const sent = vm.runInContext(buildVerifySentScript(adapter), context);
  assert.strictEqual(sent.docId, 'D1');
  assert.strictEqual(sent.sent, false, '输入框仍有内容');
});

test('发送途中页面被整页替换：不把空输入框当成功，等新页面就绪后重新填值发送', async () => {
  const steps = [];
  let doc = 'A';
  const fillDocs = [];
  const webview = { getWebContentsId: () => 1 };
  const bridge = {
    execInWebview: async (id, script) => {
      if (script.includes('preferTrustedInput')) { steps.push('prepare:' + doc); return { ok: true, mode: 'value', docId: doc }; }
      if (script.includes('Object.getOwnPropertyDescriptor')) { steps.push('fill:' + doc); fillDocs.push(doc); return { ok: true, docId: doc }; }
      if (script.includes('filled: content.length')) return { filled: true, length: 2, docId: doc };
      if (script.includes('return { sent:')) { steps.push('verify-sent:' + doc); return { sent: true, valueLength: 0, docId: doc }; }
      if (script.includes('no-button')) { steps.push('click:' + doc); doc = 'B'; return { ok: true, via: 'button', aria: '' }; }
      if (script.includes('no-enabled-send-button')) { steps.push('rect:' + doc); return { ok: true, x: 1, y: 1 }; }
      return { ok: false };
    },
    insertText: async () => { steps.push('insertText'); },
    clickAt: async () => { steps.push('clickAt'); },
    sendEnter: async () => { steps.push('sendEnter'); },
  };
  const original = global.roundtable;
  global.roundtable = bridge;
  try {
    const result = await sendToPanel({ ...ADAPTER, inputSelectors: ['textarea[data-x]'] }, webview, '问题');
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.via, 'button');
    assert.strictEqual(result.restarts, 1, '应在跳回的新页面上重发一次');
    // 旧文档：准备→填值→点击；校验发现换页后立刻停手，不在新页面上定位/点击/回车
    assert.deepStrictEqual(steps.slice(0, 4), ['prepare:A', 'fill:A', 'click:A', 'verify-sent:B']);
    assert.ok(!steps.includes('rect:B') && !steps.includes('clickAt') && !steps.includes('sendEnter'),
      `发现页面被替换后不得继续点击：${steps.join(',')}`);
    // 新文档：重新准备并重新填值后才再次点击
    assert.deepStrictEqual(steps.slice(4, 8), ['prepare:B', 'fill:B', 'click:B', 'verify-sent:B']);
    assert.deepStrictEqual(fillDocs, ['A', 'B']);
  } finally {
    global.roundtable = original;
  }
});

test('页面反复被替换时如实报失败，不把空输入框当成功', async () => {
  let n = 0;
  const webview = { getWebContentsId: () => 1 };
  const bridge = {
    execInWebview: async (id, script) => {
      if (script.includes('preferTrustedInput')) return { ok: true, mode: 'value', docId: 'D' + (++n) };
      // 每次填值都落在又一份新文档上
      if (script.includes('Object.getOwnPropertyDescriptor')) return { ok: true, docId: 'D' + (++n) };
      return { ok: false };
    },
    insertText: async () => {},
    clickAt: async () => { throw new Error('不应点击'); },
    sendEnter: async () => { throw new Error('不应回车'); },
  };
  const original = global.roundtable;
  global.roundtable = bridge;
  try {
    const result = await sendToPanel({ ...ADAPTER }, webview, '问题');
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /反复跳转|重载/);
    assert.strictEqual(result.detail.restarts, 2);
  } finally {
    global.roundtable = original;
  }
});

test('发送途中未被替换时流程不变：可信点击与补点发送照常可用', async () => {
  const steps = [];
  let sent = false;
  const webview = { getWebContentsId: () => 1 };
  const bridge = {
    execInWebview: async (id, script) => {
      if (script.includes('preferTrustedInput')) return { ok: true, mode: 'value', docId: 'SAME' };
      if (script.includes('Object.getOwnPropertyDescriptor')) return { ok: true, docId: 'SAME' };
      if (script.includes('filled: content.length')) return { filled: true, length: 2, docId: 'SAME' };
      if (script.includes('return { sent:')) return { sent, valueLength: sent ? 0 : 2, docId: 'SAME' };
      if (script.includes('no-button')) { steps.push('click'); return { ok: true, via: 'button', aria: '' }; }
      if (script.includes('no-enabled-send-button')) { steps.push('rect'); return { ok: true, x: 5, y: 6 }; }
      return { ok: false };
    },
    insertText: async () => { steps.push('insertText'); },
    clickAt: async () => { steps.push('clickAt'); sent = true; },
    sendEnter: async () => { steps.push('sendEnter'); },
  };
  const original = global.roundtable;
  global.roundtable = bridge;
  try {
    const result = await sendToPanel({ ...ADAPTER }, webview, '问题');
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.via, 'trusted-click');
    assert.strictEqual(result.restarts, undefined, '未发生换页不应记重发');
    // 程序化点击未生效 → 定位 → 可信点击，顺序与修复前一致
    assert.deepStrictEqual(steps, ['click', 'rect', 'clickAt']);
  } finally {
    global.roundtable = original;
  }
});

test('MiMo 发送成功须进入会话路由：输入框清空但仍在首页不算已发送', () => {
  const mimo = require('../src/adapters.js').ADAPTERS.find((a) => a.id === 'mimo');
  const run = (env) => {
    const { context } = makeDoc({ inputSel: 'textarea[placeholder]', ...env });
    const code = buildVerifySentScript(mimo);
    assertCompiles(code);
    return vm.runInContext(code, context);
  };
  assert.strictEqual(run({ value: '', href: 'https://mimo.mi.com/studio/#/c' }).sent, false, '登录跳转后停在首页：问题已丢失');
  assert.strictEqual(run({ value: '', href: 'https://mimo.mi.com/studio/#/chat/abc' }).sent, true);
  assert.strictEqual(run({ value: '问题', href: 'https://mimo.mi.com/studio/#/chat/abc' }).sent, false, '内容仍在输入框');
  // 仅 MiMo 启用该附加条件，其他站点仍以「输入框清空」为准
  const deepseek = require('../src/adapters.js').ADAPTERS.find((a) => a.id === 'deepseek');
  assert.strictEqual(deepseek.sentUrlPattern, undefined);
  const other = makeDoc({ inputSel: 'textarea', value: '', href: 'https://chat.deepseek.com/' });
  assert.strictEqual(vm.runInContext(buildVerifySentScript(deepseek), other.context).sent, true);
});

test('MiMo 输入框为空时不点发送：避免「取最后一个可用按钮」落到上传键', async () => {
  const mimo = require('../src/adapters.js').ADAPTERS.find((a) => a.id === 'mimo');
  assert.strictEqual(mimo.sendRequireInput, true);
  const defs = [
    { aria: '', track: 'home_media_upload_btn', text: '' },
    { aria: '发送消息', track: 'home_send_btn', text: '' },
  ];
  function makeContext(value) {
    const buttons = defs.map((d) => ({
      tagName: 'BUTTON', disabled: false, attrs: { 'aria-label': d.aria, 'data-track-id': d.track }, clicked: 0,
      getAttribute(n) { return this.attrs[n] ?? null; },
      getBoundingClientRect() { return { x: 100, y: 100, width: 28, height: 28 }; },
      click() { this.clicked += 1; },
    }));
    const input = { tagName: 'TEXTAREA', value };
    const context = {
      window: {}, Date, Math, console, setTimeout, Promise,
      location: { href: 'https://mimo.mi.com/studio/#/c' },
      document: {
        querySelector: (sel) => (sel === 'textarea[placeholder]' ? input : null),
        querySelectorAll(sel) {
          // 新页面实际命中顺序：上传键在前、发送键在后（2026-12-24 实测）
          if (sel === 'button[aria-label="发送消息"]') return [buttons[1]];
          if (sel === '[data-track-id="home_send_btn"]') return [buttons[1]];
          if (sel === 'div:has(> div > textarea) button[type="button"]') return buttons;
          return [];
        },
      },
    };
    vm.createContext(context);
    return { context, buttons };
  }
  const empty = makeContext('');
  const blocked = await vm.runInContext(buildClickSendScript(mimo), empty.context);
  assert.strictEqual(blocked.ok, false);
  assert.strictEqual(blocked.error, 'input-empty');
  assert.ok(empty.buttons.every((b) => b.clicked === 0), '输入为空时不得点击任何按钮');
  const rectBlocked = vm.runInContext(buildSendRectScript(mimo), empty.context);
  assert.strictEqual(rectBlocked.error, 'input-empty');

  const typed = makeContext('问题');
  const click = await vm.runInContext(buildClickSendScript(mimo), typed.context);
  assert.strictEqual(click.ok, true);
  assert.strictEqual(click.aria, '发送消息');
  assert.deepStrictEqual(typed.buttons.map((b) => b.clicked), [0, 1], '只点发送键');
});

test('文档标记不一致时，点击与定位脚本直接放弃（不在新页面上沿用旧坐标）', async () => {
  const mimo = require('../src/adapters.js').ADAPTERS.find((a) => a.id === 'mimo');
  const { context } = makeDoc({ inputSel: 'textarea[placeholder]', value: '问题', docId: 'NEW' });
  const click = await vm.runInContext(buildClickSendScript(mimo, 'OLD'), context);
  assert.strictEqual(click.docReplaced, true);
  const rect = vm.runInContext(buildSendRectScript(mimo, 'OLD'), context);
  assert.strictEqual(rect.docReplaced, true);
  const fill = vm.runInContext(buildFillScript('问题', 'OLD'), context);
  assert.strictEqual(fill.docReplaced, true);
  // 标记一致时正常放行到候选查找
  const same = makeDoc({ inputSel: 'textarea[placeholder]', value: '问题', docId: 'SAME' });
  assert.strictEqual(vm.runInContext(buildSendRectScript(mimo, 'SAME'), same.context).ok, false);
});

test('buildScrapeScript：判稳/剪枝/回音/watchStop/strict 全部进脚本', () => {
  const s = buildScrapeScript(ADAPTER, '问题原文');
  assertCompiles(s);
  assert.ok(s.includes('"watchStop":true'));
  assert.ok(s.includes('"strict":true'));
  assert.ok(s.includes('.thinking-block')); // pruneSelectors 注入
  assert.ok(s.includes('.qk-markdown'));
  assert.ok(s.includes('问题原文'));
  assert.ok(s.includes('stopVisible')); // 2026-08-27 智谱长思考修复的判据
  assert.ok(s.includes('未抓取到回复内容'));
  // watchStop=false 时不应带停止按钮判据调用
  const s2 = buildScrapeScript({ ...ADAPTER, watchStop: false }, 'q');
  assert.ok(s2.includes('"watchStop":false'));
});

// ---------- detectErrorCategory：错误分级 ----------
// stub webview：getWebContentsId 抛错 → execInPanel 走 reject → 探测跳过
const STUB = { webview: { getWebContentsId() { throw new Error('no guest'); } } };

test('风控关键词直判 risk（不触发页面探测）', async () => {
  assert.strictEqual(await detectErrorCategory(STUB, '页面停在登录'), 'risk');
  assert.strictEqual(await detectErrorCategory(STUB, '站点触发滑块验证'), 'risk');
});

test('超时文案归 timeout，其余归 sendfail', async () => {
  assert.strictEqual(await detectErrorCategory(STUB, '未取到本轮回复'), 'timeout');
  assert.strictEqual(await detectErrorCategory(STUB, '抓取超时'), 'timeout');
  assert.strictEqual(await detectErrorCategory(STUB, '注入失败'), 'sendfail');
});

// ---------- cleanReply：过渡句/状态行过滤（2026-09 实测坑） ----------
test('整条回复是过渡句/状态行 → 过滤（继续轮询等真答案）', () => {
  assert.strictEqual(cleanReply('我来帮你查一下武汉目前月租最低的流量卡情况。', ''), '');
  assert.strictEqual(cleanReply('好的，我来帮你查一下相关资费信息', ''), '');
  assert.strictEqual(cleanReply('使用 0 个工具', ''), '');
  assert.strictEqual(cleanReply('理解1个DOCX文件', ''), '');
});

test('过渡句后跟实质内容 → 保留（真答案不误杀）', () => {
  assert.notStrictEqual(
    cleanReply('我来帮你查一下武汉的流量卡行情。结论：电信 19 元档最划算，含 280G。', ''),
    ''
  );
  assert.notStrictEqual(cleanReply('我来帮你查一下今天天气：晴', ''), '');
});

test('回音剔除后仍过滤过渡句（坑：带 question 的真实路径曾绕过过滤）', () => {
  // 真实圆桌调用总带 question——此前回音路径提前 return，过渡句漏过被判交卷
  // （2026-11-26 审计：过滤逻辑写在提前返回之后，带 question 时永远执行不到）
  assert.strictEqual(
    cleanReply('武汉哪家流量卡最便宜\n我来帮你查一下武汉的流量卡行情。', '武汉哪家流量卡最便宜'),
    ''
  );
  assert.strictEqual(
    cleanReply('用一句话介绍杭州\n好的，我来帮你查一下相关资费信息', '用一句话介绍杭州'),
    ''
  );
  // 过渡句后跟实质内容仍保留
  assert.strictEqual(
    cleanReply('武汉哪家流量卡最便宜\n我来帮你查一下。结论：电信 19 元档最便宜，含 280G。', '武汉哪家流量卡最便宜'),
    '我来帮你查一下。结论：电信 19 元档最便宜，含 280G。'
  );
  // 回音剔除后整条为空 → 仍返回空（继续轮询），不抛错不残留
  assert.strictEqual(cleanReply('用一句话介绍杭州', '用一句话介绍杭州'), '');
});

test('Kimi 多句行动计划前奏 → 延长稳定观察，不直接丢弃（2026-12-07 反馈）', () => {
  const cases = [
    '我先分析问题，再检索相关资料，然后给出建议。',
    '我先查一下两地城运中心的公开做法，再给你归纳。',
    '我会先梳理现有政策，然后结合武汉实际提出三条可落地建议。',
    '让我先搜索最新数据，再核对来源，最后总结结论。',
  ];
  for (const t of cases) {
    assert.strictEqual(isPlanPrelude(t), true, `应识别为计划前奏：${t}`);
    assert.strictEqual(requiredStableRounds(t), 30, `前奏应等待约90s：${t}`);
    assert.strictEqual(cleanReply(t, ''), t, '前奏文本须保留，不能误删可能的最终答案');
  }
});

test('完整答案与操作步骤不按计划前奏延长等待', () => {
  const cases = [
    // 前奏后已有实质结论：不再是纯计划
    '我先检索了公开资料，再核对数据。结论：当前应优先建设统一数据底座。',
    // 多行/分点答案：即使含"先……再……"也不延长
    '实施步骤：\n1. 先统一数据标准\n2. 再开展试点\n3. 然后全市推广',
    // 非第一人称的客观操作指引：不延长
    '先关闭阀门，再打开通风设备，然后检查报警器。',
    // 直接回答"分几步"的问题：有数字，不延长
    '可以分三步：先摸底数，再建机制，然后做评估。',
  ];
  for (const t of cases) {
    assert.strictEqual(isPlanPrelude(t), false, `不应判为纯计划前奏：${t}`);
    assert.strictEqual(requiredStableRounds(t), 3);
  }
  assert.strictEqual(requiredStableRounds('好'), 8);
});

test('Kimi 专属 stopSelectors 进入抓取脚本（新版停止键无 aria-label）', () => {
  const { ADAPTERS } = require('../src/adapters.js');
  const kimi = ADAPTERS.find((a) => a.id === 'kimi');
  assert.ok(kimi.stopSelectors.includes('.send-button-container.stop'));
  const s = buildScrapeScript(kimi, '复杂问题');
  assertCompiles(s);
  assert.ok(s.includes('"stopSelectors"'));
  assert.ok(s.includes('.send-button-container.stop'));
});

test('长回复不静默截断：抓取脚本无 8000 字硬截断，超限显式带 truncated 标记', () => {
  const s = buildScrapeScript(ADAPTER, 'q');
  assert.ok(!s.includes('slice(0, 8000)'), '不应再有 8000 字静默截断（曾丢长答案尾部）');
  assert.ok(s.includes('MAX_REPLY_CHARS'), '应保留超高分母防异常页面');
  assert.ok(s.includes('truncated'), '超限须显式带 truncated 标记供界面提示');
});

// ---------- 可点击选项：多家通用检测（2026-12-08） ----------
test('选项语境只在明确要求点选/确认时成立', () => {
  assert.strictEqual(isChoiceContext('我整理了两个方向，请选择以下方案：'), true);
  assert.strictEqual(isChoiceContext('你想走哪条路线？'), true);
  assert.strictEqual(isChoiceContext('点击下方选项继续。'), true);
  assert.strictEqual(isChoiceContext('技术选型应选择安全可控的路线。'), false);
  assert.strictEqual(isChoiceContext('方案 A 统建，方案 B 分散建设，各有优劣。'), false);
});

test('所有站点默认启用选项检测，MiniMax 配置最新回复流容器', () => {
  const { ADAPTERS } = require('../src/adapters.js');
  for (const adapter of ADAPTERS) {
    assert.notStrictEqual(adapter.detectChoices, false, `${adapter.id} 应默认启用`);
    const s = buildScrapeScript(adapter, 'q');
    assertCompiles(s);
    assert.ok(s.includes('"detectChoices":true'), `${adapter.id} 注入应启用检测`);
  }
  const minimax = ADAPTERS.find((a) => a.id === 'minimax');
  assert.ok(minimax.choiceContainerSelectors.includes('[data-testid="assistant-active-flow"]'));
});

test('选项检测脚本包含操作栏/资产/推荐区排除与历史消息隔离', () => {
  const s = buildScrapeScript(ADAPTER, 'q');
  assertCompiles(s);
  for (const token of [
    'message-actions',
    'message-feedback-actions',
    'deliver-assets-card',
    'file-display',
    'suggest-message',
    'assistant-message',
    'choiceMissingRounds',
  ]) {
    // choiceMissingRounds 属于 engine，不应出现在 core；其余 token 必须存在。
    if (token === 'choiceMissingRounds') continue;
    assert.ok(s.includes(token), `缺少选项防误报/隔离规则：${token}`);
  }
  assert.ok(s.includes('hasChoiceContext'));
  assert.ok(s.includes('out.length < 2'));
  assert.ok(s.includes('return { ok: true, pending: true, text: \'\', choices: choices }'));
  assert.ok(s.includes('choices: choices'));
});

test('detectChoices:false 可作为单站熔断开关', () => {
  const s = buildScrapeScript({ ...ADAPTER, detectChoices: false }, 'q');
  assertCompiles(s);
  assert.ok(s.includes('"detectChoices":false'));
});
