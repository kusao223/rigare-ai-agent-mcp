'use strict';
// テスト駆動の強制の、終了時の門の試験。止める例には、止めない対を置く。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const T = require('../bin/tdd.cjs');
const TEL = require('../hooks/telemetry.cjs');
const GATE = path.resolve(__dirname, '../hooks/tdd-gate.cjs');

const GOOD = { root_cause: '再現の記録 logs/repro-1.log', fix: 'src/auth/otp.ts を直した', unit_test: 'src/auth/otp.test.ts 12 件', deploy: '配備の記録 deploy-1.log', browser_verify: '画面の操作の記録 shot-1.png' };
const H = 3600 * 1000;
const CLAIM = '実装しました。テストは全て合格しました。', PLAIN = '実装を進めました。到達は途中です。', NEGATED = '矢印 3 本のうち 1 本を確認。完璧には達していません。';
const ago = (ms) => new Date(Date.now() - ms).toISOString();

function project(t, arrows = 3) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'raa-tg-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'docs', 'a.md'), ['```mermaid', 'sequenceDiagram', ...Array.from({ length: arrows }, (_, i) => `  A->>B: 操作 ${i + 1}`), '```', ''].join('\n'));
  return dir;
}
const file = (dir, kind) => T.fileOf(dir, kind);
const has = (dir, kind) => fs.existsSync(file(dir, kind));
const put = (dir, kind, obj) => { fs.mkdirSync(path.dirname(file(dir, kind)), { recursive: true }); fs.writeFileSync(file(dir, kind), JSON.stringify(obj)); };
const arm = (dir, since) => put(dir, 'mode', { since: since || new Date().toISOString() });
const blocks = (dir, kind) => JSON.parse(fs.readFileSync(file(dir, kind), 'utf8')).blocks || 0;
function stop(dir, text, extra = {}) {
  const tp = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(tp, [
    { type: 'user', message: { role: 'user', content: '前の依頼' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '前の応答。全て合格しました。' }] } },
    { type: 'user', message: { role: 'user', content: '今回の依頼' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '作業します。' }, { type: 'tool_use', name: 'Bash', input: {} }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: '結果は合格' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');
  const p = spawnSync(process.execPath, [GATE], { input: JSON.stringify({ transcript_path: tp, cwd: dir, ...extra }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  assert.equal(p.status, 0, p.stderr);
  return JSON.parse(p.stdout);
}
const gateRecords = (dir) => fs.readFileSync(TEL.file(dir), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(l => l.hook === 'tdd-gate').map(l => `${l.kind}/${l.code}`);

test('状態が無い時は、肯定の宣言があっても何もしない', (t) => {
  const dir = project(t);
  assert.deepEqual(stop(dir, CLAIM), {});
  assert.deepEqual(gateRecords(dir), ['pass/idle']);
});

test('① 全部そろっていれば、目印を片付けて通す (肯定の宣言も通る。範囲と証跡は残す)', (t) => {
  const dir = project(t, 2);
  arm(dir); put(dir, 'wordban', { since: new Date().toISOString() });
  T.freeze(dir, 'docs'); T.record(dir, 'a.md#1', GOOD); T.record(dir, 'a.md#2', GOOD); T.report(dir);
  assert.deepEqual(stop(dir, CLAIM), {});
  assert.deepEqual(['mode', 'wordban', 'incomplete', 'scope', 'evidence'].map(k => has(dir, k)), [false, false, false, true, true]);
  assert.deepEqual(gateRecords(dir), ['pass/complete']);
});

test('② 肯定の宣言は、有効な未達の記録があっても止める。否定形の報告は止めない', (t) => {
  const dir = project(t);
  arm(dir); T.freeze(dir, 'docs'); T.record(dir, 'a.md#1', GOOD); T.report(dir);
  const out = stop(dir, CLAIM);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /合格/); assert.match(out.reason, /到達 1\/3 本/);
  assert.equal(has(dir, 'mode'), true); assert.equal(has(dir, 'incomplete'), true); assert.equal(blocks(dir, 'mode'), 1);
  assert.deepEqual(stop(dir, NEGATED), {});                                    // 対: 未達の正しい報告
  assert.deepEqual(gateRecords(dir), ['block/claim', 'pass/reported']);
});

test('③ 有効な未達の記録があれば通し、態勢を解いて語の禁止を残す。④ その後も肯定の宣言は止める', (t) => {
  const dir = project(t);
  arm(dir); T.freeze(dir, 'docs'); T.record(dir, 'a.md#1', GOOD); T.report(dir);
  assert.deepEqual(stop(dir, PLAIN), {});
  assert.deepEqual(['mode', 'incomplete', 'wordban'].map(k => has(dir, k)), [false, false, true]);
  assert.ok(typeof JSON.parse(fs.readFileSync(file(dir, 'wordban'), 'utf8')).since === 'string');
  assert.deepEqual(stop(dir, PLAIN), {});                                      // ④ 語の禁止だけなら通す
  const out = stop(dir, CLAIM);
  assert.equal(out.decision, 'block'); assert.equal(blocks(dir, 'wordban'), 1);
  assert.deepEqual(stop(dir, PLAIN), {}); assert.equal(blocks(dir, 'wordban'), 0);   // 通したら 0 に戻る
  assert.deepEqual(gateRecords(dir), ['pass/reported', 'pass/wordban', 'block/claim', 'pass/wordban']);
});

test('⑤ 範囲が無ければ、凍結を求めて止める', (t) => {
  const dir = project(t);
  arm(dir);
  const out = stop(dir, PLAIN);
  assert.equal(out.decision, 'block'); assert.match(out.reason, /freeze/); assert.match(out.reason, /凍結/);
  assert.deepEqual(gateRecords(dir), ['block/no_scope']);
});

test('⑥ 未達の記録が無い・期限切れ・値が古い時は、到達を示して止める', (t) => {
  const dir = project(t);
  arm(dir); T.freeze(dir, 'docs'); T.record(dir, 'a.md#1', GOOD);
  const a = stop(dir, PLAIN);
  assert.equal(a.decision, 'block'); assert.match(a.reason, /到達 1\/3 本/); assert.match(a.reason, /report/);
  put(dir, 'incomplete', { reported_at: ago(13 * H), total: 3, done: 1, pct: 33 });   // 期限切れ
  assert.equal(stop(dir, PLAIN).decision, 'block');
  T.report(dir); T.record(dir, 'a.md#2', GOOD);                                       // 記録の後に値が変わった
  assert.equal(stop(dir, PLAIN, { stop_hook_active: true }).decision, 'block');       // 再発火でも素通りさせない
  assert.equal(has(dir, 'mode'), true);
  assert.deepEqual(gateRecords(dir), ['block/incomplete', 'block/incomplete', 'block/incomplete']);
});

test('3 回続けて止めた次は、止めずに通し、理由と到達を画面に出す。目印は消さない', (t) => {
  const dir = project(t);
  arm(dir); T.freeze(dir, 'docs');
  for (const n of [1, 2, 3]) { assert.equal(stop(dir, PLAIN).decision, 'block'); assert.equal(blocks(dir, 'mode'), n); }
  const out = stop(dir, PLAIN);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /^テスト駆動の強制: /); assert.match(out.systemMessage, /未達の記録が無い/); assert.match(out.systemMessage, /到達 0\/3 本/);
  assert.equal(has(dir, 'mode'), true); assert.equal(blocks(dir, 'mode'), 0);
  assert.equal(stop(dir, PLAIN).decision, 'block');                                   // 次はまた止める
  assert.deepEqual(gateRecords(dir), ['block/incomplete', 'block/incomplete', 'block/incomplete', 'fallback/gave_up', 'block/incomplete']);
});

test('3 回続けて止めた次 (肯定の宣言): 裏付けが無いことを画面に出す', (t) => {
  const dir = project(t);
  put(dir, 'wordban', { since: new Date().toISOString() });
  for (let i = 0; i < 3; i++) assert.equal(stop(dir, CLAIM).decision, 'block');
  const out = stop(dir, CLAIM);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /裏付けられていない肯定の宣言/);
  assert.equal(has(dir, 'wordban'), true);
});

test('失効: 24 時間たった態勢と 12 時間たった語の禁止は消え、何もしない', (t) => {
  const dir = project(t);
  arm(dir, ago(25 * H)); put(dir, 'wordban', { since: ago(13 * H) });
  assert.deepEqual(stop(dir, CLAIM), {});
  assert.deepEqual([has(dir, 'mode'), has(dir, 'wordban')], [false, false]);
  arm(dir, ago(23 * H));                                                              // 対: 期限の中なら働く
  assert.equal(stop(dir, PLAIN).decision, 'block');
  put(dir, 'mode', { broken: true });                                                 // 中身を読めない目印は態勢と見なさず、消す
  assert.deepEqual(stop(dir, CLAIM), {});
  assert.equal(has(dir, 'mode'), false);
});

test('会話の記録を読めない時は通す', (t) => {
  const dir = project(t);
  arm(dir);
  const run = (payload) => JSON.parse(spawnSync(process.execPath, [GATE], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } }).stdout);
  assert.deepEqual(run({ cwd: dir }), {});
  assert.deepEqual(run({ cwd: dir, transcript_path: path.join(dir, 'none.jsonl') }), {});
  assert.deepEqual(gateRecords(dir), ['fallback/unreadable', 'fallback/unreadable']);
});

test('門は目印を自分では消さず、語の一覧も持たない', () => {
  const src = fs.readFileSync(GATE, 'utf8');
  assert.equal(/unlinkSync|rmSync|rmdirSync/.test(src), false);
  assert.equal(/合格|完璧|問題なし/.test(src.replace(/^\s*(\/\/|\*|\/\*).*$/gm, '').replace(/'[^'\n]*'|`[^`]*`/g, '')), false);
  assert.ok(src.includes("require('./tdd-words.cjs')"));
});
