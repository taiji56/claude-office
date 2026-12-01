// Claude Code のフック（案件の開始・終了、社員の出勤・退勤、報告）を ~/.claude/settings.json に足す。
// Claude Office の画面がすぐに動くようになる（フックがなくても 3 秒ごとの読み直しで動く）。
// すでに足してあれば何もしない。書きかえる前に settings.json の控えを作る。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const port = Number(process.argv[2]) || 4519;
const file = path.join(os.homedir(), '.claude', 'settings.json');
const command = `curl -s -m 2 -X POST -H "content-type: application/json" --data-binary @- http://127.0.0.1:${port}/api/event >/dev/null 2>&1; exit 0`;
const EVENTS = ['SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop', 'Stop'];

let s = {};
if (fs.existsSync(file)) {
  try { s = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { console.error(`settings.json が読めません（JSON の形がこわれています）: ${e.message}`); process.exit(1); }
}
s.hooks = s.hooks || {};
let added = 0;
for (const ev of EVENTS) {
  const groups = s.hooks[ev] = s.hooks[ev] || [];
  if (groups.some(g => (g.hooks || []).some(h => String(h.command || '').includes(`:${port}/api/event`)))) continue;
  groups.push({ hooks: [{ type: 'command', command, timeout: 5 }] });
  added++;
}
if (!added) { console.log('フックはもう入っています'); process.exit(0); }
fs.mkdirSync(path.dirname(file), { recursive: true });
if (fs.existsSync(file)) {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  fs.copyFileSync(file, `${file}.bak-claude-office-${stamp}`);
}
fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
console.log(`フックを ${added} 個足しました（${file}）`);
