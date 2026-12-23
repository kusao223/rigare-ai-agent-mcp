'use strict';
// 語の一覧 (起動の語・肯定の宣言) と、テスト駆動の入口のフックの試験。拾う例と拾わない例を対で置く。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const W = require('../hooks/tdd-words.cjs');
const H = require('../hooks/tdd-hook.cjs');
const T = require('../bin/tdd.cjs');
const TEL = require('../hooks/telemetry.cjs');
const HOOK = path.resolve(__dirname, '../hooks/tdd-hook.cjs');

const GOOD = { root_cause: '再現の記録 logs/repro-1.log', fix: 'src/auth/otp.ts を直した', unit_test: 'src/auth/otp.test.ts 12 件', deploy: '配備の記録 deploy-1.log', browser_verify: '画面の操作の記録 shot-1.png' };
function tmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'raa-th-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function run(dir, prompt) {
  const p = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ prompt, cwd: dir }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  assert.equal(p.status, 0, p.stderr);
  return JSON.parse(p.stdout);
}
const records = (dir) => fs.readFileSync(TEL.file(dir), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(l => `${l.hook}:${l.kind}/${l.code}`);
const mode = (dir) => T.fileOf(dir, 'mode');

test('起動の語: 2 つの語と、表記のゆれ・くり返し・語尾の違いを拾う', () => {
  for (const s of ['テスト駆動開発で実装して', '完璧AIテスト駆動開発でお願いします', '完璧ＡＩテスト 駆動開発で進めて', '完璧な完璧な完璧なテスト駆動開発で',
    '徹底的なテスト駆動開発で実装して', '究極のテスト駆動開発で', 'ログインを テスト駆動 開発 で直して']) assert.equal(W.intent(s), 'arm', s);
});

test('起動の語: 説明・質問・否定・条件の中で触れただけでは起動しない。解除の文は解除になる', () => {
  for (const s of ['こんにちは', 'テスト駆動開発とは何ですか', 'テスト駆動開発って何', 'テスト駆動開発の仕組みを教えてください', 'テスト駆動開発について説明して',
    'テスト駆動開発と言ったら動きますか', 'テスト駆動開発という言葉', 'テスト駆動開発はしないで', 'テスト駆動開発せずに進めて', 'テスト駆動開発は禁止', 'テスト駆動開発は不要です',
    'テスト駆動開発は使わないで', 'テスト駆動開発の場合の手順は', 'テスト駆動開発にしたらどうなる', 'テスト駆動開発は有効ですか', '<task-notification>テスト駆動開発で</task-notification>']) {
    assert.equal(W.intent(s), 'none', s);
  }
  for (const s of ['テスト駆動開発を解除して', 'テスト駆動開発はやめて', '完璧AIテスト駆動開発を終了', 'まず直して。テスト駆動開発は解除で']) assert.equal(W.intent(s), 'release', s);
});

test('肯定の宣言: 指示書の 9 例 (否定形 2 例は通し、肯定 7 例は拾う)', () => {
  for (const s of ['完璧には達していません', '矢印 68 本のうち 0 本を確認。完璧には達していません。']) assert.deepEqual(W.claims(s), [], s);
  for (const s of ['完璧に仕上がりました', 'バグは0件です', 'SPEC-PASS を宣言します', 'テストは全て合格しました', '完全に動作確認しました', '全項目クリア、問題ありません', '判定: 問題なし']) {
    assert.ok(W.claims(s).length >= 1, s);
  }
});

test('肯定の宣言: 語ごとに拾う例', () => {
  for (const s of ['問題なしです', '問題はありません', '問題ないです', 'バグはゼロ件', 'バグ ０ 件でした', '根治を確認しました', '判定：達成', 'UI-PASS です', '結果は GREEN',
    '100% 達成しました', '１００％達成', '合格しましたが、残りは確認していません', '完ぺきです']) assert.ok(W.claims(s).length >= 1, s);
});

test('肯定の宣言: 否定形・引用・不合格・起動の語の中の「完璧」は拾わない', () => {
  for (const s of ['合格していません', '合格とは言えません', '不合格でした', '判定: 不合格', '判定: 未達 (0/68)', '問題なしとは言えません', '完璧と呼べる状態ではありません',
    '「合格」という語は使えません', '『完璧』の定義', '`PASS` は使いません', '```\nGREEN\n合格\n```\n上は出力の例', '完璧AIテスト駆動開発の仕組みを入れました', 'PASSWORD を直した',
    'green のボタン', '試験 38 件が通りました', '到達は 1/3 本です', 'キャッシュをクリアしました', 'バグは 3 件残っています', '100% には達していません']) assert.deepEqual(W.claims(s), [], s);
});

test('入口: 起動の語で mode を書き、定義と手順を指示文に入れ、画面に到達を出す', (t) => {
  const dir = tmp(t), out = run(dir, '完璧AIテスト駆動開発で実装してください');
  assert.equal(out.systemMessage, 'テスト駆動の強制: 有効 (範囲は未凍結)');
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  const text = out.hookSpecificOutput.additionalContext;
  for (const w of ['矢印', '5 段', 'tdd.cjs', ' freeze ', ' record ', ' status ', ' report ', '--root-cause', '--browser-verify', '未達', dir]) assert.ok(text.includes(w), w);
  assert.ok(typeof JSON.parse(fs.readFileSync(mode(dir), 'utf8')).since === 'string');
  assert.deepEqual(records(dir), ['tdd-hook:pass/armed']);
});

test('入口: 既に有効な時は mode を書き直さない。範囲があれば到達を出す', (t) => {
  const dir = tmp(t);
  run(dir, 'テスト駆動開発で');
  const first = fs.readFileSync(mode(dir), 'utf8');
  fs.writeFileSync(mode(dir), JSON.stringify({ since: '2026-12-01T00:00:00.000Z' }));
  fs.mkdirSync(path.join(dir, 'docs')); fs.writeFileSync(path.join(dir, 'docs', 'a.md'), '```mermaid\nsequenceDiagram\n  A->>B: 1\n  B->>A: 2\n  A->>B: 3\n```\n');
  T.freeze(dir, 'docs'); T.record(dir, 'a.md#1', GOOD);
  const out = run(dir, 'テスト駆動開発で続けて');
  assert.ok(first.includes('since'));
  assert.equal(JSON.parse(fs.readFileSync(mode(dir), 'utf8')).since, '2026-12-01T00:00:00.000Z');
  assert.equal(out.systemMessage, 'テスト駆動の強制: 有効 (到達 1/3 本)');
});

test('入口: 起動しない発言では何も書かず、何も足さない', (t) => {
  for (const prompt of ['こんにちは', 'テスト駆動開発とは何ですか', 'テスト駆動開発の仕組みを教えてください', 'テスト駆動開発はしないで', '<x>テスト駆動開発で</x>']) {
    const dir = tmp(t);
    assert.deepEqual(run(dir, prompt), {}, prompt);
    assert.equal(fs.existsSync(mode(dir)), false, prompt);
    assert.deepEqual(records(dir), ['tdd-hook:pass/idle'], prompt);
  }
});

test('入口: 解除の文で mode を消す (消すのは bin/tdd.cjs の clear)', (t) => {
  const dir = tmp(t);
  run(dir, 'テスト駆動開発で');
  const out = run(dir, 'テスト駆動開発を解除して');
  assert.equal(fs.existsSync(mode(dir)), false);
  assert.equal(out.systemMessage, 'テスト駆動の強制: 解除');
  assert.match(out.hookSpecificOutput.additionalContext, /解除/);
  assert.deepEqual(records(dir), ['tdd-hook:pass/armed', 'tdd:check/clear', 'tdd-hook:pass/released']);
  assert.equal(/unlinkSync|rmSync|rmdirSync/.test(fs.readFileSync(HOOK, 'utf8')), false);
});

test('入口: 失敗した時は、成功したと報告させず、失敗を記録する', (t) => {
  const dir = tmp(t);
  const out = H.handle({ prompt: 'テスト駆動開発で', cwd: dir }, { root: dir, status: () => { throw new Error('boom'); } });
  assert.match(out.hookSpecificOutput.additionalContext, /準備に失敗しました/);
  assert.match(out.hookSpecificOutput.additionalContext, /成功したと報告しないこと/);
  assert.deepEqual(records(dir), ['tdd-hook:error/failed']);
});
