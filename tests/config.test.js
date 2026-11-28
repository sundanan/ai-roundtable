/**
 * 配置与口径一致性测试（Node 内置 test runner，零依赖，只读文件不依赖 Electron）。
 * 目的：把"文档/脚本与代码漂移"固化为会失败的断言——2026-11-26 全面审计发现
 * CDP 端口迁移只做了一半、README/SKILL 仍写 9 家、Node 版本口径三处不一，
 * 这类问题单测覆盖不到，只能靠一致性检查兜住。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// ---------- CDP 调试端口：9222 → 9223（避让 360 浏览器占用，2026-11 迁移） ----------
test('CDP 调试端口全仓一致为 9223（9222 已被本机 360 浏览器常驻占用）', () => {
  // 只查真实使用形态（启动参数/端口赋值/连接串），迁移说明文字里的"9222"不算
  const USAGE_RE = /(--remote-debugging-port=|PORT\s*=\s*|port:\s*|localhost:|127\.0\.0\.1:)9222\b/;
  const files = [
    'service.sh',
    'scripts/selector-check.js',
    'scripts/cdp-verify.js',
    'scripts/cdp-smoke.js',
    'scripts/cdp-shots.js',
    'README.md',
    'docs/交付说明.md',
  ];
  for (const f of files) {
    assert.ok(!USAGE_RE.test(read(f)), `${f} 仍以使用形态引用旧调试端口 9222`);
  }
  assert.ok(read('service.sh').includes('--remote-debugging-port=9223'), 'service.sh 应显式带 9223');
});

// ---------- 家数口径：全部 10 家，禁止"9 家/九答"回潮 ----------
test('适配器为 10 家且总结模型顺序与界面一致', () => {
  const { ADAPTERS } = require('../src/adapters.js');
  assert.strictEqual(ADAPTERS.length, 10, `适配器应为 10 家，实际 ${ADAPTERS.length}`);
  // 界面勾选/下拉顺序在 panels.js 的 SUM_MODEL_ALLOWED（渲染层脚本，不能 require，
  // 用源码正则提取数组字面量做一致性比对）
  const panelsSrc = read('src/renderer/js/panels.js');
  const m = panelsSrc.match(/const SUM_MODEL_ALLOWED = \[([^\]]+)\]/);
  assert.ok(m, 'panels.js 应定义 SUM_MODEL_ALLOWED');
  const uiOrder = m[1].split(',').map((s) => s.trim().replace(/['"]/g, '')).filter(Boolean);
  assert.deepStrictEqual(uiOrder, ADAPTERS.map((a) => a.id), '总结模型顺序须与适配器顺序一致');
});

test('用户可见文档不再出现"9 家/一问九答"旧口径（SKILL.md 例外：触发词保留）', () => {
  const checks = [
    ['README.md', /9 个 webview|9 家状态灯|9 家入口/],
    ['integrations/hermes-skill/SKILL.md', /固定问全部 9 家|已发给 9 家/],
  ];
  for (const [f, re] of checks) {
    assert.ok(!re.test(read(f)), `${f} 仍含旧家数口径：${re}`);
  }
});

// ---------- Node 版本口径：Electron 43 要求 >=22.12，禁止 18+ 回潮 ----------
test('Node 版本口径统一为 22.12+（engines/install.sh/文档）', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.ok(pkg.engines && pkg.engines.node >= '>=22', `package.json engines 应 >=22，实际 ${pkg.engines && pkg.engines.node}`);
  const install = read('install.sh');
  assert.ok(!/18\+/.test(install), 'install.sh 仍写 Node 18+');
  assert.ok(/-lt 22/.test(install), 'install.sh 应拦截主版本 <22');
  assert.ok(!/Node.js 18\+/.test(read('README.md')), 'README 仍写 Node.js 18+');
  assert.ok(!/Node.js 18\+/.test(read('docs/AI圆桌-使用说明书.md')), '使用说明书仍写 Node.js 18+');
});

// ---------- 打包元数据：描述含全部 10 家，禁止"一问九答"式元数据回潮 ----------
test('package.json 描述与桌面 Comment 覆盖全部 10 家（坑：安装器曾显示"一问九答"）', () => {
  const { ADAPTERS } = require('../src/adapters.js');
  const pkg = JSON.parse(read('package.json'));
  const names = ADAPTERS.map((a) => a.name);
  for (const n of names) {
    assert.ok(pkg.description.includes(n), `package.json description 缺家名：${n}`);
  }
  const comment = (((pkg.build || {}).linux || {}).desktop || {}).entry || {};
  assert.ok(
    Object.values(comment).some((v) => typeof v === 'string' && /10 家/.test(v)),
    'deb 桌面 Comment 应写 10 家'
  );
});
