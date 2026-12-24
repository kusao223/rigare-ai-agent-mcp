'use strict';
// 利用枠の残りが少ない時に止めるフック (hooks/quota-gate.cjs) の試験。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const Q = require('../bin/quota.cjs');
const TEL = require('../hooks/telemetry.cjs');
const HOOK = path.resolve(__dirname, '../hooks/quota-gate.cjs');
const CLI = path.resolve(__dirname, '../bin/quota.cjs');

const now = () => Math.floor(Date.now() / 1000);
const SAVE = { five_hour: { used: 85, resets_at: null } }, STOP = { five_hour: { used: 96, resets_at: null } }, NORMAL = { five_hour: { used: 10, resets_at: null } };
const KEY = 'stop:five_hour:none';

function project(t, windows) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'raa-qg-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.raa-guard'));
  if (windows) Q.record(dir, { at: now(), windows });
  return dir;
}
function run(dir, input, env = {}) {
  const p = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: dir, session_id: 's1', ...input }), encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir, RAA_QUOTA_LIGHT_MODELS: '', RAA_QUOTA_GATE: '', ...env } });
  assert.equal(p.status, 0, p.stderr);
  return JSON.parse(p.stdout);
}
const pre = (dir, tool_input = {}, extra = {}, env = {}) => run(dir, { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input, ...extra }, env);
const stop = (dir, extra = {}, env = {}) => run(dir, { hook_event_name: 'Stop', ...extra }, env);
const denied = (out) => (out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision === 'deny' ? out.hookSpecificOutput.permissionDecisionReason : null);
const records = (dir) => {
  try { return fs.readFileSync(TEL.file(dir), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(l => `${l.hook}:${l.kind}/${l.code}`); } catch { return []; }
};

test('子の起動前: 節約の間は、model が haiku の時だけ通す。指定なし・ほかのモデル・fork は理由を返して止める', (t) => {
  const dir = project(t, SAVE);
  assert.deepEqual(pre(dir, { model: 'haiku', prompt: 'x' }), {});
  const none = pre(dir, { prompt: 'x' });
  assert.equal(none.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.match(denied(none), /^利用枠: 節約 .*model に haiku を指定してください/);
  assert.match(denied(pre(dir, { model: 'opus' })), /model に haiku を指定してください/);
  assert.match(denied(pre(dir, { model: 'haiku', subagent_type: 'fork' })), /fork は親と同じモデル/);
  assert.match(denied(pre(dir, {}, { tool_name: 'Task' })), /model に haiku を指定してください/);      // 古い名前の道具でも同じ
  assert.deepEqual(records(dir), ['quota-gate:pass/ok', 'quota-gate:block/save_model', 'quota-gate:block/save_model', 'quota-gate:block/save_fork', 'quota-gate:block/save_model']);
});

test('子の起動前: 停止の間は、どのモデルでも起動させない。通常・不明の時と、子を起動しない道具は止めない', (t) => {
  const s = project(t, STOP);
  assert.match(denied(pre(s, { model: 'haiku' })), /^利用枠: 停止 .*子のエージェントを起動できません/);
  assert.deepEqual(pre(s, {}, { tool_name: 'Bash' }), {});
  assert.deepEqual(pre(s, {}, { tool_name: 'Edit' }), {});
  assert.deepEqual(records(s), ['quota-gate:block/stop_child']);                                        // ほかの道具は記録もしない
  const n = project(t, NORMAL), u = project(t);
  assert.deepEqual(pre(n, {}), {});
  assert.deepEqual(pre(u, {}), {});                                                                     // 控えが無い = 不明
  assert.deepEqual(records(n), ['quota-gate:pass/ok']);
  assert.deepEqual(records(u), ['quota-gate:pass/unknown']);
});

test('子の起動前: 通すモデルは環境変数で変えられる。RAA_QUOTA_GATE=0 では止めない', (t) => {
  const dir = project(t, SAVE);
  assert.deepEqual(pre(dir, { model: 'sonnet' }, {}, { RAA_QUOTA_LIGHT_MODELS: 'haiku,sonnet' }), {});
  assert.match(denied(pre(dir, {}, {}, { RAA_QUOTA_LIGHT_MODELS: 'haiku,sonnet' })), /haiku か sonnet/);
  assert.deepEqual(pre(dir, {}, {}, { RAA_QUOTA_GATE: '0' }), {});
  assert.deepEqual(records(dir).slice(-1), ['quota-gate:fallback/disabled']);
});

test('終了時: 停止の間に作業をしたのに再開情報が無ければ、1 回だけ差し戻す', (t) => {
  const dir = project(t, STOP);
  Q.seenPut(dir, 's1', { key: KEY, at: now() - 60, worked: true, blocks: 0 });
  const first = stop(dir);
  assert.equal(first.decision, 'block');
  for (const w of ['利用枠: 停止', '再開情報が書かれていません', `"${CLI}" resume "${dir}"`, '--next']) assert.ok(first.reason.includes(w), w);
  assert.deepEqual(stop(dir, { stop_hook_active: true }), {});                 // 差し戻した直後の終了は通す (繰り返さない)
  const later = stop(dir);                                                     // 次の応答でも、もう差し戻さない
  assert.equal(later.decision, undefined);
  assert.match(later.systemMessage, /再開情報は書かれないまま/);
  assert.deepEqual(records(dir), ['quota-gate:block/no_resume', 'quota-gate:pass/loop_guard', 'quota-gate:fallback/gave_up']);
});

test('終了時: 伝えた後に再開情報が書いてあれば通す。伝えるより前の古い記録では通さない', (t) => {
  const ok = project(t, STOP);
  Q.seenPut(ok, 's1', { key: KEY, at: now() - 60, worked: true, blocks: 0 });
  assert.deepEqual(Q.resumeWrite(ok, { next: '続き' }, Q.survey(ok).a), { ok: true });
  assert.deepEqual(stop(ok), {});
  assert.deepEqual(records(ok), ['quota-gate:pass/resumed']);
  const old = project(t, STOP);
  Q.resumeWrite(old, { next: '前の記録' }, Q.survey(old).a, now() - 3600);
  Q.seenPut(old, 's1', { key: KEY, at: now() - 60, worked: true, blocks: 0 });
  assert.equal(stop(old).decision, 'block');
});

test('終了時: 作業をしていない時・通常や節約の時は差し戻さない。まだ伝えていない時は、画面に 1 行出して通す', (t) => {
  const idle = project(t, STOP);
  Q.seenPut(idle, 's1', { key: KEY, at: now() - 60, worked: false, blocks: 0 });
  assert.deepEqual(stop(idle), {});                                            // 答えただけの応答
  assert.deepEqual(stop(project(t, SAVE)), {});
  assert.deepEqual(stop(project(t, NORMAL)), {});
  assert.deepEqual(stop(project(t)), {});
  assert.deepEqual(records(idle), ['quota-gate:pass/no_work']);
  const fresh = project(t, STOP);
  const out = stop(fresh);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /^利用枠: 停止 \(残り 4%・5 時間枠\)/);
  assert.equal(Q.seenGet(fresh, 's1').key, KEY);
  assert.deepEqual(records(fresh), ['quota-gate:pass/first_seen']);
});

test('終了時: RAA_QUOTA_GATE=0 では差し戻さない', (t) => {
  const dir = project(t, STOP);
  Q.seenPut(dir, 's1', { key: KEY, at: now() - 60, worked: true, blocks: 0 });
  assert.deepEqual(stop(dir, {}, { RAA_QUOTA_GATE: '0' }), {});
  assert.deepEqual(records(dir), ['quota-gate:fallback/disabled']);
});

test('入力が壊れている時・知らないイベントの時は、止めずに終わる', (t) => {
  const dir = project(t, STOP);
  const p = spawnSync(process.execPath, [HOOK], { input: 'こわれた', encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout), {});
  assert.deepEqual(run(dir, { hook_event_name: 'Notification' }), {});
  assert.deepEqual(records(dir), []);
});
