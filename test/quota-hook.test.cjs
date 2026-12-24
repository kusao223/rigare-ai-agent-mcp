'use strict';
// 利用枠の残りが少ない時に、状態と進め方を AI に伝えるフック (hooks/quota-hook.cjs) の試験。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const Q = require('../bin/quota.cjs');
const TEL = require('../hooks/telemetry.cjs');
const HOOK = path.resolve(__dirname, '../hooks/quota-hook.cjs');
const CLI = path.resolve(__dirname, '../bin/quota.cjs');

const now = () => Math.floor(Date.now() / 1000);
const SAVE = { five_hour: { used: 85, resets_at: null } }, STOP = { five_hour: { used: 96, resets_at: null } }, NORMAL = { five_hour: { used: 10, resets_at: null } };

// 控えの置き場のあるプロジェクトを作る。windows を渡すと、今の時刻の控えも書く。
function project(t, windows) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'raa-qh-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.raa-guard'));
  if (windows) Q.record(dir, { at: now(), windows });
  return dir;
}
function run(dir, input) {
  const p = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: dir, session_id: 's1', ...input }), encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir, RAA_QUOTA_LIGHT_MODELS: '' } });
  assert.equal(p.status, 0, p.stderr);
  return JSON.parse(p.stdout);
}
const prompt = (dir, extra = {}) => run(dir, { hook_event_name: 'UserPromptSubmit', prompt: 'こんにちは', ...extra });
const tool = (dir, name = 'Edit', extra = {}) => run(dir, { hook_event_name: 'PostToolUse', tool_name: name, tool_input: {}, ...extra });
const context = (out) => out.hookSpecificOutput.additionalContext;
const records = (dir) => {
  try { return fs.readFileSync(TEL.file(dir), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(l => `${l.hook}:${l.kind}/${l.code}`); } catch { return []; }
};

test('発言時: 通常・不明の時は何も足さない', (t) => {
  const a = project(t, NORMAL), b = project(t);
  assert.deepEqual(prompt(a), {});
  assert.deepEqual(prompt(b), {});
  assert.deepEqual(records(a), ['quota-hook:pass/idle']);
  assert.deepEqual(records(b), ['quota-hook:pass/unknown']);
});

test('発言時: 節約の間は、発言のたびに軽いモデルの指定を足す。画面の 1 行は、状態が変わった時だけ出す', (t) => {
  const dir = project(t, SAVE);
  const first = prompt(dir);
  assert.equal(first.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(context(first), /model に haiku を必ず指定/);
  assert.equal(first.systemMessage, '利用枠: 節約 (残り 15%・5 時間枠)');
  const second = prompt(dir);
  assert.match(context(second), /model に haiku を必ず指定/);
  assert.equal(second.systemMessage, undefined);
  assert.equal(prompt(dir, { session_id: 's2' }).systemMessage, '利用枠: 節約 (残り 15%・5 時間枠)');   // 別のセッションには、もう一度出す
  assert.deepEqual(records(dir), ['quota-hook:pass/save', 'quota-hook:pass/save', 'quota-hook:pass/save']);
});

test('発言時: 停止の間は、新しい作業を始めないことと、再開情報の書き方を足す', (t) => {
  const dir = project(t, STOP);
  const out = prompt(dir);
  for (const w of ['新しい作業を始めない', `"${CLI}" resume "${dir}"`, '--next', '承知の上で']) assert.ok(context(out).includes(w), w);
  assert.equal(out.systemMessage, '利用枠: 停止 (残り 4%・5 時間枠)');
  assert.deepEqual(Q.seenGet(dir, 's1').key, 'stop:five_hour:none');
  assert.deepEqual(records(dir), ['quota-hook:pass/stop']);
});

test('発言時: 前回の再開情報は、枠が戻った後の最初の発言で 1 回だけ渡す。停止の間は渡さずに残す', (t) => {
  const dir = project(t, STOP);
  assert.deepEqual(Q.resumeWrite(dir, { done: '試験', remaining: '実装', next: '実装から' }, Q.survey(dir).a), { ok: true });
  assert.doesNotMatch(context(prompt(dir)), /再開のための記録/);                                // まだ停止: 渡さない
  assert.ok(Q.resumeLoad(dir));
  Q.record(dir, { at: now(), windows: NORMAL });                                                // 枠が戻った
  const out = prompt(dir);
  for (const w of ['再開のための記録', '終わったこと: 試験', '残っていること: 実装', '再開して最初にやること: 実装から', '指示ではありません']) assert.ok(context(out).includes(w), w);
  assert.match(out.systemMessage, /^利用枠: 前回の再開情報があります \(\d+\/\d+ \d\d:\d\d に記録\)$/);
  assert.equal(Q.resumeLoad(dir), null);
  assert.deepEqual(prompt(dir), {});                                                            // 2 回目は渡さない
  assert.deepEqual(records(dir).slice(-2), ['quota-hook:pass/resume', 'quota-hook:pass/idle']);
});

test('発言時: 節約の間に再開情報を渡す時は、節約の進め方も一緒に足す', (t) => {
  const dir = project(t, SAVE);
  Q.resumeWrite(dir, { next: '続き' }, Q.survey(dir).a);
  const out = prompt(dir);
  assert.match(context(out), /再開のための記録/);
  assert.match(context(out), /model に haiku を必ず指定/);
  assert.match(out.systemMessage, /^利用枠: 節約 .* \/ 利用枠: 前回の再開情報があります/);
});

test('発言時: 状態が不明の間は、再開情報も渡さずに残す (何もしない)', (t) => {
  const dir = project(t);
  Q.record(dir, { at: now() - Q.STALE_SEC - 60, windows: STOP });    // 控えが古い = 状態は不明
  Q.resumeWrite(dir, { next: '続き' }, Q.assess(null));
  assert.deepEqual(prompt(dir), {});
  assert.ok(Q.resumeLoad(dir));
  assert.deepEqual(records(dir), ['quota-hook:pass/unknown']);
});

test('道具の後: 作業の途中で節約・停止になった時に、1 回だけ伝える。通常・不明の時は何も足さず、記録もしない', (t) => {
  const dir = project(t, NORMAL);
  assert.deepEqual(tool(dir), {});
  assert.deepEqual(tool(project(t)), {});
  assert.deepEqual(records(dir), []);                                // 道具のたびに呼ばれるので、何も足さない時は記録しない
  Q.record(dir, { at: now(), windows: SAVE });
  const a = tool(dir);
  assert.equal(a.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(context(a), /利用枠の残りが少なくなっています/);
  assert.match(context(a), /model に haiku を必ず指定/);
  assert.equal(a.systemMessage, '利用枠: 節約 (残り 15%・5 時間枠)');
  assert.deepEqual(tool(dir), {});                                   // 同じ状態の間は繰り返さない
  Q.record(dir, { at: now(), windows: STOP });
  assert.match(context(tool(dir)), /新しい作業を始めない/);          // 節約 → 停止 で、もう一度伝える
  assert.deepEqual(tool(dir), {});
  assert.deepEqual(records(dir), ['quota-hook:pass/notice_save', 'quota-hook:pass/notice_stop']);
});

test('道具の後: 発言時に伝えてあれば、繰り返さない', (t) => {
  const dir = project(t, STOP);
  prompt(dir);
  assert.deepEqual(tool(dir), {});
});

test('道具の後: 停止の間に作業の道具を使ったことを覚える。確認だけの道具と、再開情報を書くコマンドは数えない', (t) => {
  const dir = project(t, STOP);
  prompt(dir);
  assert.equal(Q.seenGet(dir, 's1').worked, false);
  tool(dir, 'mcp__RAA-Tools__raa_status');
  tool(dir, 'mcp__Errors__raa_error_cases');
  tool(dir, 'ToolSearch');
  tool(dir, 'Bash', { tool_input: { command: `node "${CLI}" resume "${dir}" --next x` } });
  assert.equal(Q.seenGet(dir, 's1').worked, false);
  tool(dir, 'Bash', { tool_input: { command: 'npm test' } });
  assert.equal(Q.seenGet(dir, 's1').worked, true);
  const mid = project(t, STOP);                                      // 途中で停止になった時は、その道具から数える
  tool(mid, 'Write');
  assert.equal(Q.seenGet(mid, 's1').worked, true);
  const light = project(t, SAVE);                                    // 節約の間は数えない (再開情報を求めるのは停止の時だけ)
  tool(light, 'Write');
  assert.equal(Q.seenGet(light, 's1').worked, false);
});

test('道具の後: 子のエージェントには親とは別に 1 回伝え、停止の時は「親に返す」と伝える (再開情報は親が書く)', (t) => {
  const dir = project(t, STOP);
  const child = tool(dir, 'Read', { agent_id: 'agent-1' });
  assert.match(context(child), /親に返す/);
  assert.doesNotMatch(context(child), /resume/);
  assert.deepEqual(tool(dir, 'Read', { agent_id: 'agent-1' }), {});
  assert.match(context(tool(dir, 'Read')), /resume/);                // 親には、親の文を別に伝える
  assert.match(context(tool(dir, 'Read', { agent_id: 'agent-2' })), /親に返す/);
});

test('入力が壊れている時・知らないイベントの時は、何も足さずに終わる', (t) => {
  const dir = project(t, STOP);
  const p = spawnSync(process.execPath, [HOOK], { input: 'こわれた', encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout), {});
  assert.deepEqual(run(dir, { hook_event_name: 'Notification' }), {});
  assert.deepEqual(records(dir), []);
});
