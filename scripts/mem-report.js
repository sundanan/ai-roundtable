#!/usr/bin/env node
/**
 * AI 圆桌内存快照（P2，2026-11-26 审计建议9）：读 /proc 统计本应用全部 Electron 进程的
 * RSS/PSS，打印明细并追加写入 ~/ai-roundtable-mem.jsonl 供趋势跟踪。
 *
 * 为什么用 PSS：RSS 会把共享库/共享渲染内存按进程重复计算，10+ 进程合计虚高
 * （2026-11-26 实测同一时刻 RSS 2650MB / PSS 1987MB）；评估真实占用看 PSS。
 *
 * 用法：
 *   node scripts/mem-report.js                 # 打印 + 记录（label 默认 "manual"）
 *   node scripts/mem-report.js 启动后5分钟      # 带场景标签记录
 *   node scripts/mem-report.js --quiet         # 只记录不打印明细
 * 趋势查看：tail ~/ai-roundtable-mem.jsonl 或 jq 提取 pssMiB 画折线
 */
const fs = require('fs');
const path = require('path');

const LABEL = process.argv.slice(2).filter((a) => !a.startsWith('--')).join(' ') || 'manual';
const QUIET = process.argv.includes('--quiet');
const OUT = path.join(process.env.HOME || '/', 'ai-roundtable-mem.jsonl');

function readInt(file, re) {
  try {
    const m = fs.readFileSync(file, 'utf8').match(re);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

const rows = [];
for (const pid of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
  let cmd = '';
  try {
    cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
  } catch {
    continue; // 进程已退出
  }
  if (!cmd.includes('ai-roundtable') || !/electron/.test(cmd)) continue;
  const pss = readInt(`/proc/${pid}/smaps_rollup`, /^Pss:\s+(\d+)/m) / 1024; // kB → MiB
  const rss = readInt(`/proc/${pid}/smaps_rollup`, /^Rss:\s+(\d+)/m) / 1024;
  const type = (cmd.match(/--type=([^ ]+)/) || [])[1] || 'main';
  const site = (cmd.match(/renderer-client-id=(\d+)/) || [])[1];
  rows.push({ pid: Number(pid), type, site, rssMiB: Math.round(rss), pssMiB: Math.round(pss) });
}

const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
const snap = {
  ts: new Date().toISOString(),
  label: LABEL,
  processes: rows.length,
  renderers: rows.filter((r) => r.type === 'renderer').length,
  rssMiB: Math.round(sum('rssMiB')),
  pssMiB: Math.round(sum('pssMiB')),
  top: [...rows].sort((a, b) => b.pssMiB - a.pssMiB).slice(0, 5),
};

if (!QUIET) {
  console.log(`AI 圆桌内存快照（${snap.ts}，场景：${LABEL}）`);
  console.log(`  进程数 ${snap.processes}（renderer ${snap.renderers}）| RSS 合计 ${snap.rssMiB}MB | PSS 合计 ${snap.pssMiB}MB`);
  for (const r of snap.top) console.log(`  - ${r.type}${r.site ? '#' + r.site : ''} pid=${r.pid} RSS ${r.rssMiB}MB / PSS ${r.pssMiB}MB`);
}
if (!rows.length) {
  console.error('未发现 AI 圆桌 Electron 进程（应用未运行？）');
  process.exit(1);
}
fs.appendFileSync(OUT, JSON.stringify(snap) + '\n');
if (!QUIET) console.log(`已追加记录到 ${OUT}`);
