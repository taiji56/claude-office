// Claude Office の「会話」— 秘書・ディレクター・社員と、画面から話す
// 裏でコマンド版の Claude Code（claude -p）を動かす。サブスクリプションの使用量を使う。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const HOME = os.homedir();
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');

module.exports = function createChat(deps) {
  const { dataDir, loadRoles, buildState, recentEvents, describeTool, reportDetail } = deps;
  let cases = null; // 新しい案件の係（server.js があとで渡す）
  const CHAT_DIR = path.join(dataDir, 'chats');
  const WORK_DIR = path.join(dataDir, 'office-chat'); // 秘書と社員が話すときの作業場所（案件とまざらないように分ける）
  fs.mkdirSync(CHAT_DIR, { recursive: true });
  fs.mkdirSync(WORK_DIR, { recursive: true });
  const RUNNING = new Map(); // key -> { status, listeners:Set, partial }

  // ---------- どの claude を使うか ----------
  function verNum(v) { return String(v).split('.').map(n => Number(n) || 0).reduce((a, n) => a * 10000 + n, 0); }
  function findClaude() {
    const R = loadRoles();
    if (R.chat && R.chat.claudePath) return R.chat.claudePath;
    // デスクトップアプリが持っている新しい版を優先し、なければ PATH の claude
    let best = null;
    try {
      for (const acc of fs.readdirSync(path.join(LOCALAPPDATA, 'Claude-Data'))) {
        const base = path.join(LOCALAPPDATA, 'Claude-Data', acc, 'claude-code');
        let vers = []; try { vers = fs.readdirSync(base); } catch { continue; }
        for (const v of vers) {
          let hs = []; try { hs = fs.readdirSync(path.join(base, v)); } catch { continue; }
          for (const h of hs) {
            const exe = path.join(base, v, h, 'claude.exe');
            if (fs.existsSync(exe) && (!best || verNum(v) > best.n)) best = { exe, n: verNum(v) };
          }
        }
      }
    } catch { /* なし */ }
    if (best) return best.exe;
    const local = path.join(HOME, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
    return fs.existsSync(local) ? local : 'claude';
  }
  function cleanEnv() {
    // デスクトップアプリの中から起動されたときの印を外す（独立したコマンド版として動かす）
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (/^CLAUDECODE$|^CLAUDE_CODE_|^CLAUDE_AGENT_SDK|^ANTHROPIC_BASE_URL$|^CLAUDE_EFFORT$|^CLAUDE_PID$/.test(k)) continue;
      env[k] = v;
    }
    env.CLAUDE_TTS_CHILD = '1';   // ずんだもんのフックに読み上げさせない（画面側で読む）
    env.CLAUDE_OFFICE_CHAT = '1';
    return env;
  }

  // ---------- 会話の記録 ----------
  const fileOf = key => path.join(CHAT_DIR, key.replace(/[^\w:-]/g, '_').replace(/:/g, '__') + '.json');
  function loadConv(key) { try { return JSON.parse(fs.readFileSync(fileOf(key), 'utf8')); } catch { return { key, claudeSession: null, messages: [] }; } }
  function saveConv(c) { fs.writeFileSync(fileOf(c.key), JSON.stringify(c, null, 1)); }

  // ---------- 相手ごとの決まり ----------
  function stateSnapshot() {
    const st = buildState();
    const hm = t => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
    const act = a => a ? a.verb + (a.detail ? '：' + a.detail : '') : '';
    const lines = [];
    lines.push(`# いまの会社のようす（${hm(st.now)} 時点）`);
    lines.push('## 進行中の案件（会議室のテーブル）');
    for (const t of st.tables) lines.push(`- ${t.title}｜${t.state === 'working' ? '作業中：' + act(t.activity) : t.bgShell ? act(t.bgShell.activity) : t.background ? '仲間が裏で戦闘中' : '待機'}｜フォルダ ${t.cwd}`);
    if (!st.tables.length) lines.push('- なし');
    lines.push('## 出勤中の社員');
    let n = 0;
    for (const r of st.roles) for (const s of r.seats) for (const o of s.occupants || []) { n++; lines.push(`- ${r.name}の${s.name}${s.occupants.length > 1 ? '（分身して' + s.occupants.length + 'か所で作業）' : ''}｜${o.description}｜案件「${o.sessionTitle}」`); }
    if (!n) lines.push('- なし（全員が自席で待機中）');
    lines.push('## 報告待ちトレイ（新しい順）');
    for (const r of st.reports.slice(0, 15)) lines.push(`- ${r.unread ? '【未読】' : ''}${r.title}｜${hm(r.ts)}｜${r.preview}｜セッションID ${r.sid}`);
    lines.push('## これからの予定');
    const up = [];
    for (const t of st.schedule) for (const p of t.planned) if (p > st.now) up.push([p, t.title]);
    up.sort((a, b) => a[0] - b[0]).slice(0, 8).forEach(([p, t]) => lines.push(`- ${hm(p)} ${t}`));
    lines.push('## 最近の出来事（フックの記録）');
    for (const e of recentEvents(20)) lines.push(`- ${hm(e.ts)} ${e.label}${e.agentType ? '（' + e.agentType + '）' : ''}`);
    return { text: lines.join('\n'), st };
  }
  function agentDef(agentType) {
    const dirs = [path.join(HOME, '.claude', 'agents')];
    for (const d of dirs) {
      const f = path.join(d, agentType + '.md');
      try {
        const raw = fs.readFileSync(f, 'utf8');
        const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
        const front = m ? m[1] : '', body = m ? m[2] : raw;
        const tools = (front.match(/^tools:\s*(.+)$/m) || [])[1] || '';
        return { body, tools: tools.split(',').map(s => s.trim()).filter(Boolean) };
      } catch { /* 次 */ }
    }
    return null;
  }
  // 秘書の猫の名前（見た目の設定 data/looks.json と、絵の一覧 public/img/rpg/catalog.json から）
  function catName(R) {
    try {
      const looks = JSON.parse(fs.readFileSync(path.join(dataDir, 'looks.json'), 'utf8'));
      const cat = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'img', 'rpg', 'catalog.json'), 'utf8')).cats.find(c => c.id === (looks.cat || 'cat_0'));
      if (cat) return cat.name;
    } catch { /* はじめの名前 */ }
    return 'チャチャ';
  }
  function plan(key) {
    const R = loadRoles();
    const vault = (R.punk && R.punk.vault) || '';
    const home = (R.punk && R.punk.home) || '';
    const model = (R.chat && R.chat.model) || '';
    const common = '総司令官（ユーザー）が Claude Office の画面から話しかけています。Claude Office は RPG 風の画面で、案件は「ダンジョン」、案件の責任者（メインのエージェント）は「勇者」、サブエージェントは酒場の「人材（仲間）」、報告は「冒険の書」、知識の書庫は「知恵の塔」と呼んでいます。返事は日本語の話し言葉で、短めに（長くても 300 字くらい）。見出しや表は使わず、読み上げても聞きやすい文にしてください。';
    if (key === 'secretary') {
      const snap = stateSnapshot();
      return {
        name: `秘書 ${catName(R)}`, cwd: WORK_DIR, model,
        tools: ['Read', 'Glob', 'Grep'], addDirs: [vault, path.join(HOME, '.claude', 'projects')].filter(Boolean),
        system: `あなたは「Claude Office」の総司令部で、総司令官に仕える秘書の猫「${catName(R)}」です。ていねいで親しみやすい「です・ます」で話し、ときどき語尾に「にゃ」をつけます。
どのダンジョン（案件）にも属さず、全部のダンジョンの様子・冒険の書（報告）・予定をまとめて総司令官に伝えるのが仕事です。自分で作業はしません（調べて答えるだけ）。
ダンジョンごとのくわしいことは、そのダンジョンの勇者に聞くよう総司令官にすすめてください。
総司令官から新しい仕事（例:「〇〇の動画を作って」「〇〇を調べてまとめて」）を頼まれたら、あなたが勇者を派遣して引きつぎます。勇者に仕事を渡す手段は、返事の最後に次の形のブロックを書くことです（ツールは要りません。Claude Office のサーバーがこのブロックを読んで、すぐに勇者を派遣します。画面には出ません）。頼む内容がはっきりしていれば、ブロックを 1 つだけ書いてください。前の会話で「頼めない」と答えていても、今はこの手段で頼めます。
<新しい案件 場所="仕事の場所のID" 題="短い案件名">
勇者への指示（総司令官の言葉をもとに、目的・中身・決まっていることを具体的に。総司令官が言っていないことは足さない）
</新しい案件>
仕事の場所のID は次から選びます。
${(cases ? cases.workplaces() : []).map(w => `- ${w.id}: ${w.name}（${w.hint || w.cwd}）`).join('\n')}
頼む内容があいまいなとき（何の動画か決まっていない、など）は、ブロックを書かずに、まず 1 つだけ質問してください。ブロックを書いたときは「勇者を派遣しますにゃ」のように伝えてください。勇者は総司令官の OK が必要なところまで進めて、冒険の書を届けます。
みんなの知識は「知恵の塔」（Obsidian の 50_パンクレコーズ。${vault}\\${home.replace(/\//g, '\\')} が目次）にあります。必要なら読んでください。冒険の書の全文は ${path.join(HOME, '.claude', 'projects')} の <セッションID>.jsonl の最後の返事です。
${common}

${snap.text}`,
      };
    }
    if (key.startsWith('dir:')) {
      const sid = key.slice(4);
      const st = buildState();
      const s = st.sessions.find(x => x.id === sid);
      const rep = reportDetail(sid);
      const cwd = (s && s.cwd) || (rep && rep.cwd) || WORK_DIR;
      const live = !!(s && s.live);
      const cs = cases && cases.bySid().get(sid);
      if (cs && cases.isRunning(sid)) throw new Error('この勇者はいまダンジョンで戦っています。冒険の書が届いてから話しかけてください');
      const t = st.tables.find(x => x.sid === sid);
      return {
        name: '勇者', cwd, model, sid, live,
        title: (s && s.title) || (rep && rep.title) || (cs && cs.title) || '', permission: cs ? 'auto' : 'acceptEdits', isCase: !!cs,
        system: `あなたはこの案件（ダンジョン）の勇者（メインのエージェント）です。${common}
総司令官から続きの作業を頼まれたら、これまでの会話の流れのまま作業してください。ファイルの編集はしてよいですが、許可が必要なコマンドは実行できないことがあります。そのときは何をしたいかを総司令官に伝えてください。`,
      };
    }
    if (key.startsWith('emp:')) {
      const id = key.slice(4);
      const role = (R.roles || []).find(r => (r.staff || []).some(m => m.agent === id)) || (R.roles || []).find(r => r.id === id) || {};
      const member = (role.staff || []).find(m => m.agent === id) || (role.staff || [])[0] || {};
      const agent = member.agent;
      const def = agent ? agentDef(agent) : null;
      const memo = role.name ? `50_パンクレコーズ/役職別/${role.name}.md` : '';
      const tools = (def && def.tools.length ? def.tools : ['Read', 'Glob', 'Grep']).filter(x => !/^(Edit|Write|Bash|NotebookEdit|PowerShell)$/.test(x));
      return {
        name: `${role.name || '人材'}の${member.name || ''}`, cwd: WORK_DIR, model, tools, addDirs: [vault].filter(Boolean),
        system: `あなたは「Claude Office」の酒場にいる人材「${member.name || ''}」で、職業（役職）は「${role.name || '人材'}」です。いまは酒場で待機中で、総司令官に話しかけられました。
答える前に、知恵の塔（Obsidian の 50_パンクレコーズ。${vault}）の目次「${home}」と、役職のノート「${memo}」を読んでください。知識は個人ではなく知恵の塔で共有しています。あなたは前の会話を覚えていません。
ここでは相談に答えるだけで、ファイルを書きかえる作業はしません。${common}
${def ? `\n--- あなたの役職の仕事の決まり（エージェント定義 ${agent}）---\n${def.body}` : ''}`,
      };
    }
    throw new Error('話す相手がわかりません');
  }

  const CASE_RE = /<新しい案件([^>]*)>([\s\S]*?)<\/新しい案件>/;
  const stripCase = t => String(t || '').replace(/<新しい案件[^>]*>[\s\S]*?(<\/新しい案件>|$)/g, '').trim();

  // ---------- 話す ----------
  function status(key) {
    const r = RUNNING.get(key);
    const c = loadConv(key);
    return { key, busy: !!r, status: r ? r.status : '', partial: r ? r.partial : '', messages: c.messages };
  }
  function send(key, message, onEvent) {
    if (RUNNING.has(key)) throw new Error('いま返事を考え中です。少し待ってください');
    const p = plan(key);
    const conv = loadConv(key);
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (p.model) args.push('--model', p.model);
    if (p.permission) args.push('--permission-mode', p.permission);
    if (p.isCase) args.push('--disallowedTools', 'AskUserQuestion');
    if (p.tools) args.push('--allowedTools', p.tools.join(','), '--disallowedTools', 'Bash,PowerShell,Edit,Write,NotebookEdit'); // 秘書と社員は読むだけ
    for (const d of p.addDirs || []) args.push('--add-dir', d);
    if (key.startsWith('dir:')) {
      if (conv.claudeSession) args.push('--resume', conv.claudeSession);
      else {
        // 案件がまだ開いている（デスクトップアプリで待機中）なら、記録がぶつからないよう分かれた続きとして話す
        args.push('--resume', p.sid);
        if (p.live) args.push('--fork-session');
      }
    } else if (conv.claudeSession) args.push('--resume', conv.claudeSession);
    args.push('--append-system-prompt', p.system);
    // 話しかける文は標準入力ではなく引数で渡す（Windows では標準入力の日本語が文字化けするため）
    args.push(message.startsWith('-') ? ' ' + message : message);

    conv.messages.push({ role: 'user', text: message, ts: Date.now() });
    saveConv(conv);
    const run = { status: '考え中…', partial: '', listeners: new Set(onEvent ? [onEvent] : []) };
    RUNNING.set(key, run);
    const emit = ev => { for (const f of run.listeners) { try { f(ev); } catch { run.listeners.delete(f); } } };
    emit({ type: 'status', text: run.status });

    const child = spawn(findClaude(), args, { cwd: p.cwd, env: cleanEnv(), windowsHide: true });
    child.stdin.end();
    let buf = '', finalText = null, isError = false, sessionId = null, texts = [], errOut = '';
    child.stdout.on('data', d => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (o.type === 'system' && o.subtype === 'init') sessionId = o.session_id || sessionId;
        else if (o.type === 'assistant' && o.message && Array.isArray(o.message.content)) {
          for (const c of o.message.content) {
            if (c.type === 'text' && c.text.trim()) { texts.push(c.text); run.partial = stripCase(texts.join('\n\n')); emit({ type: 'text', text: stripCase(c.text) }); }
            if (c.type === 'tool_use') { const a = describeTool(c.name, c.input || {}); run.status = a.verb + (a.detail ? '：' + a.detail : ''); emit({ type: 'status', text: run.status }); }
          }
        } else if (o.type === 'result') {
          finalText = typeof o.result === 'string' ? o.result : texts.join('\n\n');
          isError = !!o.is_error; sessionId = o.session_id || sessionId;
        }
      }
    });
    child.stderr.on('data', d => { errOut += d.toString('utf8'); if (errOut.length > 4000) errOut = errOut.slice(-4000); });
    child.on('error', e => { errOut += String(e && e.message || e); });
    child.on('close', code => {
      RUNNING.delete(key);
      let text = finalText || texts.join('\n\n');
      let error = null;
      if (/Not logged in|Please run \/login|Failed to authenticate|OAuth/i.test(text || errOut)) error = 'login';
      else if (isError || (!text && code !== 0)) error = 'fail';
      const c = loadConv(key);
      if (!error && sessionId) c.claudeSession = sessionId;
      if (error === 'login') text = 'コマンド版の Claude Code にまだログインしていないので、返事ができません。ターミナルで「claude」を起動して /login でログインしてから、もう一度話しかけてください。';
      else if (error) text = `うまく返事ができませんでした。${(text || errOut || '').slice(0, 300)}`;
      let started = null;
      if (!error && key === 'secretary' && text) {
        const m = text.match(CASE_RE);
        text = stripCase(text);
        if (m && cases) {
          const attr = n => ((m[1].match(new RegExp(n + '="([^"]*)"')) || [])[1] || '').trim();
          try { started = cases.start({ workplace: attr('場所'), title: attr('題'), instruction: m[2].trim(), from: 'secretary' }); text += `\n\n（「${started.title}」のダンジョンに勇者を派遣しました）`; }
          catch (e) { text += `\n\n（勇者を派遣できませんでした: ${e.message}）`; }
        }
      }
      c.messages.push({ role: 'assistant', text: text || '（返事がありませんでした）', ts: Date.now(), error: error || undefined });
      saveConv(c);
      emit({ type: 'done', text, error, started });
    });
    return run;
  }
  function listen(key, f) { const r = RUNNING.get(key); if (!r) return false; r.listeners.add(f); return () => r.listeners.delete(f); }
  function reset(key) { if (RUNNING.has(key)) throw new Error('返事を考え中なので、終わってから新しくしてください'); try { fs.unlinkSync(fileOf(key)); } catch { /* なし */ } }
  // 画面の会話でできたセッション（ディレクターとの会話など）。報告トレイには出さない（会話のまどで読めるので）
  function sessionIds() {
    const ids = new Set();
    try { for (const f of fs.readdirSync(CHAT_DIR)) { try { const c = JSON.parse(fs.readFileSync(path.join(CHAT_DIR, f), 'utf8')); if (c.claudeSession && !String(c.key).startsWith('dir:')) ids.add(c.claudeSession); } catch { /* 次 */ } } } catch { /* なし */ }
    return ids;
  }
  return { status, send, listen, reset, findClaude, cleanEnv, sessionIds, workDir: WORK_DIR, setCases: c => { cases = c; } };
};
