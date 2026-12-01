// Claude Office の「新しい案件」— 社長（または秘書）が、会議室にディレクターを呼んで仕事を頼む
// 裏でコマンド版の Claude Code（claude -p）を、仕事の場所（roles.json の workplaces）で動かす。
// 動き出すと会話記録ができるので、会議室のテーブルに出る。終わると最後の返事が報告トレイに届き、
// 続きはディレクターとの会話（dir:<セッションID>）で頼む。
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

module.exports = function createCases(deps) {
  const { dataDir, loadRoles, findClaude, cleanEnv, onChange } = deps;
  const FILE = path.join(dataDir, 'cases.json');
  const LOG_DIR = path.join(dataDir, 'cases'); // 裏の実行の出力（案件ごとに 1 ファイル）
  const RUNNING = new Map(); // このサーバーが起動した案件の id -> { child }
  const SCAN = new Map();    // 案件の id -> 出力ファイルをどこまで読んだか
  // 裏の実行はサーバーから切り離して動かす（detached、出力はファイル）。
  // 前はパイプでつないでいたので、開発中に server.js を止めて起動し直すと、裏の実行も道連れで止まり、
  // 終わりの処理も走らず、案件が「作業中」のまま残っていた（2026-11-27 ハリポタ動画づくり）。

  function load() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; } }
  function save(list) { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(list.slice(-200), null, 1)); }
  function update(id, patch) { const l = load(); const c = l.find(x => x.id === id); if (c) Object.assign(c, patch); save(l); return c; }

  function isAlive(pid) {
    if (!pid) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
  }
  // 出力ファイル（stream-json）の続きを読み、セッション ID と最後の結果を拾う
  function scan(c) {
    if (!c.out) return SCAN.get(c.id) || {};
    const st = SCAN.get(c.id) || { pos: 0, rest: '', sid: null, result: null };
    SCAN.set(c.id, st);
    let size = 0; try { size = fs.statSync(c.out).size; } catch { return st; }
    if (size <= st.pos) return st;
    const fd = fs.openSync(c.out, 'r');
    try {
      const buf = Buffer.alloc(size - st.pos);
      fs.readSync(fd, buf, 0, buf.length, st.pos);
      st.pos = size;
      const lines = (st.rest + buf.toString('utf8')).split('\n');
      st.rest = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (o.type === 'system' && o.subtype === 'init' && o.session_id) st.sid = o.session_id;
        if (o.type === 'result') st.result = { isError: !!o.is_error, subtype: o.subtype || '' };
      }
    } finally { fs.closeSync(fd); }
    if (st.sid && st.sid !== c.sid) { update(c.id, { sid: st.sid }); c.sid = st.sid; onChange && onChange(); }
    return st;
  }
  function errTail(c) {
    try { return fs.readFileSync(c.err, 'utf8').slice(-3000); } catch { return ''; }
  }
  // 裏の実行が終わった（または止まっていた）案件を、終わったことにする
  function finish(id, code) {
    const c = load().find(x => x.id === id);
    RUNNING.delete(id);
    if (!c || !c.running) return;
    const st = scan(c), errOut = errTail(c);
    let error = null, interrupted = false;
    if (/Not logged in|Please run \/login|Failed to authenticate/i.test(errOut)) error = 'コマンド版の Claude Code にログインしていません';
    else if (!st.result) {
      // 最後の結果（result）を書く前に終わった = 途中で止まった
      interrupted = true;
      error = c.out ? '途中で止まりました（最後の返事を書く前に、裏の実行が終わりました）'
        : '途中で止まりました（Claude Office を起動し直したときに、裏の実行も止まりました）';
      const tail = errOut.trim().split('\n').slice(-3).join(' ').slice(-200);
      if (tail) error += ' ' + tail;
    } else if (st.result.isError || (code != null && code !== 0)) error = (errOut || `終了コード ${code}（${st.result.subtype}）`).slice(-300);
    update(id, { running: false, endedAt: Date.now(), error, interrupted });
    onChange && onChange();
  }
  // 動いているはずの案件を見回る。サーバーを起動し直したあとも、切り離した裏の実行が続いていれば見守り、消えていたら終わりにする
  function reconcile() {
    for (const c of load()) {
      if (!c.running) continue;
      scan(c);
      if (RUNNING.has(c.id)) continue; // このサーバーの子は exit の知らせで終わりにする
      if (!isAlive(c.pid)) finish(c.id, null);
    }
  }

  function workplaces() {
    const R = loadRoles();
    return (R.workplaces || []).filter(w => w && w.id && w.cwd);
  }
  function directorPrompt(wp, from) {
    return `あなたは Claude Office という仮想の会社の「ディレクター」で、この案件の責任者です。${from === 'secretary' ? '社長が秘書に頼んだ仕事を、秘書から引きつぎました。' : '社長が Claude Office の画面から、会議室にあなたを呼んで仕事を頼みました。'}
この場所の CLAUDE.md とスキルの手順に従って進めてください（仕事の場所: ${wp.name}）。
この会話は画面の裏で動いていて、途中で社長に質問して返事を待つことはできません。質問のツール（AskUserQuestion）は使えません。
社長の OK や判断が必要なところ（例: 動画なら構成案の OK、お金のかかる大きな作業、公開や投稿、取り消せない操作）まで来たら、そこで止めて、
決めてほしいことと、おすすめをはっきり書いて返事を終えてください。その返事が社長の報告トレイに届き、社長はあなたとの会話で続きを頼みます。
最後の返事は日本語で、何をしたか・結果・社長に決めてほしいことを、読み上げても聞きやすい短い文で書いてください。`;
  }

  // スケジュールのタスクを、決まった時刻を待たずに今すぐ動かす。中身（SKILL.md）と作業場所・許可のモードはスケジュールの設定のまま
  function runTask(task) {
    if (load().some(c => c.taskId === task.id && c.running && (RUNNING.has(c.id) || isAlive(c.pid)))) throw new Error('このタスクは、もう今すぐ実行で動いています');
    let body = '';
    try { body = fs.readFileSync(task.filePath, 'utf8').replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---\n?/, '').trim(); } catch { throw new Error('タスクの中身（SKILL.md）が読めません: ' + task.filePath); }
    if (!body) throw new Error('タスクの中身が空です');
    return start({
      instruction: body, title: '▶ ' + String(task.displayName || task.id).replace(/^【[^】]*】/, ''), from: 'schedule', taskId: task.id,
      place: { id: 'task:' + task.id, name: 'スケジュール「' + (task.displayName || task.id) + '」', cwd: task.cwd, permission: task.permissionMode || 'auto' },
      system: `これはスケジュール実行のタスク「${task.displayName || task.id}」です。決まった時刻の前に、社長が Claude Office の画面から「今すぐ実行」で動かしました。いつもの定期実行と同じように、タスクの手順どおり最後まで進めてください。人はいないので質問はできません（AskUserQuestion は使えません）。最後の返事は日本語で、何をしたか・結果・社長に見てほしいことを短く書いてください（報告トレイに届きます）。`,
    });
  }

  function start({ workplace, instruction, title, from, place, system, taskId }) {
    instruction = String(instruction || '').trim();
    if (!instruction) throw new Error('頼む内容がありません');
    const wps = workplaces();
    const wp = place || wps.find(w => w.id === workplace) || wps.find(w => w.default) || wps[0];
    if (!wp) throw new Error('roles.json に仕事の場所（workplaces）がありません');
    if (!fs.existsSync(wp.cwd)) throw new Error(`仕事の場所のフォルダがありません: ${wp.cwd}`);
    const R = loadRoles();
    const name = String(title || instruction).replace(/\s+/g, ' ').trim().slice(0, 40);
    const id = 'c' + Date.now().toString(36);
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const out = path.join(LOG_DIR, id + '.out.jsonl'), err = path.join(LOG_DIR, id + '.err.txt');
    const rec = { id, sid: null, pid: null, out, err, workplace: wp.id, workplaceName: wp.name, cwd: wp.cwd, title: name, instruction, from: from || 'ceo', taskId: taskId || null, startedAt: Date.now(), running: true, endedAt: null, error: null };
    const list = load(); list.push(rec); save(list);

    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', wp.permission || 'auto', '--name', name,
      '--disallowedTools', 'AskUserQuestion', '--append-system-prompt', system || directorPrompt(wp, from)];
    const model = (R.chat && R.chat.caseModel) || '';
    if (model) args.push('--model', model);
    for (const d of wp.addDirs || []) args.push('--add-dir', d);
    args.push(instruction.startsWith('-') ? ' ' + instruction : instruction);
    const outFd = fs.openSync(out, 'a'), errFd = fs.openSync(err, 'a');
    let child;
    try {
      child = spawn(findClaude(), args, { cwd: wp.cwd, env: cleanEnv(), windowsHide: true, detached: true, stdio: ['ignore', outFd, errFd] });
    } finally { fs.closeSync(outFd); fs.closeSync(errFd); }
    RUNNING.set(id, { child });
    rec.pid = child.pid || null;
    update(id, { pid: rec.pid });
    child.on('error', e => { try { fs.appendFileSync(err, String(e && e.message || e) + '\n'); } catch { /* 書けなくても終わりにはする */ } finish(id, -1); });
    child.on('exit', code => finish(id, code));
    child.unref();
    return rec;
  }

  const isRunning = sid => load().some(c => c.sid === sid && c.running && (RUNNING.has(c.id) || isAlive(c.pid)));
  function list() { return load(); }

  // 起動したときに 1 回見回り、そのあとは 5 秒ごとに見回る
  try { reconcile(); } catch (e) { console.error('案件の見回りに失敗:', e); }
  setInterval(() => { try { reconcile(); } catch { /* 次の見回りでもう一度 */ } }, 5000).unref();
  function bySid() { const m = new Map(); for (const c of load()) if (c.sid) m.set(c.sid, c); return m; }
  return { start, runTask, list, bySid, isRunning, workplaces };
};
