// Claude Office の「社員図鑑」— エージェント定義ごとに、名前・チーム・できること・道具・呼ばれる場面をまとめる
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME = os.homedir();
const AGENTS_DIR = path.join(HOME, '.claude', 'agents');
const SKILLS_DIR = path.join(HOME, '.claude', 'skills');

// Claude Code に最初から入っているエージェント（定義ファイルがない）の紹介
const BUILTIN = {
  'general-purpose': { description: 'なんでも頼める社員。調べもの、ファイルを探して読む、何段階かある作業をまとめてこなす。決まった係がいない仕事を引き受ける。', tools: ['すべての道具'] },
  claude: { description: 'なんでも頼める社員（呼ぶときに種類を指定しなかったとき）。general-purpose とほぼ同じ。', tools: ['すべての道具'] },
  Explore: { description: 'たくさんのファイルを広く探して、結論だけを返す調べもの係。ファイルは書きかえない。「どこに何があるか」を探すのが得意。', tools: ['読む・探す（書きかえはしない）'] },
  Plan: { description: '作る前に、作り方の計画を立てる係。どのファイルをどう直すか、手順と注意点をまとめる。ファイルは書きかえない。', tools: ['読む・探す（書きかえはしない）'] },
  'claude-code-guide': { description: 'Claude Code そのものの使い方（設定、フック、スキル、MCP、API など）を、公式の説明を読んで答える係。', tools: ['読む・探す', 'ネットで調べる'] },
  'web-fetch': { description: 'ウェブのページを読んで、中身を要約して返す係。', tools: ['ページを読む'] },
  'statusline-setup': { description: 'Claude Code の画面の下に出る「ステータスライン」を設定する係。', tools: ['読む', '編集'] },
};
const TOOL_JA = {
  Read: '読む', Glob: 'ファイルを探す', Grep: '中身を探す', Write: 'ファイルを作る', Edit: '編集', Bash: 'コマンド実行', PowerShell: 'コマンド実行',
  WebSearch: 'ネットで検索', WebFetch: 'ページを読む', NotebookEdit: 'ノート編集', Agent: '部下に頼む',
};

function parseAgent(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    if (!m) return null;
    const front = m[1];
    const get = k => { const x = front.match(new RegExp('^' + k + ':\\s*(.+)$', 'm')); return x ? x[1].trim().replace(/^["']|["']$/g, '') : ''; };
    const tools = get('tools').split(',').map(s => s.trim()).filter(Boolean);
    const heads = (m[2].match(/^##\s+(.+)$/gm) || []).map(h => h.replace(/^##\s+/, '')).slice(0, 10);
    return { name: get('name'), description: get('description'), tools, model: get('model'), heads, file };
  } catch { return null; }
}

let skillCache = { at: 0, list: [] };
function skillTexts(extraDirs = []) {
  if (Date.now() - skillCache.at < 60e3) return skillCache.list;
  const list = [], seen = new Set();
  for (const dir of [SKILLS_DIR, ...extraDirs]) for (const d of (() => { try { return fs.readdirSync(dir); } catch { return []; } })()) {
    if (seen.has(d)) continue;
    try {
      const text = fs.readFileSync(path.join(dir, d, 'SKILL.md'), 'utf8');
      const fm = (text.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/) || [])[1] || '';
      const desc = ((fm.match(/^description:\s*(.+)$/m) || [])[1] || '').trim().replace(/^["']|["']$/g, '');
      list.push({ name: d, text, description: desc }); seen.add(d);
    } catch { /* なし */ }
  }
  skillCache = { at: Date.now(), list };
  return list;
}

module.exports = function staffDirectory({ loadRoles, recentEvents }) {
  const R = loadRoles();
  const ev = recentEvents(5000);
  const weekAgo = Date.now() - 7 * 86400e3;
  const skills = skillTexts((R.workplaces || []).map(w => path.join(w.cwd || '', '.claude', 'skills')));
  // 定義ファイルはあるのに名簿にいないエージェントも「新人（名前まだ）」として出す
  const files = (() => { try { return fs.readdirSync(AGENTS_DIR).filter(f => f.endsWith('.md')); } catch { return []; } })();
  const listed = new Set(R.roles.flatMap(r => r.staff.map(m => m.agent.toLowerCase())));
  const extra = files.map(f => f.slice(0, -3)).filter(a => !listed.has(a.toLowerCase()));
  const teams = R.roles.map(r => ({
    id: r.id, name: r.name, char: r.char,
    staff: [...r.staff, ...(r.default ? extra.map(a => ({ agent: a, name: '（名前まだ）', newcomer: true })) : [])].map(m => {
      const def = parseAgent(path.join(AGENTS_DIR, m.agent + '.md'));
      const b = BUILTIN[m.agent];
      const t = m.agent.toLowerCase();
      const mine = ev.filter(e => e.event === 'SubagentStart' && String(e.agentType || '').toLowerCase() === t);
      return {
        agent: m.agent, name: m.name, duty: m.duty || '', char: m.char || r.char, newcomer: !!m.newcomer,
        kind: def ? 'custom' : b ? 'builtin' : 'unknown',
        description: (def && def.description) || (b && b.description) || '（説明がありません）',
        tools: def ? (def.tools.length ? def.tools.map(x => TOOL_JA[x] || x) : ['すべての道具']) : b ? b.tools : [],
        model: def ? def.model : '', heads: def ? def.heads : [], file: def ? def.file : '',
        usedBy: def ? skills.filter(s => s.text.includes(m.agent)).map(s => s.name) : [], // 最初からいる社員は名前が短く、まちがって当たるので数えない
        week: mine.filter(e => e.ts > weekAgo).length, lastSeen: mine.length ? mine[0].ts : null,
      };
    }),
  }));
  // スキル図鑑: スキルごとに、そのスキルの中で呼ばれる人材
  const all = teams.flatMap(t => t.staff.map(m => ({ ...m, team: t.name })));
  const skillList = skills.map(sk => ({ name: sk.name, description: sk.description, users: all.filter(m => m.usedBy.includes(sk.name)).map(m => ({ agent: m.agent, name: m.name, duty: m.duty, team: m.team })) }));
  return { teams, skills: skillList };
};
