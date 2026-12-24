'use strict';
// 「究極並列実行」の入口のフックの試験: 利用者の言葉で働くこと、説明や否定の中で触れただけでは働かないこと。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const TEL = require('../hooks/telemetry.cjs');
const H = require('../hooks/parallel-hook.cjs');
const HOOK = path.resolve(__dirname, '../hooks/parallel-hook.cjs');

function tmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'raa-ph-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function run(dir, prompt) {
  const p = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ prompt, cwd: dir }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  assert.equal(p.status, 0, p.stderr);
  return JSON.parse(p.stdout);
}
const records = (dir) => fs.readFileSync(TEL.file(dir), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(l => `${l.hook}:${l.kind}/${l.code}`);

test('「究極並列実行」と言われた時に働き、上限の実測値とコマンドを指示文に入れる', (t) => {
  for (const prompt of ['究極並列実行', '究極並列実行で進めてください', 'この 3 件を究極並列実行して。お願いします', 'まず調べて。次に究極並列実行で直して']) {
    const dir = tmp(t), out = run(dir, prompt);
    const m = /^究極並列実行: 同時に動かす上限は (\d+) \((.+)\)$/.exec(out.systemMessage);
    assert.ok(m, prompt + ' → ' + out.systemMessage);
    assert.ok(Number(m[1]) >= 1 && Number(m[1]) <= 8);
    const text = out.hookSpecificOutput.additionalContext;
    assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.ok(text.includes(`上限は ${m[1]}`));
    for (const word of ['parallel.cjs', ' plan ', ' prepare ', ' cleanup ', ' settle ', 'dependencies', 'minutes', '"failure"', 'abort', 'continue', dir]) assert.ok(text.includes(word), word);
    assert.deepEqual(records(dir), ['parallel-hook:pass/triggered']);
  }
});

test('説明・質問・否定・条件の中で触れただけでは働かない', (t) => {
  for (const prompt of ['こんにちは', '究極並列実行とは何ですか', '究極並列実行って何', '究極並列実行と言ったら動きますか', '究極並列実行という仕組みを教えて',
    '究極並列実行はしないで', '究極並列実行せずに進めて', '究極並列実行はやめて', '究極並列実行は禁止', '究極並列実行は不要です', '究極並列実行は使わないで',
    '究極並列実行の場合の上限は', '究極並列実行したらどうなる', '<task-notification>究極並列実行</task-notification>']) {
    const dir = tmp(t);
    assert.deepEqual(run(dir, prompt), {}, prompt);
    assert.deepEqual(records(dir), ['parallel-hook:pass/idle'], prompt);
  }
});

test('上限が 1 の時は、並列にならないことを伝えさせる。2 以上の時は入れない', () => {
  const one = H.compose({ limit: 1, reason: 'swap' }, '/proj');
  assert.match(one.text, /並列になりません/);
  assert.equal(one.line, '究極並列実行: 同時に動かす上限は 1 (スワップの使用量が多い)');
  const four = H.compose({ limit: 4, reason: 'memory' }, '/proj');
  assert.doesNotMatch(four.text, /並列になりません/);
  assert.equal(four.line, '究極並列実行: 同時に動かす上限は 4 (空きメモリ)');
});

test('利用枠の状態を指示文に 1 行入れる。読めない時は「不明」と書き、通常とは書かない', (t) => {
  const save = H.compose({ limit: 2, reason: 'quota', quota: 'save' }, '/proj');
  assert.equal(save.line, '究極並列実行: 同時に動かす上限は 2 (利用枠の残りが少ない)');
  assert.match(save.text, /利用枠の状態: 節約/);
  assert.match(H.compose({ limit: 4, reason: 'memory', quota: 'normal' }, '/proj').text, /利用枠の状態: 通常/);
  const none = H.compose({ limit: 4, reason: 'memory' }, '/proj').text;
  assert.match(none, /利用枠の状態: 不明/);
  assert.doesNotMatch(none, /利用枠の状態: 通常/);
  const GB = 1024 ** 3, roomy = { cores: 16, availBytes: 64 * GB, swapUsed: 0, swapTotal: 0 };
  const dir = tmp(t);
  const stop = H.handle({ prompt: '究極並列実行で', cwd: dir }, { root: dir, measure: () => ({ ...roomy }), quota: () => 'stop' });
  assert.match(stop.hookSpecificOutput.additionalContext, /上限は 1 /);
  assert.match(stop.hookSpecificOutput.additionalContext, /利用枠の状態: 停止/);
  // 利用枠を読む所が失敗しても、準備は失敗にしない (不明として進む)
  const broken = H.handle({ prompt: '究極並列実行で', cwd: dir }, { root: dir, measure: () => ({ ...roomy }), quota: () => { throw new Error('boom'); } });
  assert.match(broken.hookSpecificOutput.additionalContext, /上限は 8 /);
  assert.match(broken.hookSpecificOutput.additionalContext, /利用枠の状態: 不明/);
});

test('実測に失敗した時は、成功したと報告させず、失敗を記録する', (t) => {
  const dir = tmp(t);
  const out = H.handle({ prompt: '究極並列実行で', cwd: dir }, { root: dir, measure: () => { throw new Error('boom'); } });
  assert.match(out.hookSpecificOutput.additionalContext, /準備に失敗しました/);
  assert.match(out.hookSpecificOutput.additionalContext, /成功したと報告しないこと/);
  assert.deepEqual(records(dir), ['parallel-hook:error/failed']);
});
