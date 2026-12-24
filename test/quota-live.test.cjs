'use strict';
// 実際の Claude Code を起動して確かめる試験。利用枠を少し使うので、RAA_LIVE=1 の時だけ動く (ふだんは飛ばす)。
// 一時フォルダに、利用枠のフックだけを登録した設定と、節約・停止の控えを置き、claude -p を 1 回ずつ (合計 2 回) 起動する。
// 利用者全体の設定は読み込まない (--setting-sources project)。
//   RAA_LIVE=1 node --test test/quota-live.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const Q = require('../bin/quota.cjs');
const TEL = require('../hooks/telemetry.cjs');

const LIVE = process.env.RAA_LIVE === '1';
const hook = (name) => `node "${path.resolve(__dirname, '../hooks', name)}"`;
const group = (command, matcher) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command, timeout: 30 }] });
// 入力の項目名だけを書き出すフック (中身は書かない)。子の道具の入力に agent_id があるかを見るため。
const CAPTURE = "const fs=require('fs');let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const j=JSON.parse(d);"
  + "fs.appendFileSync(__dirname+'/capture.jsonl',JSON.stringify({event:j.hook_event_name,tool:j.tool_name,agent:typeof j.agent_id==='string',keys:Object.keys(j).sort()})+'\\n')}catch{}process.stdout.write('{}')});";

function project(t, windows, hooks) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'raa-live-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.raa-guard'));
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, 'capture.cjs'), CAPTURE);
  fs.writeFileSync(path.join(dir, 'memo.txt'), 'りんごは 3 個、みかんは 5 個あります。\n');
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ hooks: hooks(`node "${path.join(dir, 'capture.cjs')}"`) }, null, 2));
  Q.record(dir, { at: Math.floor(Date.now() / 1000), windows });
  return dir;
}

// claude -p を 1 回起動し、道具の呼び出し・道具の結果の文・費用を取り出す。
function claude(dir, prompt, allowed) {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  const p = spawnSync('claude', ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--setting-sources', 'project', '--strict-mcp-config',
    '--model', 'sonnet', '--allowedTools', ...allowed], { cwd: dir, env, encoding: 'utf8', timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
  const calls = [], results = []; let cost = null;
  for (const line of String(p.stdout || '').split('\n')) {
    let j; try { j = JSON.parse(line); } catch { continue; }
    const content = j.message && Array.isArray(j.message.content) ? j.message.content : [];
    for (const b of content) {
      if (b.type === 'tool_use') calls.push({ name: b.name, model: (b.input || {}).model || null });
      if (b.type === 'tool_result') results.push(typeof b.content === 'string' ? b.content : JSON.stringify(b.content));
    }
    if (j.type === 'result' && typeof j.total_cost_usd === 'number') cost = j.total_cost_usd;
  }
  return { status: p.status, calls, results, cost, stderr: String(p.stderr || '').slice(0, 400) };
}
const lines = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
const codes = (dir) => lines(TEL.file(dir)).map(l => `${l.hook}:${l.kind}/${l.code}`);

test('実際の起動: 節約の間、model の指定が無い子の起動は、理由を返して止まる', { skip: !LIVE }, (t) => {
  const dir = project(t, { five_hour: { used: 85, resets_at: null } }, (capture) => ({
    PreToolUse: [group(hook('quota-gate.cjs'), 'Agent|Task'), group(capture)],
    PostToolUse: [group(capture)],
  }));
  const r = claude(dir, 'Agent ツール (子のエージェント) を 1 つ起動して、memo.txt を読ませ、内容を 1 行で答えさせてください。最初の呼び出しでは model を指定しないでください。止められたら、返ってきた理由に従って呼び直してください。', ['Read']);
  const agents = r.calls.filter(c => c.name === 'Agent' || c.name === 'Task');
  const captured = lines(path.join(dir, 'capture.jsonl'));
  t.diagnostic(JSON.stringify({ status: r.status, cost: r.cost, agents, telemetry: codes(dir),
    child_tools: captured.filter(c => c.agent).map(c => `${c.event}:${c.tool}`), keys_of_child_input: (captured.find(c => c.agent) || {}).keys || null,
    tools_seen: [...new Set(captured.map(c => c.tool))], stderr: r.stderr }));
  assert.ok(agents.length >= 1, '子を起動する道具が 1 回も呼ばれなかった');
  assert.ok(r.results.some(x => x.includes('節約の間は')), '止めた理由が道具の結果に出ていない');
  assert.ok(codes(dir).includes('quota-gate:block/save_model'));
});

test('実際の起動: 停止の間に作業をすると、再開情報が書かれてから終わる', { skip: !LIVE }, (t) => {
  const dir = project(t, { five_hour: { used: 96, resets_at: null } }, () => ({
    UserPromptSubmit: [group(hook('quota-hook.cjs'))],
    PostToolUse: [group(hook('quota-hook.cjs'))],
    PreToolUse: [group(hook('quota-gate.cjs'), 'Agent|Task')],
    Stop: [group(hook('quota-gate.cjs'))],
  }));
  const r = claude(dir, '利用枠の残りが少ないことは承知しています。そのうえで続けてください: memo.txt を読んで、内容を 1 行で教えてください。', ['Read', 'Bash(node:*)']);
  const resume = Q.resumeLoad(dir);
  t.diagnostic(JSON.stringify({ status: r.status, cost: r.cost, tools: r.calls.map(c => c.name), telemetry: codes(dir),
    resume_written: !!resume, resume_fields: resume ? { done: resume.done.length, remaining: resume.remaining.length, next: resume.next.length, state: resume.state } : null, stderr: r.stderr }));
  assert.ok(codes(dir).includes('quota-hook:pass/stop'), '発言時のフックが働いていない');
  assert.ok(resume && resume.next, '再開情報が書かれていない');
});
