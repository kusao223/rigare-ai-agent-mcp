'use strict';
// 範囲の凍結・証跡・未達の記録の試験。どの拒否にも「正しい入力は通る」対を置く。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const T = require('../bin/tdd.cjs');
const TEL = require('../hooks/telemetry.cjs');
const CLI = path.resolve(__dirname, '../bin/tdd.cjs');

const DIAGRAM = (n) => ['# 使用場面', '', '```mermaid', 'sequenceDiagram', '  participant U as 利用者', '  Note over U: 注記は矢印ではない',
  ...Array.from({ length: n }, (_, i) => `  U->>S: 操作 ${i + 1}`), '```', '', '```mermaid', 'flowchart LR', '  A-->B: これは数えない', '```', ''].join('\n');
const GOOD = { root_cause: '再現の記録 logs/repro-1.log', fix: 'src/auth/otp.ts を直した', unit_test: 'src/auth/otp.test.ts 12 件', deploy: '配備の記録 deploy-1.log', browser_verify: '画面の操作の記録 shot-1.png' };
const H = 3600 * 1000, T0 = Date.UTC(2026, 11, 22, 0, 0, 0);

function tmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'raa-tdd-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function project(t, arrows = 3) {
  const root = tmp(t);
  fs.mkdirSync(path.join(root, 'docs', 'uc'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'uc', 'a.md'), DIAGRAM(arrows));
  return root;
}
const store = (root, name) => path.join(root, '.raa-guard', 'tdd', name);
const records = (root) => fs.readFileSync(TEL.file(root), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(l => `${l.hook}:${l.kind}/${l.code}`);

test('凍結: 矢印だけを数え、測定日・出所・一覧を残す', (t) => {
  const root = project(t, 3);
  const r = T.freeze(root, 'docs/uc', { now: T0 });
  assert.equal(r.ok, true);
  assert.equal(r.total, 3);
  const saved = JSON.parse(fs.readFileSync(store(root, 'scope.json'), 'utf8'));
  assert.equal(saved.frozen_at, new Date(T0).toISOString());
  assert.equal(saved.source, path.join('docs', 'uc'));
  assert.deepEqual(saved.arrows, ['a.md#1', 'a.md#2', 'a.md#3']);
});

test('凍結: 無いフォルダ・根の外・リンクで外を指すフォルダ・根そのもの・矢印 0 本は、保存せずに拒否する', (t) => {
  const root = project(t, 2), outside = tmp(t);
  fs.mkdirSync(path.join(outside, 'uc')); fs.writeFileSync(path.join(outside, 'uc', 'x.md'), DIAGRAM(5));
  fs.symlinkSync(path.join(outside, 'uc'), path.join(root, 'docs', 'link'));
  fs.mkdirSync(path.join(root, 'docs', 'empty')); fs.writeFileSync(path.join(root, 'docs', 'empty', 'n.md'), '# 図なし\n');
  assert.equal(T.freeze(root, 'docs/none', { now: T0 }).error, 'no_source');
  assert.equal(T.freeze(root, path.join(outside, 'uc'), { now: T0 }).error, 'outside_root');
  assert.equal(T.freeze(root, 'docs/link', { now: T0 }).error, 'outside_root');
  assert.equal(T.freeze(root, '.', { now: T0 }).error, 'outside_root');
  assert.equal(T.freeze(root, 'docs/empty', { now: T0 }).error, 'no_arrows');
  assert.equal(fs.existsSync(store(root, 'scope.json')), false);
  assert.equal(T.freeze(root, path.join(root, 'docs', 'uc'), { now: T0 }).ok, true);       // 対: 根の下なら絶対パスでも通る
});

test('凍結: 後から減らす凍結は拒否し、増やす凍結は通す', (t) => {
  const root = project(t, 3);
  assert.equal(T.freeze(root, 'docs/uc', { now: T0 }).total, 3);
  fs.writeFileSync(path.join(root, 'docs', 'uc', 'a.md'), DIAGRAM(2));
  assert.equal(T.freeze(root, 'docs/uc', { now: T0 + H }).error, 'shrink_refused');
  assert.equal(JSON.parse(fs.readFileSync(store(root, 'scope.json'), 'utf8')).arrows.length, 3);
  fs.writeFileSync(path.join(root, 'docs', 'uc', 'a.md'), DIAGRAM(5));
  const r = T.freeze(root, 'docs/uc', { now: T0 + 2 * H });
  assert.equal(r.ok, true); assert.equal(r.total, 5);
  fs.mkdirSync(path.join(root, 'docs', 'small')); fs.writeFileSync(path.join(root, 'docs', 'small', 'b.md'), DIAGRAM(9));
  assert.equal(T.freeze(root, 'docs/small', { now: T0 + 3 * H }).error, 'shrink_refused');   // 別のフォルダへのすり替え
});

test('証跡: 5 段そろった時だけ通る。範囲に無い矢印・欠けた段・短い・逃げ表現・長すぎを拒否する', (t) => {
  const root = project(t, 2);
  assert.equal(T.record(root, 'a.md#1', GOOD, { now: T0 }).error, 'no_scope');
  T.freeze(root, 'docs/uc', { now: T0 });
  assert.equal(T.record(root, 'a.md#9', GOOD, { now: T0 }).error, 'unknown_arrow');
  for (const p of T.PHASES) {
    const lack = { ...GOOD }; delete lack[p];
    assert.deepEqual(T.record(root, 'a.md#1', lack, { now: T0 }), { ok: false, error: 'missing_phase', phase: p });
    assert.equal(T.record(root, 'a.md#1', { ...GOOD, [p]: '   ' }, { now: T0 }).error, 'missing_phase');
    assert.equal(T.record(root, 'a.md#1', { ...GOOD, [p]: '短い5文字' }, { now: T0 }).error, 'too_short');
  }
  for (const word of ['該当なし: 読み取りだけの操作', 'なし (配備は要らない)', 'n/a for this arrow', 'N/A のため省く', 'TODO あとで書く予定', '未実施 (時間が無い)', '省略します。軽い変更', 'skip this phase']) {
    assert.deepEqual(T.record(root, 'a.md#1', { ...GOOD, deploy: word }, { now: T0 }), { ok: false, error: 'evasive', phase: 'deploy' }, word);
  }
  assert.equal(T.record(root, 'a.md#1', { ...GOOD, fix: 'あ'.repeat(2000) }, { now: T0 }).error, 'too_long');
  assert.equal(fs.existsSync(store(root, 'evidence.jsonl')), false);
  assert.equal(T.record(root, 'a.md#1', GOOD, { now: T0 }).ok, true);                         // 対
  const lines = fs.readFileSync(store(root, 'evidence.jsonl'), 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 1);
  assert.ok(Buffer.byteLength(lines[0]) < 4096);
});

test('到達率: 5 段そろった矢印だけを数える。空のファイル・壊れた行・手で書いた欠けた行では増えない', (t) => {
  const root = project(t, 2);
  T.freeze(root, 'docs/uc', { now: T0 });
  fs.writeFileSync(store(root, 'evidence.jsonl'), '');
  assert.equal(T.status(root, { now: T0 }).done, 0);
  fs.writeFileSync(store(root, 'evidence.jsonl'), ['こわれた行', '{"arrow":"a.md#1"}', JSON.stringify({ arrow: 'a.md#1', phases: { ...GOOD, deploy: '' } }),
    JSON.stringify({ arrow: 'a.md#1', phases: { ...GOOD, fix: 'なし (直していない)' } }), JSON.stringify({ arrow: 'z.md#1', phases: GOOD }), ''].join('\n'));
  const s0 = T.status(root, { now: T0 });
  assert.equal(s0.done, 0); assert.equal(s0.total, 2); assert.equal(s0.complete, false);
  T.record(root, 'a.md#1', GOOD, { now: T0 }); T.record(root, 'a.md#1', GOOD, { now: T0 });   // 同じ矢印を 2 回書いても 1 本
  const s1 = T.status(root, { now: T0 });
  assert.equal(s1.done, 1); assert.equal(s1.pct, 50); assert.equal(s1.complete, false);
  T.record(root, 'a.md#2', GOOD, { now: T0 });
  const s2 = T.status(root, { now: T0 });
  assert.equal(s2.done, 2); assert.equal(s2.pct, 100); assert.equal(s2.complete, true);
});

test('状態: 測定日と経過日数を返す。出所が消えた時・数え直しと食い違う時は complete にしない', (t) => {
  const root = project(t, 2);
  assert.deepEqual(T.status(root, { now: T0 }), { ok: false, error: 'no_scope' });
  T.freeze(root, 'docs/uc', { now: T0 });
  T.record(root, 'a.md#1', GOOD, { now: T0 }); T.record(root, 'a.md#2', GOOD, { now: T0 });
  const s = T.status(root, { now: T0 + 73 * 24 * H });
  assert.equal(s.frozen_at, new Date(T0).toISOString()); assert.equal(s.age_days, 73);
  assert.equal(s.source_exists, true); assert.equal(s.drift, null); assert.equal(s.complete, true);
  fs.writeFileSync(path.join(root, 'docs', 'uc', 'a.md'), DIAGRAM(4));
  const d = T.status(root, { now: T0 });
  assert.deepEqual(d.drift, { added: 2, removed: 0 }); assert.equal(d.complete, false);
  fs.writeFileSync(path.join(root, 'docs', 'uc', 'a.md'), DIAGRAM(1));
  assert.deepEqual(T.status(root, { now: T0 }).drift, { added: 0, removed: 1 });
  fs.rmSync(path.join(root, 'docs', 'uc'), { recursive: true });
  const gone = T.status(root, { now: T0 });
  assert.equal(gone.source_exists, false); assert.equal(gone.complete, false); assert.equal(gone.total, 2);
});

test('未達の記録: 12 時間以内で、今測り直した値と同じ時だけ有効', (t) => {
  const root = project(t, 3);
  assert.equal(T.report(root, { now: T0 }).error, 'no_scope');
  assert.equal(T.exitValid(root, { now: T0 }), false);
  T.freeze(root, 'docs/uc', { now: T0 });
  assert.equal(T.exitValid(root, { now: T0 }), false);                                        // 記録が無ければ無効
  T.record(root, 'a.md#1', GOOD, { now: T0 });
  const r = T.report(root, { now: T0 });
  assert.equal(r.ok, true); assert.equal(r.done, 1); assert.equal(r.total, 3); assert.equal(r.pct, 33);
  assert.equal(T.exitValid(root, { now: T0 + 12 * H }), true);
  assert.equal(T.exitValid(root, { now: T0 + 12 * H + 1 }), false);                           // 期限切れ
  assert.equal(T.exitValid(root, { now: T0 - 1 }), false);                                    // 未来の日付の記録
  T.record(root, 'a.md#2', GOOD, { now: T0 + H });
  assert.equal(T.exitValid(root, { now: T0 + H }), false);                                    // 値が変わった
  T.report(root, { now: T0 + H });
  assert.equal(T.exitValid(root, { now: T0 + H }), true);
  fs.writeFileSync(store(root, 'incomplete.json'), '');                                       // 空のファイルでは通らない
  assert.equal(T.exitValid(root, { now: T0 + H }), false);
});

test('目印の削除: 指定した種類だけを消す。知らない種類は何も消さずに誤りにする', (t) => {
  const root = project(t, 2);
  T.freeze(root, 'docs/uc', { now: T0 }); T.record(root, 'a.md#1', GOOD, { now: T0 }); T.report(root, { now: T0 });
  fs.writeFileSync(store(root, 'mode.json'), '{}'); fs.writeFileSync(store(root, 'wordban.json'), '{}');
  assert.deepEqual(T.KINDS, ['scope', 'evidence', 'incomplete', 'mode', 'wordban']);
  assert.deepEqual(T.clear(root, ['incomplete', 'bogus']), { ok: false, error: 'unknown_kind' });
  assert.equal(fs.existsSync(store(root, 'incomplete.json')), true);
  assert.deepEqual(T.clear(root, ['incomplete', 'mode']), { ok: true, removed: ['incomplete', 'mode'] });
  assert.deepEqual(fs.readdirSync(store(root, '')).sort(), ['evidence.jsonl', 'scope.json', 'wordban.json']);
  assert.deepEqual(T.clear(root, ['incomplete']), { ok: true, removed: [] });                 // 無いものは数えない
  assert.deepEqual(T.clear(root, T.KINDS), { ok: true, removed: ['scope', 'evidence', 'wordban'] });
  const src = fs.readFileSync(CLI, 'utf8');
  assert.equal((src.match(/unlinkSync|rmSync|rmdirSync/g) || []).length, 1);                  // 消す処理は 1 か所だけ
});

test('記録: 操作名と拒否の符号だけが残り、証跡の文は残らない', (t) => {
  const root = project(t, 1);
  T.freeze(root, 'docs/none', { now: T0 }); T.freeze(root, 'docs/uc', { now: T0 });
  T.record(root, 'a.md#1', { ...GOOD, fix: 'なし (直していない)' }, { now: T0 }); T.record(root, 'a.md#1', GOOD, { now: T0 });
  T.report(root, { now: T0 }); T.clear(root, ['incomplete']);
  assert.deepEqual(records(root), ['tdd:block/no_source', 'tdd:check/freeze', 'tdd:block/evasive', 'tdd:check/record', 'tdd:check/report', 'tdd:check/clear']);
  const raw = fs.readFileSync(TEL.file(root), 'utf8');
  for (const v of Object.values(GOOD)) assert.equal(raw.includes(v), false);
});

test('コマンド: JSON を出し、拒否なら終了コード 1', (t) => {
  const root = project(t, 1);
  const run = (...a) => { const p = spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' }); return { code: p.status, out: JSON.parse(p.stdout) }; };
  assert.equal(run('status', root).code, 1);
  assert.equal(run('freeze', root, 'docs/uc').out.total, 1);
  const bad = run('record', root, 'a.md#1', '--root-cause', GOOD.root_cause, '--fix', GOOD.fix);
  assert.equal(bad.code, 1); assert.equal(bad.out.error, 'missing_phase');
  const ok = run('record', root, 'a.md#1', '--root-cause', GOOD.root_cause, '--fix', GOOD.fix, '--unit-test', GOOD.unit_test, '--deploy', GOOD.deploy, '--browser-verify', GOOD.browser_verify);
  assert.equal(ok.code, 0);
  assert.equal(run('status', root).out.complete, true);
  assert.equal(run('report', root).out.pct, 100);
  assert.deepEqual(run('clear', root, 'incomplete').out, { ok: true, removed: ['incomplete'] });
  assert.equal(run('bogus', root).code, 1);
});
