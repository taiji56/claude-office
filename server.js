// Claude Office — Claude Code の動きを「オフィス」として見せるローカルサーバー
// 依存パッケージなし（Node.js だけで動く）。起動: node server.js
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.CLAUDE_OFFICE_PORT || 4519);
const HOME = os.homedir();
const CLAUDE_DIR = path.join(HOME, '.claude');
const SESSIONS_DIR = path.join(CLAUDE_DIR, 'sessions');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const DESKTOP_DATA = path.join(LOCALAPPDATA, 'Claude-Data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DEPT_FILE = path.join(__dirname, 'departments.json');
const ROLES_FILE = path.join(__dirname, 'roles.json');
const LOCAL_FILE = path.join(__dirname, 'local.json'); // この PC 専用の設定（Git に入れない）。roles.json を上書きする
const DATA_DIR = path.join(__dirname, 'data');
const READ_FILE = path.join(DATA_DIR, 'reports-read.json');
const OFFICE_CHAT_DIR = path.join(DATA_DIR, 'office-chat'); // 秘書・社員と話すときの作業場所
const isOfficeChat = cwd => !!cwd && path.normalize(cwd).toLowerCase().startsWith(OFFICE_CHAT_DIR.toLowerCase());
const VOICEVOX = { host: '127.0.0.1', port: 50021, speaker: 3, speed: 1.3 };

// 何秒以内に記録が書かれていたら「手を動かしている」とみなすか
const ACTIVE_SEC = 60;
const SUMMARY_WAIT_SEC = 30; // ターンが終わってから、アプリが「指示待ちかどうか」のまとめを書くまで待つ秒数
// 部屋に表示する範囲（最後の動きからこれ以内のセッション）
const SHOW_SESSION_MIN = 30;
// 終わったサブエージェントを「完了」として残しておく時間
const DONE_SHOW_MIN = 5;
// 終わっていないのに記録が止まったサブエージェントを「応答なし」とみなすまで
const STALE_SUB_MIN = 30;

// ---------- 小さな道具 ----------
const statCache = new Map();
function safeStat(p) { try { return fs.statSync(p); } catch { return null; } }
function readJsonCached(p) {
  const st = safeStat(p);
  if (!st) return null;
  const c = statCache.get(p);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.data;
  let data = null;
  try { data = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { data = null; }
  statCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, data });
  return data;
}
function listDir(p) { try { return fs.readdirSync(p); } catch { return []; } }

// 大きな jsonl の末尾だけ読む
const tailCache = new Map();
function readTailLines(file, bytes = 128 * 1024) {
  const st = safeStat(file);
  if (!st) return [];
  const ck = file + ':' + bytes;
  const c = tailCache.get(ck);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.lines;
  let lines = [];
  try {
    const fd = fs.openSync(file, 'r');
    const start = Math.max(0, st.size - bytes);
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    const text = buf.toString('utf8');
    const parts = text.split('\n');
    if (start > 0) parts.shift(); // 途中から読んだ最初の行は捨てる
    for (const l of parts) {
      if (!l.trim()) continue;
      try { lines.push(JSON.parse(l)); } catch { /* 書きかけの行 */ }
    }
  } catch { lines = []; }
  tailCache.set(ck, { mtimeMs: st.mtimeMs, size: st.size, lines });
  return lines;
}
function readHeadLines(file, maxLines = 30) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    return buf.toString('utf8', 0, n).split('\n').slice(0, maxLines).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
function isAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function short(s, n = 60) { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

// ---------- 何をしているか（最後のツール） ----------
const TOOL_JA = {
  Bash: 'コマンド実行', PowerShell: 'コマンド実行', Read: '資料を読んでいる', Edit: 'ファイルを編集',
  Write: 'ファイルを作成', Grep: '探しもの', Glob: '探しもの', Agent: '部下に依頼', Task: '部下に依頼',
  WebSearch: 'ネットで調べもの', WebFetch: 'ページを読んでいる', Skill: 'スキルを使用', TodoWrite: '予定を整理',
  NotebookEdit: 'ノートを編集', SendMessage: '連絡中', ToolSearch: '道具を準備', SubagentHandback: '報告を提出',
};
function describeTool(name, input = {}) {
  let verb = TOOL_JA[name];
  if (!verb && name.startsWith('mcp__')) {
    const parts = name.split('__');
    const server = parts[1] || '';
    const tool = parts.slice(2).join('__');
    const friendly = /^[0-9a-f-]{20,}$/.test(server) ? '' : server;
    if (tool.includes('update_plan')) verb = 'やることリストを更新';
    else if (tool.includes('wrap_up')) verb = '報告をまとめ中';
    else if (server.includes('Browser') || server.includes('chrome')) verb = 'ブラウザを操作';
    else if (tool.startsWith('notion')) verb = 'Notion を操作';
    else verb = `外部ツール ${friendly ? friendly + ' ' : ''}${tool}`.trim();
  }
  if (!verb) verb = name;
  const detail = input.description || input.action_summary || input.skill || input.query || input.pattern ||
    (input.file_path ? path.basename(String(input.file_path)) : '') || input.command || input.prompt || input.url || '';
  return { tool: name, verb, detail: short(detail, 70) };
}
function lastActivity(lines) {
  let ts = null, act = null, prompt = null, title = null, cwd = null, ended = false, lastUuid = null, lastTools = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const o = lines[i];
    if (!lastUuid && o.type === 'assistant' && o.uuid) {
      lastUuid = o.uuid;
      lastTools = Array.isArray(o.message?.content) ? o.message.content.filter(c => c.type === 'tool_use') : [];
    }
    if (!cwd && o.cwd) cwd = o.cwd;
    if (!title && o.type === 'custom-title' && o.customTitle) title = o.customTitle;
    if (!prompt && o.type === 'last-prompt' && o.lastPrompt) prompt = o.lastPrompt;
    if (!ts && o.timestamp) ts = Date.parse(o.timestamp);
    if (!act && o.type === 'assistant' && o.message && Array.isArray(o.message.content)) {
      const tools = o.message.content.filter(c => c.type === 'tool_use');
      if (tools.length) act = describeTool(tools[tools.length - 1].name, tools[tools.length - 1].input);
      else if (o.message.stop_reason === 'end_turn') { act = { tool: null, verb: '報告を終えた', detail: '' }; ended = true; }
    }
    if (act && ts && cwd && title !== null && prompt !== null) break;
  }
  return { ts, act, prompt, title, cwd, ended, lastUuid, lastTools };
}

// 「総司令官の指示待ち」の中身。Claude アプリで黄色い丸が付く状態
// - 質問・許可の確認・プランの承認を出して止まっている（~/.claude/sessions の status が waiting）
// - ターンは終わったが、アプリのまとめが blocked（人の返事がないと進めない）
function waitingInfo(lp, la, ds) {
  if (lp && lp.status === 'waiting') {
    const tools = la.lastTools || [];
    const ask = tools.find(c => c.name === 'AskUserQuestion');
    if (ask) {
      const q = (ask.input?.questions || [])[0];
      return { kind: 'question', label: '質問への答えを待っている', text: short(q?.question || '', 120) };
    }
    if (tools.some(c => c.name === 'ExitPlanMode')) return { kind: 'plan', label: '作戦（プラン）の承認を待っている', text: '' };
    const offer = tools.find(c => /start_session$/.test(c.name || ''));
    if (offer) return { kind: 'offer', label: '新しいセッションにするか、答えを待っている', text: short(offer.input?.title || '', 80) };
    const t = tools[tools.length - 1];
    if (t) { const d = describeTool(t.name, t.input); return { kind: 'permission', label: '道具を使う許可を待っている', text: short(`${d.verb} ${d.detail}`.trim(), 120) }; }
    return { kind: 'other', label: '総司令官の操作を待っている', text: typeof lp.waitingFor === 'string' ? short(lp.waitingFor, 80) : '' };
  }
  const ts = ds?.turnSummary;
  if (lp && ts && ts.category === 'blocked' && ts.uuid && ts.uuid === la.lastUuid && !ds.isArchived) {
    return { kind: 'blocked', label: '返事がないと先へ進めない', text: short(ts.need || ts.detail || '', 120) };
  }
  return null;
}

// ---------- クエスト（やることリスト → ダンジョンのモンスター） ----------
// セッションの中の「やることリスト」を、最後の状態に組み立て直す。
// 使う道具: Claude アプリのタスク一覧（mcp__ccd_turn__update_plan）、TodoWrite、TaskCreate / TaskUpdate
function questOf(lines) {
  let items = null, src = null;
  const norm = x => ({ title: short(x.content || x.subject || x.title || x.activeForm || '', 60), status: x.status === 'completed' ? 'done' : x.status === 'in_progress' ? 'doing' : 'todo' });
  for (const o of lines) {
    if (o.type !== 'assistant' || !o.message || !Array.isArray(o.message.content)) continue;
    for (const c of o.message.content) {
      if (c.type !== 'tool_use') continue;
      const n = c.name || '', inp = c.input || {};
      if (n.endsWith('update_plan')) {
        if (Array.isArray(inp.items)) { items = inp.items.map(norm); src = 'plan'; continue; }
        if (!items) continue;
        if (inp.advance) {
          const i = items.findIndex(x => x.status === 'doing');
          if (i >= 0) items[i].status = 'done';
          const j = items.findIndex(x => x.status === 'todo');
          if (j >= 0) items[j].status = 'doing';
        }
        for (const d of inp.done || []) if (items[d - 1]) items[d - 1].status = 'done';
        if (inp.start && items[inp.start - 1]) { items.forEach(x => { if (x.status === 'doing') x.status = 'todo'; }); items[inp.start - 1].status = 'doing'; }
      } else if (n === 'TodoWrite' && Array.isArray(inp.todos)) { items = inp.todos.map(norm); src = 'todo'; }
      else if (n === 'TaskCreate') { if (src !== 'task') { items = []; src = 'task'; } items.push({ ...norm(inp), id: String(items.length + 1) }); }
      else if (n === 'TaskUpdate' && src === 'task') {
        const it = items.find(x => x.id === String(inp.taskId));
        if (it && inp.status) it.status = inp.status === 'completed' ? 'done' : inp.status === 'in_progress' ? 'doing' : inp.status === 'deleted' ? 'gone' : 'todo';
      }
    }
  }
  if (!items) return null;
  items = items.filter(x => x.status !== 'gone' && x.title);
  return items.length ? items.map(({ title, status }) => ({ title, status })) : null;
}
// 会話記録の末尾 1.5MB から、やることリストの道具を使った行だけを読む（全部の行を読むと遅いので）
const questCache = new Map();
const QUEST_RE = /"name":"(?:mcp__ccd_turn__update_plan|TodoWrite|TaskCreate|TaskUpdate)"/;
function questOfFile(file) {
  const st = safeStat(file);
  if (!st) return null;
  const c = questCache.get(file);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.quest;
  const lines = [];
  try {
    const bytes = 1536 * 1024, start = Math.max(0, st.size - bytes);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    for (const l of buf.toString('utf8').split('\n')) {
      if (!QUEST_RE.test(l)) continue;
      try { lines.push(JSON.parse(l)); } catch { /* 途中の行 */ }
    }
  } catch { /* 読めない */ }
  const quest = questOf(lines);
  questCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, quest });
  return quest;
}
function firstTs(lines) { for (const o of lines) if (o.timestamp) return Date.parse(o.timestamp); return null; }

// ---------- 部署 ----------
function loadDepts() {
  const d = readJsonCached(DEPT_FILE) || {};
  return { departments: d.departments || [{ id: 'office', name: 'オフィス', icon: '🏢', color: '#999', match: [] }], agentColors: d.agentColors || {}, agentChars: d.agentChars || [] };
}
function pickDept(depts, ...texts) {
  const hay = texts.filter(Boolean).join(' \n ').toLowerCase();
  for (const d of depts) {
    if ((d.match || []).some(m => m && hay.includes(String(m).toLowerCase()))) return d.id;
  }
  return null;
}

// ---------- 裏で動いているコマンド（プロセスの親子関係から調べる） ----------
// 会話を終えたあとも、Claude Code が裏で動かしたコマンド（動画の書き出しの見張りなど）が残っていることがある。
// Claude Code のプロセスの子どもにシェルがいれば「裏で作業中」とみなす。
const { execFile } = require('child_process');
const PROCS = { byParent: new Map(), byPid: new Map(), at: 0, busy: false };
function refreshProcs() {
  if (PROCS.busy || process.platform !== 'win32') return;
  PROCS.busy = true;
  const cmd = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{n="Start";e={[DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds()}} | ConvertTo-Json -Compress';
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 30000 }, (err, out) => {
    PROCS.busy = false;
    if (err) return;
    try {
      const list = JSON.parse(out);
      const m = new Map(), byPid = new Map();
      for (const p of Array.isArray(list) ? list : [list]) {
        byPid.set(p.ProcessId, p);
        if (!m.has(p.ParentProcessId)) m.set(p.ParentProcessId, []);
        m.get(p.ParentProcessId).push(p);
      }
      PROCS.byParent = m; PROCS.byPid = byPid; PROCS.at = Date.now();
    } catch { /* 次の回にもう一度 */ }
  });
}
setInterval(refreshProcs, 15000); refreshProcs();
const SHELL = /^(bash|sh|powershell|pwsh|cmd)\.exe$/i;
// Claude Code の PowerShell ツールは、コマンドの安全確認（構文チェック）用の pwsh を
// セッションのあいだずっと常駐させる。これは仕事ではないので「裏で動いているコマンド」に数えない
function isHelperShell(c) {
  const m = c.match(/-EncodedCommand\s+"?([A-Za-z0-9+/=]+)/i);
  if (!m) return false;
  let body = '';
  try { body = Buffer.from(m[1], 'base64').toString('utf16le'); } catch { return false; }
  return /\$parseScript|Write-Result/.test(body);
}
// MCP の部品（Claude Code が起動したサーバー）は、名前に mcp が入っていなくても仕事ではない。
// 登録されている MCP の起動コマンドを集めて、子プロセスのコマンドラインと照らし合わせる。
const MCP_CMDS = { at: 0, base: [], byCwd: new Map() };
const normCmd = s => String(s || '').replace(/\\/g, '/').replace(/"/g, '').toLowerCase();
function mcpEntries(servers) {
  const out = [];
  for (const v of Object.values(servers || {})) {
    if (!v || typeof v !== 'object' || !v.command) continue; // http などの外部の MCP は子プロセスにならない
    const exe = path.basename(normCmd(v.command)).replace(/\.(exe|cmd|bat|ps1)$/, '');
    const args = (Array.isArray(v.args) ? v.args : []).map(normCmd).filter(a => a && !a.startsWith('-') && !/^\/[a-z]$/.test(a));
    out.push({ exe, full: normCmd(v.command), args });
  }
  return out;
}
function mcpFromFile(file, pick) {
  try { return mcpEntries(pick(JSON.parse(fs.readFileSync(file, 'utf8')))); } catch { return []; }
}
function walkMcpJson(dir, depth, out) {
  if (depth < 0) return;
  for (const name of listDir(dir)) {
    const p = path.join(dir, name);
    if (name === '.mcp.json') out.push(...mcpFromFile(p, j => j.mcpServers || j));
    else if (name === 'plugin.json') out.push(...mcpFromFile(p, j => j.mcpServers));
    else if (!name.includes('.') || name === '.claude-plugin') { const st = safeStat(p); if (st && st.isDirectory()) walkMcpJson(p, depth - 1, out); }
  }
}
function mcpBase() {
  if (Date.now() - MCP_CMDS.at < 60e3) return MCP_CMDS.base;
  const out = [];
  // ~/.claude.json（全体とプロジェクトごと）
  out.push(...mcpFromFile(path.join(HOME, '.claude.json'), j => {
    const all = { ...(j.mcpServers || {}) };
    for (const [k, v] of Object.entries(j.projects || {})) for (const [n, s] of Object.entries(v.mcpServers || {})) all[k + ':' + n] = s;
    return all;
  }));
  // Claude デスクトップアプリの設定
  if (process.env.APPDATA) out.push(...mcpFromFile(path.join(process.env.APPDATA, 'Claude', 'claude_desktop_config.json'), j => j.mcpServers));
  // プラグインの MCP（入れたプラグインは plugins/cache の下）
  walkMcpJson(path.join(CLAUDE_DIR, 'plugins', 'cache'), 5, out);
  MCP_CMDS.base = out; MCP_CMDS.at = Date.now(); MCP_CMDS.byCwd.clear();
  return out;
}
function mcpCommands(cwd, parentCmd) {
  const base = mcpBase();
  const key = (cwd || '') + '|' + (parentCmd || '').length;
  if (MCP_CMDS.byCwd.has(key)) return MCP_CMDS.byCwd.get(key);
  const out = [...base];
  if (cwd) out.push(...mcpFromFile(path.join(cwd, '.mcp.json'), j => j.mcpServers || j));
  // デスクトップアプリなどが --mcp-config で渡した MCP（JSON そのもの、またはファイルの場所）
  const re = /--mcp-config(?:=|\s+)("(?:[^"\\]|\\.)*"|\S+)/g;
  let m;
  while ((m = re.exec(parentCmd || ''))) {
    let v = m[1].replace(/^"|"$/g, '').replace(/\\"/g, '"');
    try { out.push(...mcpEntries((JSON.parse(v).mcpServers) || {})); continue; } catch { /* ファイルの場所 */ }
    out.push(...mcpFromFile(v, j => j.mcpServers || j));
  }
  MCP_CMDS.byCwd.set(key, out);
  return out;
}
function isMcpProcess(cmdline, mcps) {
  const c = normCmd(cmdline);
  return mcps.some(e => {
    if (!e.exe) return false;
    if (e.full.includes('/') ? !c.includes(e.full.replace(/\.(exe)$/, '')) && !c.includes(e.exe) : !c.includes(e.exe)) return false;
    return e.args.every(a => c.includes(a));
  });
}
// Claude Code が Bash / PowerShell ツールでコマンドを走らせるときに付ける目印。
// 目印のないシェル（MCP の部品やフックなど、Claude Code が自分で起動したもの）は仕事として数えない
const TOOL_SHELL = /__CLAUDE_MARK_PATH|__claude_|CLAUDE_CODE_SHELL_LAUNCHER_SCRIPT|eval '/;
function backgroundShells(pid, cwd) {
  const out = [];
  const parentCmd = PROCS.byPid.get(pid)?.CommandLine || '';
  let mcps = null;
  for (const p of PROCS.byParent.get(pid) || []) {
    if (!SHELL.test(p.Name || '')) continue;
    const c = String(p.CommandLine || '');
    if (/mcp|uvx|hooks[\\/]tts|speak-hook/i.test(c)) continue;
    if (isHelperShell(c)) continue;
    if (isMcpProcess(c, mcps || (mcps = mcpCommands(cwd, parentCmd)))) continue;
    if (!TOOL_SHELL.test(c)) continue;
    const m = c.match(/eval '((?:[^']|'\'')*)'/);
    const body = (m ? m[1] : '').replace(/'\''/g, "'").replace(/\\"/g, '"').replace(/\s+/g, ' ').trim();
    out.push({ pid: p.ProcessId, command: body, start: Number(p.Start) || 0 });
  }
  return out;
}
function describeBg(cmds) {
  const c = cmds.map(x => x.command).join(' ; ');
  let what = 'コマンドを実行中';
  if (/render|書き出し|vid\.py|remotion|ffmpeg/i.test(c)) what = /until|sleep|tail/.test(c) ? '動画の書き出しを見張っている' : '動画を書き出している';
  else if (/until|while .*sleep/.test(c)) what = '作業が終わるのを見張っている';
  const folder = (c.match(/videos[\/]+([\w.-]+)/) || [])[1];
  const oldest = Math.min(...cmds.map(x => x.start || Date.now()));
  const hours = (Date.now() - oldest) / 3600e3;
  // 何時間も動きっぱなしの見張りは、終わる条件を満たせずに止まっていることが多い
  if (hours >= 3) return { verb: `裏のコマンドが${Math.floor(hours)}時間動きっぱなし（止まっているかも）`, detail: folder || short(c, 50), stale: true };
  return { verb: '裏で' + what, detail: folder ? folder : short(c, 50) };
}

// ---------- 役職と席 ----------
const expandHome = p => typeof p === 'string' && /^~(?=$|[\\/])/.test(p) ? path.join(HOME, p.slice(1)) : p;
function loadRoles() {
  const r = { ...(readJsonCached(ROLES_FILE) || {}), ...(readJsonCached(LOCAL_FILE) || {}) };
  r.workplaces = (r.workplaces || [{ id: 'docs', name: 'ドキュメント', default: true, cwd: '~/Documents', permission: 'auto', hint: 'ふだんの仕事' }]).map(w => ({ ...w, cwd: expandHome(w.cwd) }));
  if (r.punkRecords) r.punkRecords = { ...r.punkRecords, vault: expandHome(r.punkRecords.vault) };
  return {
    maxTables: r.maxTables || 5, tableIdleMin: r.tableIdleMin || 10, reportDays: r.reportDays || 3,
    directorNames: r.directorNames || ['ディレクター'], secretaryName: r.secretaryName || '秘書', ceoName: r.ceoName || '社長',
    roles: (r.roles || [{ id: 'helper', name: 'なんでも係', char: 'helper', default: true, staff: [] }]).map(x => ({ ...x, staff: x.staff || [], agents: (x.staff || []).map(m => m.agent) })),
    punk: r.punkRecords || {}, workplaces: r.workplaces || [], chat: r.chat || {},
    barkeep: r.barkeep || null,
  };
}
function roleOf(roles, agentType) {
  const t = String(agentType || '').toLowerCase();
  for (const r of roles) if ((r.agents || []).some(a => a.toLowerCase() === t)) return r;
  for (const r of roles) if ((r.match || []).some(m => t.includes(String(m).toLowerCase()))) return r;
  return roles.find(r => r.default) || roles[roles.length - 1];
}
function hashStr(s) { let h = 0; for (const c of String(s)) h = (h * 31 + c.codePointAt(0)) >>> 0; return h; }
// 席の割り当ては、サーバーが動いている間だけ覚えておく（社員は実行中のプロセスなので、ファイルには残さない）
const TABLE_SINCE = new Map(); // sessionId -> テーブルについた時刻

// ---------- 報告書 ----------
const LOOKS_FILE = path.join(DATA_DIR, 'looks.json');
function readReadState() { try { return JSON.parse(fs.readFileSync(READ_FILE, 'utf8')); } catch { return null; } }
function writeReadState(o) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(READ_FILE, JSON.stringify(o, null, 1)); }
function lastReport(lines) {
  // 最後の返事（ツールを呼ばずに終わった返事）の文章を取り出す
  for (let i = lines.length - 1; i >= 0; i--) {
    const o = lines[i];
    if (o.type !== 'assistant' || !o.message || !Array.isArray(o.message.content)) continue;
    if (o.message.content.some(c => c.type === 'tool_use')) return null; // 途中で止まっている
    const text = o.message.content.filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
    if (!text) continue;
    return { text, ts: Date.parse(o.timestamp) || 0 };
  }
  return null;
}

// ---------- デスクトップアプリのセッション情報 ----------
function desktopDirs() {
  // Claude-Data/<account>/claude-code-sessions/<org>/<user>/
  const out = [];
  for (const acc of listDir(DESKTOP_DATA)) {
    const base = path.join(DESKTOP_DATA, acc, 'claude-code-sessions');
    for (const a of listDir(base)) for (const b of listDir(path.join(base, a))) {
      const p = path.join(base, a, b);
      if (safeStat(p)?.isDirectory()) out.push(p);
    }
  }
  return out;
}
// デスクトップのセッション情報は 1 つ 1MB 近くあり、開いているあいだ何度も書きかわる。
// 毎回読み直すと遅いので、10 秒に 1 回だけ読む
let DESKTOP_CACHE = { at: 0, data: null };
function loadDesktopSessions() {
  if (DESKTOP_CACHE.data && Date.now() - DESKTOP_CACHE.at < 10000) return DESKTOP_CACHE.data;
  DESKTOP_CACHE = { at: Date.now(), data: loadDesktopSessionsNow() };
  return DESKTOP_CACHE.data;
}
function loadDesktopSessionsNow() {
  const byCli = new Map();
  const all = [];
  for (const dir of desktopDirs()) {
    for (const f of listDir(dir)) {
      if (!/^local_.*\.json$/.test(f)) continue;
      const o = readJsonCached(path.join(dir, f));
      if (!o) continue;
      const s = {
        desktopId: o.sessionId, cliSessionId: o.cliSessionId, title: o.title, cwd: o.cwd,
        createdAt: o.createdAt, lastActivityAt: o.lastActivityAt, isArchived: !!o.isArchived,
        scheduledTaskId: o.scheduledTaskId || null, model: o.model, lastFocusedAt: o.lastFocusedAt || 0,
        // ターンの終わりにアプリが付けるまとめ（completed / review_ready / blocked）。blocked は「人の返事がないと進めない」
        turnSummary: o.postTurnSummary ? { category: o.postTurnSummary.status_category || '', uuid: o.postTurnSummary.summarizes_uuid || '',
          need: o.postTurnSummary.needs_action || '', detail: o.postTurnSummary.status_detail || '' } : null,
      };
      all.push(s);
      if (s.cliSessionId) byCli.set(s.cliSessionId, s);
    }
  }
  return { byCli, all };
}
function loadScheduledTasks() {
  const tasks = [];
  for (const dir of desktopDirs()) {
    const o = readJsonCached(path.join(dir, 'scheduled-tasks.json'));
    for (const t of (o && o.scheduledTasks) || []) tasks.push(t);
  }
  return tasks;
}

// ---------- cron ----------
function expandField(f, min, max) {
  const set = new Set();
  for (const part of String(f).split(',')) {
    let [range, step] = part.split('/');
    step = step ? Number(step) : 1;
    let lo = min, hi = max;
    if (range !== '*') {
      const [a, b] = range.split('-');
      lo = Number(a); hi = b !== undefined ? Number(b) : (step > 1 ? max : lo);
    }
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return set;
}
function cronOccurrences(expr, from, to) {
  const f = String(expr || '').trim().split(/\s+/);
  if (f.length !== 5) return [];
  const mins = [...expandField(f[0], 0, 59)].sort((a, b) => a - b);
  const hours = [...expandField(f[1], 0, 23)].sort((a, b) => a - b);
  const dom = expandField(f[2], 1, 31), mon = expandField(f[3], 1, 12);
  const dow = expandField(f[4], 0, 7); if (dow.has(7)) dow.add(0);
  const domStar = f[2] === '*', dowStar = f[4] === '*';
  const out = [];
  const d = new Date(from); d.setHours(0, 0, 0, 0);
  while (d < to) {
    const domOk = dom.has(d.getDate()), dowOk = dow.has(d.getDay());
    const dayOk = mon.has(d.getMonth() + 1) && ((domStar || dowStar) ? (domOk && dowOk) : (domOk || dowOk));
    if (dayOk) for (const h of hours) for (const m of mins) {
      const t = new Date(d); t.setHours(h, m, 0, 0);
      if (t >= from && t < to) out.push(t.getTime());
    }
    d.setDate(d.getDate() + 1);
  }
  return out;
}

// ---------- 全体の様子をまとめる ----------
function buildState() {
  const now = Date.now();
  const { departments, agentColors, agentChars } = loadDepts();
  const desktop = loadDesktopSessions();
  const caseBySid = typeof cases !== 'undefined' ? cases.bySid() : new Map();

  // 1. 今開いている Claude Code のプロセス
  const live = new Map();
  for (const f of listDir(SESSIONS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const o = readJsonCached(path.join(SESSIONS_DIR, f));
    if (!o || !o.sessionId || !o.pid) continue;
    if (!isAlive(o.pid)) continue;
    live.set(o.sessionId, o);
  }

  // 2. 会話記録ファイルの場所（セッション ID → ファイル）
  const transcripts = new Map();
  for (const proj of listDir(PROJECTS_DIR)) {
    const pdir = path.join(PROJECTS_DIR, proj);
    for (const f of listDir(pdir)) {
      if (!f.endsWith('.jsonl')) continue;
      const sid = f.slice(0, -6);
      const st = safeStat(path.join(pdir, f));
      if (!st) continue;
      transcripts.set(sid, { file: path.join(pdir, f), dir: path.join(pdir, sid), mtime: st.mtimeMs });
    }
  }

  // 3. 表示するセッションを選ぶ
  const showIds = new Set(live.keys());
  for (const [sid, t] of transcripts) if (now - t.mtime < SHOW_SESSION_MIN * 60e3) showIds.add(sid);
  // サブエージェントがまだ動いているセッションも出す
  for (const [sid, t] of transcripts) {
    if (showIds.has(sid)) continue;
    if (now - t.mtime > 6 * 3600e3) continue; // 6 時間以上動きのない会話は調べない（全部のフォルダを見ると遅い）
    const sdir = path.join(t.dir, 'subagents');
    for (const f of listDir(sdir)) {
      if (!f.endsWith('.jsonl')) continue;
      const st = safeStat(path.join(sdir, f));
      if (st && now - st.mtimeMs < STALE_SUB_MIN * 60e3) { showIds.add(sid); break; }
    }
  }

  const sessions = [];
  for (const sid of showIds) {
    const t = transcripts.get(sid);
    const lp = live.get(sid);
    const ds = desktop.byCli.get(sid);
    const lines = t ? readTailLines(t.file) : [];
    const la = lastActivity(lines);
    const quest = t ? questOfFile(t.file) : null;
    let firstPrompt = null;
    if (!ds?.title && !lp?.name && !la.title && t) {
      const head = readHeadLines(t.file);
      const u = head.find(o => o.type === 'user' && o.message && typeof o.message.content === 'string');
      if (u) firstPrompt = u.message.content;
    }
    const cs = caseBySid.get(sid);
    const title = ds?.title || lp?.name || la.title || cs?.title || short(la.prompt || firstPrompt || '名前のないセッション', 40);
    const cwd = lp?.cwd || ds?.cwd || la.cwd || '';
    if (isOfficeChat(cwd)) continue; // 画面から秘書や社員と話した記録は、案件ではない
    const lastTs = Math.max(t?.mtime || 0, lp?.updatedAt || 0);
    let state;
    const waiting = waitingInfo(lp, la, ds);
    if (lp && lp.status === 'busy') state = 'working';
    else if (waiting) state = 'waiting';
    else if (t && now - t.mtime < ACTIVE_SEC * 1000 && !la.ended) state = 'working';
    // ターンが終わった直後で、アプリのまとめ（指示待ちかどうか）がまだ書かれていない → 少しのあいだ終わりにしない
    else if (lp && ds && la.ended && la.lastUuid && ds.turnSummary?.uuid !== la.lastUuid && now - t.mtime < SUMMARY_WAIT_SEC * 1000) state = 'working';
    else if (lp) state = 'idle';
    else state = 'away';

    // 会話は止まっていても、裏でコマンドが動いているか
    const bg = lp && state !== 'working' ? backgroundShells(lp.pid, cwd) : [];
    const bgShell = bg.length ? { count: bg.length, activity: describeBg(bg) } : null;

    // サブエージェント
    const subs = [];
    if (t) {
      const sdir = path.join(t.dir, 'subagents');
      for (const f of listDir(sdir)) {
        if (!f.endsWith('.meta.json')) continue;
        const id = f.replace(/^agent-/, '').replace(/\.meta\.json$/, '');
        const meta = readJsonCached(path.join(sdir, f)) || {};
        const jf = path.join(sdir, `agent-${id}.jsonl`);
        const st = safeStat(jf);
        const mtime = st ? st.mtimeMs : 0;
        const ageMin = (now - mtime) / 60e3;
        let sstate;
        if (meta.finished) { if (ageMin > DONE_SHOW_MIN) continue; sstate = 'done'; }
        else if (ageMin > STALE_SUB_MIN) continue; // 止まったまま放置されたもの
        else if (now - mtime < ACTIVE_SEC * 1000) sstate = 'working';
        else sstate = 'thinking';
        const sl = lastActivity(readTailLines(jf, 48 * 1024));
        const agentType = meta.agentType || 'subagent';
        subs.push({
          id, agentType, description: meta.description || '', state: sstate,
          background: meta.requestShape === 'background', depth: meta.spawnDepth || 1,
          activity: sl.act, lastTs: mtime, startTs: st ? (st.birthtimeMs || st.ctimeMs) : mtime, model: meta.model || meta.pickedEffortModel || '',
          color: agentColors[agentType] || null,
          dept: pickDept(departments, agentType, meta.description),
        });
      }
    }
    if (state === 'away' && !subs.some(s => s.state !== 'done')) {
      // 退勤済みで部下もいない → 最近の動きがある間だけ「離席」として出す
      if (now - lastTs > SHOW_SESSION_MIN * 60e3) continue;
    }
    const dept = pickDept(departments, cwd, title, ds?.scheduledTaskId) || departments[departments.length - 1].id;
    for (const s of subs) if (!s.dept || s.dept === departments[departments.length - 1].id) s.dept = dept;
    sessions.push({
      id: sid, desktopId: ds?.desktopId || lp?.hostSessionId || null, title, cwd,
      folder: cwd ? path.basename(cwd) : '', state, waiting, liveStatus: lp?.status || null,
      entrypoint: lp?.entrypoint || null, scheduledTaskId: ds?.scheduledTaskId || null,
      activity: la.act, lastTs, dept, subagents: subs, live: !!lp, ended: la.ended, bgShell,
      quest, startTs: ds?.createdAt || firstTs(readHeadLines(t ? t.file : '', 5)) || lastTs,
    });
  }
  sessions.sort((a, b) => b.lastTs - a.lastTs);

  // 4. スケジュール表
  const tasks = loadScheduledTasks();
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
  const from = new Date(dayStart.getTime() - 1 * 86400e3);
  const to = new Date(dayStart.getTime() + 7 * 86400e3);
  const busyIds = new Set(sessions.filter(s => s.state === 'working' || s.subagents.some(x => x.state !== 'done')).map(s => s.id));
  const runNow = new Set((typeof cases !== 'undefined' ? cases.list() : []).filter(c => c.taskId && c.running).map(c => c.taskId));
  const schedule = tasks.map(t => ({
    id: t.id, title: t.displayName || t.id, cron: t.cronExpression, enabled: t.enabled !== false, runningNow: runNow.has(t.id),
    lastRunAt: t.lastRunAt ? Date.parse(t.lastRunAt) : null,
    planned: t.enabled === false ? [] : cronOccurrences(t.cronExpression, from, to),
    dept: pickDept(departments, t.id, t.displayName, t.cwd) || departments[departments.length - 1].id,
    runs: desktop.all.filter(s => s.scheduledTaskId === t.id && s.createdAt >= from.getTime())
      .map(s => ({ start: s.createdAt, end: s.lastActivityAt || s.createdAt, running: busyIds.has(s.cliSessionId), title: s.title })),
  }));

  const office = buildOffice(now, sessions, transcripts, desktop, live);
  // 頼んだばかりで、まだテーブルについていない案件（ディレクターが向かっている）
  const tableIds = new Set(office.tables.map(t => t.sid));
  const all = typeof cases !== 'undefined' ? cases.list() : [];
  const pendingCases = all.filter(c => c.running && !tableIds.has(c.sid)).map(c => ({ id: c.id, title: c.title, workplaceName: c.workplaceName, startedAt: c.startedAt }));
  const failedCases = all.filter(c => c.error && now - c.endedAt < 3600e3).map(c => ({ id: c.id, title: c.title, error: c.error }));
  return { now, departments, agentChars, sessions, schedule, ...office, pendingCases, failedCases };
}

// ---------- 席・テーブル・報告書をまとめる ----------
const DIRECTOR_NAME = new Map(); // sessionId -> 名前（サーバーが動いている間）
function sessionTitle(sid, lines, desktop, live) {
  const ds = desktop.byCli.get(sid), lp = live.get(sid), la = lastActivity(lines);
  return ds?.title || lp?.name || la.title || short(la.prompt || '名前のない案件', 40);
}
function buildOffice(now, sessions, transcripts, desktop, live) {
  const R = loadRoles();
  const isAct = s => s === 'working' || s === 'thinking';

  // 1. 会議室のテーブル（進行中の案件）
  // 社長の返事待ち（作業が終わって待機しているだけ）の案件は会議室から出し、報告をトレイに置く
  // 総司令官の返事を待っている案件（質問中・blocked）は、ダンジョンを閉じずに「指示待ち」で残す（冒険の書にはまだしない）
  const cands = sessions.filter(s => s.state === 'working' || s.state === 'waiting' || s.bgShell || s.subagents.some(a => isAct(a.state)));
  for (const s of cands) if (!TABLE_SINCE.has(s.id)) TABLE_SINCE.set(s.id, now);
  for (const id of [...TABLE_SINCE.keys()]) if (!cands.some(s => s.id === id)) TABLE_SINCE.delete(id);
  cands.sort((a, b) => TABLE_SINCE.get(a.id) - TABLE_SINCE.get(b.id));
  const shown = cands.slice(0, R.maxTables), waiting = cands.slice(R.maxTables);
  const shownIds = new Set(shown.map(s => s.id));
  const usedNames = new Set(DIRECTOR_NAME.values());
  for (const s of cands) {
    if (DIRECTOR_NAME.has(s.id)) continue;
    const pool = R.directorNames; let i = hashStr(s.id) % pool.length;
    for (let k = 0; k < pool.length && usedNames.has(pool[i]); k++) i = (i + 1) % pool.length;
    DIRECTOR_NAME.set(s.id, pool[i]); usedNames.add(pool[i]);
  }

  // 2. 社員の席（エージェント定義 1 つにつき 1 人・1 席）。同じ社員が同時に何か所かで呼ばれたら「分身」する
  const active = [];
  for (const s of sessions) for (const a of s.subagents) if (isAct(a.state)) active.push({ s, a, key: s.id + ':' + a.id, role: roleOf(R.roles, a.agentType) });
  active.sort((x, y) => x.a.startTs - y.a.startTs);
  const person = x => ({
    key: x.key, sid: x.s.id, aid: x.a.id, agentType: x.a.agentType, state: x.a.state, activity: x.a.activity,
    description: x.a.description, background: x.a.background, sessionTitle: x.s.title, atTable: shownIds.has(x.s.id),
    roleId: x.role.id, lastTs: x.a.lastTs, model: x.a.model,
  });
  const byAgent = new Map();
  for (const x of active) { const t = String(x.a.agentType).toLowerCase(); if (!byAgent.has(t)) byAgent.set(t, []); byAgent.get(t).push(person(x)); }
  const doneBy = new Map();
  for (const s of sessions) for (const a of s.subagents) if (a.state === 'done') doneBy.set(String(a.agentType).toLowerCase(), { description: a.description, sessionTitle: s.title });
  const known = new Set(R.roles.flatMap(r => r.agents.map(a => a.toLowerCase())));
  const roles = R.roles.map(role => {
    const staff = role.staff.map(m => ({ agent: m.agent, name: m.name, duty: m.duty || '', char: m.char || role.char }));
    // 名簿にないエージェントが呼ばれたら、default の役職に種類の名前のまま席を作る
    if (role.default) for (const x of active) {
      const t = String(x.a.agentType);
      if (!known.has(t.toLowerCase()) && roleOf(R.roles, t) === role && !staff.some(m => m.agent.toLowerCase() === t.toLowerCase())) {
        const keep = R.barkeep && R.barkeep.agent && R.barkeep.agent.toLowerCase() === t.toLowerCase();
        staff.push(keep ? { agent: t, name: '店主' + (R.barkeep.name || ''), duty: '酒場', char: role.char, temp: true, barkeep: true } : { agent: t, name: t, char: role.char, temp: true });
      }
    }
    return {
      id: role.id, name: role.name, char: role.char, hue: role.hue || 0, agents: staff.map(m => m.agent),
      seats: staff.map((m, i) => {
        const occ = byAgent.get(m.agent.toLowerCase()) || [];
        return { num: i + 1, agent: m.agent, name: m.name, duty: m.duty || '', char: m.char, temp: !!m.temp, barkeep: !!m.barkeep, occupants: occ, occupant: occ[0] || null, done: occ.length ? null : doneBy.get(m.agent.toLowerCase()) || null };
      }),
    };
  });
  const queueOut = [];
  const tables = shown.map(s => ({
    sid: s.id, title: s.title, dept: s.dept, state: s.state, waiting: s.waiting, desktopId: s.desktopId, activity: s.activity, scheduledTaskId: s.scheduledTaskId, quest: s.quest, startTs: s.startTs,
    director: DIRECTOR_NAME.get(s.id), lastTs: s.lastTs, cwd: s.cwd, bgShell: s.bgShell,
    background: s.state !== 'working' && s.state !== 'waiting' && (!!s.bgShell || s.subagents.some(a => isAct(a.state))),
  }));

  // 3. 報告待ちトレイ（終わった案件の、ディレクターの最後の報告）
  const cutoff = now - R.reportDays * 86400e3;
  const candIds = new Set(cands.map(s => s.id));
  let readState = readReadState();
  const reports = [];
  const chatIds = typeof chat !== 'undefined' ? chat.sessionIds() : new Set();
  for (const [sid, t] of transcripts) {
    if (chatIds.has(sid)) continue;
    if (t.mtime < cutoff || candIds.has(sid)) continue;
    if (live.get(sid)?.status === 'busy') continue;
    const lines = readTailLines(t.file);
    const rep = lastReport(lines);
    if (!rep || rep.text.length < 20 || rep.ts < cutoff) continue;
    const la = lastActivity(lines);
    if (/hooks[\\/]tts/i.test(la.cwd || '')) continue;
    if (isOfficeChat(la.cwd)) continue;
    if (la.cwd && path.normalize(la.cwd).toLowerCase().startsWith(path.normalize(os.tmpdir()).toLowerCase())) continue; // 一時フォルダでの試し実行は報告にしない
    reports.push({ sid, title: sessionTitle(sid, lines, desktop, live), cwd: la.cwd || '', ts: rep.ts, preview: short(rep.text, 110), director: DIRECTOR_NAME.get(sid) || R.directorNames[hashStr(sid) % R.directorNames.length] });
  }
  if (!readState) {
    // 初めて動かしたときは、2 時間より前の報告を既読にしておく（トレイが山にならないように）
    readState = {};
    for (const r of reports) if (now - r.ts > 2 * 3600e3) readState[r.sid] = r.ts;
    writeReadState(readState);
  }
  // Claude アプリでそのセッションを開いた（報告のあとに見た）なら既読。ただし Office で「未読に戻す」を押したあとに開き直すまでは未読のまま
  for (const r of reports) {
    const focus = desktop.byCli.get(r.sid)?.lastFocusedAt || 0;
    const seenInApp = focus >= r.ts && focus > (readState['!' + r.sid] || 0);
    r.unread = r.ts > (readState[r.sid] || 0) && !seenInApp;
  }
  reports.sort((a, b) => b.ts - a.ts);

  return {
    roles, queue: queueOut, tables, waitingTables: waiting.map(s => ({ sid: s.id, title: s.title, state: s.state })), reports,
    office: { maxTables: R.maxTables, secretaryName: R.secretaryName, ceoName: R.ceoName },
    punk: { vaultName: R.punk.vaultName || '', home: R.punk.home || '', reportsDir: R.punk.reportsDir || '' },
  };
}

// ---------- 酒場の店主（週 1 回の見直しの報告） ----------
// roles.json の barkeep: { name, taskId, dir }。dir は店主の提案を置く保管庫の中のフォルダ
function mdSection(text, re) {
  // re に合う見出しから、同じか上の階層の次の見出しまで
  const lines = text.split(/\r?\n/);
  const i = lines.findIndex(l => re.test(l));
  if (i < 0) return null;
  const lv = (lines[i].match(/^#+/) || ['#'])[0].length;
  let j = i + 1;
  while (j < lines.length && !(new RegExp(`^#{1,${lv}}\\s`).test(lines[j]))) j++;
  return { head: lines[i].replace(/^#+\s*/, ''), body: lines.slice(i + 1, j).join('\n').trim() };
}
function barkeepInfo() {
  const R = loadRoles(), B = R.barkeep;
  if (!B) return { enabled: false };
  const vault = R.punk.vault || '';
  const readVault = rel => { try { return fs.readFileSync(path.join(vault, rel), 'utf8'); } catch { return null; } };
  // 1. 見直しのセッション（デスクトップアプリの定期実行と、Office の「今すぐ実行」）の最新の報告
  const desktop = loadDesktopSessions();
  const runs = desktop.all.filter(x => x.scheduledTaskId === B.taskId && x.cliSessionId).map(x => ({ sid: x.cliSessionId, at: x.createdAt || 0 }));
  for (const c of cases.list()) if (c.taskId === B.taskId && c.sid) runs.push({ sid: c.sid, at: c.startedAt || 0 });
  runs.sort((a, b) => b.at - a.at);
  let latest = null;
  for (const r of runs.slice(0, 4)) { const d = reportDetail(r.sid); if (d) { latest = { sid: d.sid, ts: d.ts, title: d.title, text: d.text, desktopId: d.desktopId }; break; } }
  const busy = new Set();
  for (const f of listDir(SESSIONS_DIR)) {
    const o = f.endsWith('.json') && readJsonCached(path.join(SESSIONS_DIR, f));
    if (o && o.sessionId && o.status === 'busy' && isAlive(o.pid)) busy.add(o.sessionId);
  }
  const running = runs.slice(0, 2).some(r => busy.has(r.sid)) || cases.list().some(c => c.taskId === B.taskId && c.sid && cases.isRunning(c.sid));
  // 2. 店主の提案（保管庫の B.dir にある、いちばん新しい YYYY-MM-DD_店主の提案.md）
  let prop = null;
  const dir = B.dir && path.join(vault, B.dir);
  const files = dir ? listDir(dir).filter(f => /^\d{4}-\d{2}-\d{2}.*\.md$/.test(f)).sort() : [];
  if (files.length) {
    const file = files[files.length - 1];
    const t = fs.readFileSync(path.join(dir, file), 'utf8');
    const say = (mdSection(t, /^##\s*店主のひとこと/) || {}).body || '';
    const kinds = [['fix', '直した方がいい人材'], ['skill', '改善できるスキル'], ['hire', '採用の提案'], ['tidy', '整理の提案']];
    const groups = kinds.map(([k, label]) => {
      const body = (mdSection(t, new RegExp('^##\\s*' + label)) || {}).body || '';
      const items = [];
      for (const b of body.split(/\r?\n(?=- \*\*)/)) {
        const m = b.match(/^- \*\*(.+?)\*\*\s*(?:`(未対応|済み|見送り)`)?/);
        if (!m) continue;
        const detail = b.split(/\r?\n/).slice(1).map(l => l.replace(/^\s*-\s*/, '').trim()).filter(Boolean);
        items.push({ title: m[1], state: m[2] || '未対応', detail });
      }
      return { kind: k, label, items };
    });
    prop = { file: B.dir + '/' + file, date: file.slice(0, 10), say, groups, open: groups.reduce((n, g) => n + g.items.filter(x => x.state === '未対応').length, 0) };
  }
  const task = loadScheduledTasks().find(t => t.id === B.taskId);
  const now = Date.now();
  const next = task && task.enabled !== false ? (cronOccurrences(task.cronExpression, now, now + 8 * 86400e3)[0] || null) : null;
  const rs = readReadState() || {};
  const key = 'bar:' + (latest ? latest.sid : '');
  return {
    enabled: true, name: B.name || '店主', agent: B.agent || '', taskId: B.taskId, taskName: (task && (task.displayName || task.id)) || B.taskId,
    latest, prop, running, next, vaultName: R.punk.vaultName || '',
    unread: !!latest && latest.ts > (rs[key] || 0),
  };
}

// ---------- 報告書・パンクレコーズ・読み上げ ----------
function findTranscript(sid) {
  if (!/^[0-9a-f-]{8,}$/i.test(sid)) return null;
  for (const proj of listDir(PROJECTS_DIR)) {
    const f = path.join(PROJECTS_DIR, proj, sid + '.jsonl');
    if (safeStat(f)) return f;
  }
  return null;
}
function reportDetail(sid) {
  const f = findTranscript(sid);
  if (!f) return null;
  const lines = readTailLines(f, 512 * 1024);
  const rep = lastReport(lines);
  if (!rep) return null;
  const desktop = loadDesktopSessions();
  const la = lastActivity(lines);
  return { sid, title: sessionTitle(sid, lines, desktop, new Map()), text: rep.text, ts: rep.ts, cwd: la.cwd || '', director: DIRECTOR_NAME.get(sid) || null, desktopId: desktop.byCli.get(sid)?.desktopId || null };
}
function safeName(s) { return String(s).replace(/[\\/:*?"<>|#^[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) || '報告'; }
function ymd(t) { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function saveReportToVault(sid) {
  const R = loadRoles();
  const rep = reportDetail(sid);
  if (!rep) throw new Error('報告が見つかりません');
  if (!R.punk.vault || !R.punk.reportsDir) throw new Error('roles.json の punkRecords が未設定です');
  const dir = path.join(R.punk.vault, R.punk.reportsDir);
  fs.mkdirSync(dir, { recursive: true });
  let name = `${ymd(rep.ts)}_${safeName(rep.title)}.md`;
  // 同じ日に同じ名前の別の案件があるときは、上書きせずセッション ID の頭を付ける
  const existing = safeStat(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8') : '';
  if (existing && !existing.includes(`セッション: ${sid}`)) name = `${ymd(rep.ts)}_${safeName(rep.title)}_${sid.slice(0, 6)}.md`;
  const body = `---\ntags: [報告書, ClaudeOffice]\n作成日: ${ymd(rep.ts)}\n案件: "${rep.title.replace(/"/g, "'")}"\nディレクター: ${DIRECTOR_NAME.get(sid) || ''}\nセッション: ${sid}\nフォルダ: "${rep.cwd.replace(/\\/g, '/')}"\n---\n# ${rep.title} の報告\n\n${rep.text}\n\n## 関連\n- [[00_パンクレコーズの使い方]]\n`;
  fs.writeFileSync(path.join(dir, name), body, 'utf8');
  return path.posix.join(R.punk.reportsDir, name);
}
function punkInfo() {
  const R = loadRoles(), v = R.punk.vault || '';
  const list = rel => rel ? listDir(path.join(v, rel)).filter(f => f.endsWith('.md') && !f.startsWith('_')).sort().reverse().slice(0, 12).map(f => path.posix.join(rel, f)) : [];
  let home = '';
  try { home = fs.readFileSync(path.join(v, R.punk.home), 'utf8'); } catch { home = ''; }
  return { vaultName: R.punk.vaultName, homePath: R.punk.home, home, reports: list(R.punk.reportsDir), memos: list(R.punk.memosDir) };
}
function vvRequest(pathname, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: VOICEVOX.host, port: VOICEVOX.port, path: pathname, method: 'POST', headers: { 'content-type': 'application/json' }, timeout: 120000 }, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => res.statusCode === 200 ? resolve(Buffer.concat(chunks)) : reject(new Error('VOICEVOX ' + res.statusCode)));
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(body || '');
  });
}
async function tts(text, speaker, speed) {
  const sp = Number(speaker) || VOICEVOX.speaker;
  const q = JSON.parse((await vvRequest(`/audio_query?text=${encodeURIComponent(text)}&speaker=${sp}`)).toString('utf8'));
  q.speedScale = Math.min(2, Math.max(0.5, Number(speed) || VOICEVOX.speed)); q.prePhonemeLength = 0.05; q.postPhonemeLength = 0.05;
  return vvRequest(`/synthesis?speaker=${sp}`, JSON.stringify(q));
}
// ---------- フックからの出来事（出勤・退勤・案件の開始と終了） ----------
// Claude Code のフックが curl で送ってくる。記録は data/events.jsonl（秘書が読む「状況ログ」になる）。
// 画面にはすぐ「変わったよ」と知らせ、画面が状態を読み直す。
const EVENTS_FILE = path.join(DATA_DIR, 'events.jsonl');
const STREAMS = new Set();
const EVENT_JA = { SessionStart: '案件が始まった', SessionEnd: '案件が閉じた', SubagentStart: '社員が出勤した', SubagentStop: '社員が退勤した', Stop: 'ディレクターが報告を終えた' };
function recordEvent(e) {
  const rec = {
    ts: Date.now(), event: e.hook_event_name || 'unknown', session: e.session_id || null,
    agentId: e.agent_id || null, agentType: e.agent_type || null, cwd: e.cwd || null, source: e.source || e.reason || null,
  };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try { if ((safeStat(EVENTS_FILE)?.size || 0) > 5 * 1024 * 1024) fs.renameSync(EVENTS_FILE, EVENTS_FILE + '.old'); } catch { /* 次で */ }
  fs.appendFileSync(EVENTS_FILE, JSON.stringify(rec) + '\n');
  const msg = `data: ${JSON.stringify({ ...rec, label: EVENT_JA[rec.event] || rec.event })}\n\n`;
  for (const res of STREAMS) { try { res.write(msg); } catch { STREAMS.delete(res); } }
  return rec;
}
function recentEvents(n = 40) {
  try {
    const st = safeStat(EVENTS_FILE); if (!st) return [];
    const lines = readTailLines(EVENTS_FILE, 64 * 1024);
    return lines.slice(-n).reverse().map(r => ({ ...r, label: EVENT_JA[r.event] || r.event }));
  } catch { return []; }
}
setInterval(() => { for (const res of STREAMS) { try { res.write(': ping\n\n'); } catch { STREAMS.delete(res); } } }, 25000);

function readBody(req) {
  return new Promise(resolve => { let b = ''; req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); }); req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } }); });
}
function sendJson(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); }

// ---------- 会話（秘書・ディレクター・社員） ----------
const chat = require('./chat')({ dataDir: DATA_DIR, loadRoles, buildState, recentEvents, describeTool, reportDetail });
const cases = require('./cases')({ dataDir: DATA_DIR, loadRoles, findClaude: chat.findClaude, cleanEnv: chat.cleanEnv,
  onChange: () => { const msg = `data: ${JSON.stringify({ ts: Date.now(), event: 'CaseChange', label: '案件の様子が変わった' })}\n\n`; for (const r of STREAMS) { try { r.write(msg); } catch { STREAMS.delete(r); } } } });
chat.setCases(cases);
function ndjson(res) { res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' }); return ev => res.write(JSON.stringify(ev) + '\n'); }

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon' };
const ANNOUNCED = new Set(); // 読み上げで知らせた報告（サーバーが動いている間）
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/report' && req.method === 'GET') {
      const r = reportDetail(url.searchParams.get('sid') || '');
      return r ? sendJson(res, 200, r) : sendJson(res, 404, { error: '報告が見つかりません' });
    }
    if (url.pathname === '/api/looks') {
      // 見た目の設定（人材・総司令官・秘書・勇者）。この PC の data/looks.json に置く
      if (req.method === 'GET') return sendJson(res, 200, readJsonCached(LOOKS_FILE) || {});
      if (req.method === 'POST') {
        const b = await readBody(req);
        const cur = readJsonCached(LOOKS_FILE) || {};
        const next = { ...cur, ...b, staff: { ...(cur.staff || {}), ...(b.staff || {}) } };
        fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(LOOKS_FILE, JSON.stringify(next, null, 1));
        return sendJson(res, 200, next);
      }
    }
    // Claude デスクトップアプリで、そのセッションを開く（アプリで開くと、アプリ側の青い丸＝未読も消える）
    if (url.pathname === '/api/open-session' && req.method === 'POST') {
      const { sid } = await readBody(req);
      const id = loadDesktopSessions().byCli.get(String(sid || ''))?.desktopId;
      if (!id || !/^local_[0-9a-f-]+$/i.test(id)) return sendJson(res, 404, { error: 'Claude アプリのセッションではありません（ターミナルで動かしたセッションなど）', resume: `claude --resume ${sid}` });
      const link = `claude://claude.ai/epitaxy/${id}`;
      const [cmd, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', link]] : process.platform === 'darwin' ? ['open', [link]] : ['xdg-open', [link]];
      execFile(cmd, args, { windowsHide: true }, () => {});
      return sendJson(res, 200, { ok: true, link });
    }
    if (url.pathname === '/api/report/read' && req.method === 'POST') {
      const { sid, unread } = await readBody(req);
      const st = readReadState() || {};
      if (unread) { delete st[sid]; st['!' + sid] = Date.now(); } else { st[sid] = Date.now(); delete st['!' + sid]; }
      writeReadState(st);
      return sendJson(res, 200, { ok: true });
    }
    if (url.pathname === '/api/report/save' && req.method === 'POST') {
      const { sid } = await readBody(req);
      return sendJson(res, 200, { ok: true, path: saveReportToVault(sid) });
    }
    if (url.pathname === '/api/punk') return sendJson(res, 200, punkInfo());
    if (url.pathname === '/api/barkeep' && req.method === 'GET') return sendJson(res, 200, barkeepInfo());
    if (url.pathname === '/api/barkeep/read' && req.method === 'POST') {
      const { sid } = await readBody(req);
      const st = readReadState() || {}; st['bar:' + sid] = Date.now(); writeReadState(st);
      return sendJson(res, 200, { ok: true });
    }
    if (url.pathname === '/api/chat' && req.method === 'GET') return sendJson(res, 200, chat.status(url.searchParams.get('key') || ''));
    if (url.pathname === '/api/chat' && req.method === 'POST') {
      const { key, message } = await readBody(req);
      if (!key || !String(message || '').trim()) return sendJson(res, 400, { error: '話す相手と内容がありません' });
      const write = ndjson(res);
      let run;
      try { run = chat.send(key, String(message).slice(0, 8000), ev => { write(ev); if (ev.type === 'done') res.end(); }); }
      catch (e) { write({ type: 'done', error: 'fail', text: String(e.message || e) }); return res.end(); }
      req.on('close', () => run.listeners.clear()); // 画面を閉じても、仕事は裏で続ける
      return;
    }
    if (url.pathname === '/api/chat/listen') {
      const write = ndjson(res);
      const off = chat.listen(url.searchParams.get('key') || '', ev => { write(ev); if (ev.type === 'done') res.end(); });
      if (!off) { write({ type: 'done', idle: true }); return res.end(); }
      req.on('close', off);
      return;
    }
    if (url.pathname === '/api/chat/reset' && req.method === 'POST') {
      const { key } = await readBody(req);
      chat.reset(key);
      return sendJson(res, 200, { ok: true });
    }
    if (url.pathname === '/api/announce' && req.method === 'POST') {
      // 報告の知らせを読み上げてよいのは、最初に聞いてきた窓だけ（窓が何枚開いていても 1 回だけ読む）
      const { id } = await readBody(req);
      const first = !!id && !ANNOUNCED.has(id);
      if (first) { ANNOUNCED.add(id); if (ANNOUNCED.size > 500) ANNOUNCED.delete(ANNOUNCED.values().next().value); }
      return sendJson(res, 200, { first });
    }
    if (url.pathname === '/api/schedule/run' && req.method === 'POST') {
      const { id } = await readBody(req);
      const task = loadScheduledTasks().find(t => t.id === id);
      if (!task) return sendJson(res, 404, { error: 'そのタスクが見つかりません' });
      // デスクトップアプリの定期実行がちょうど動いているときは、二重に動かさない
      const busy = buildState().sessions.some(x => x.scheduledTaskId === id && (x.state === 'working' || x.subagents.some(a => a.state === 'working' || a.state === 'thinking')));
      if (busy) return sendJson(res, 409, { error: 'このタスクは、いまデスクトップアプリの定期実行で動いています' });
      try { return sendJson(res, 200, { ok: true, case: cases.runTask(task) }); }
      catch (e) { return sendJson(res, 400, { error: String(e.message || e) }); }
    }
    if (url.pathname === '/api/staff') return sendJson(res, 200, require('./staff')({ loadRoles, recentEvents }));
    if (url.pathname === '/api/cases') return sendJson(res, 200, { workplaces: cases.workplaces().map(w => ({ id: w.id, name: w.name, hint: w.hint || '', default: !!w.default })), cases: cases.list().slice(-30).reverse() });
    if (url.pathname === '/api/case/start' && req.method === 'POST') {
      const b = await readBody(req);
      try { return sendJson(res, 200, { ok: true, case: cases.start({ workplace: b.workplace, instruction: String(b.instruction || '').slice(0, 8000), title: b.title, from: 'ceo' }) }); }
      catch (e) { return sendJson(res, 400, { error: String(e.message || e) }); }
    }
    if (url.pathname === '/api/event' && req.method === 'POST') {
      const rec = recordEvent(await readBody(req));
      return sendJson(res, 200, { ok: true, event: rec.event });
    }
    if (url.pathname === '/api/events') return sendJson(res, 200, recentEvents(Number(url.searchParams.get('n')) || 40));
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(': hello\n\n');
      STREAMS.add(res);
      req.on('close', () => STREAMS.delete(res));
      return;
    }
    if (url.pathname === '/api/tts') {
      const text = String(url.searchParams.get('text') || '').slice(0, 300);
      if (!text.trim()) return sendJson(res, 400, { error: 'text がありません' });
      try {
        const wav = await tts(text, url.searchParams.get('speaker'), url.searchParams.get('speed'));
        res.writeHead(200, { 'content-type': 'audio/wav', 'cache-control': 'no-store' });
        return res.end(wav);
      } catch (e) { return sendJson(res, 503, { error: 'VOICEVOX につながりません（VOICEVOX を起動してください）' }); }
    }
  } catch (e) { return sendJson(res, 500, { error: String(e && e.message || e) }); }
  if (url.pathname === '/api/state') {
    let body;
    try { body = JSON.stringify(buildState()); }
    catch (e) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(e && e.stack || e) })); return; }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
    return;
  }
  let p = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Claude Office: http://localhost:${PORT}`);
  // 最初の集計は会話記録を読むので時間がかかる。起動してすぐ 1 回読んでおく
  setTimeout(() => { try { buildState(); } catch { /* 画面からの問い合わせでもう一度試す */ } }, 50);
});
