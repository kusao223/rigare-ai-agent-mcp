#!/usr/bin/env node
'use strict';
/*
  「究極並列実行」の UserPromptSubmit フック。AI の判断を挟まず、利用者の言葉で動く。
    「究極並列実行で進めて」「この 3 件を究極並列実行して」 → 上限を実測し、進め方を AI への指示文に足す
  説明・質問・否定・条件の中で触れただけ (「究極並列実行とは」「究極並列実行はしないで」) では動かない。
  同時に動かす数の上限は、bin/parallel.cjs が機械の余力から決める (決める場所はそこ 1 か所)。
*/
const fs = require('node:fs');
const path = require('node:path');
const P = require('../bin/parallel.cjs');
const telemetry = require('./telemetry.cjs');

const KEY = '究極並列実行';
const NOT = /とは|って何|と言|という|しない|せず|やめ|禁止|不要|使わない|場合|したら/;
const Q = require('../bin/quota.cjs');
const WHY = { cap: '全体の上限', cpu: 'コア数', memory: '空きメモリ', swap: 'スワップの使用量が多い', unreadable: '余力を読めなかった', quota: '利用枠の残りが少ない' };
// 利用枠の状態ごとに、指示文へ足す 1 行。読めていない時は「通常」と書かない。
const QUOTA_NOTE = {
  normal: '利用枠の状態: 通常。',
  save: '利用枠の状態: 節約 (残りが 20% 以下)。同時に動かす数は 2 までにしています。',
  stop: '利用枠の状態: 停止 (残りが 5% 以下)。新しい作業を始める前に、残りが少ないことを利用者に伝えること。',
  unknown: '利用枠の状態: 不明 (読めていません。上限は下げていません)。',
};
const CLI = path.join(__dirname, '..', 'bin', 'parallel.cjs');

function triggered(prompt) {
  if (prompt.startsWith('<')) return false;
  return prompt.split(/[。！!？?\n]+/).some(s => s.includes(KEY) && !NOT.test(s));
}

// 画面に出す 1 行と、AI への指示文を組み立てる。
function compose(lim, root) {
  const line = `${KEY}: 同時に動かす上限は ${lim.limit} (${WHY[lim.reason] || lim.reason})`;
  const cmd = `node "${CLI}"`;
  const text = [
    `利用者が「${KEY}」を指示しました。次の手順で進めること。`,
    `この機械で同時に動かす上限は ${lim.limit} です (理由: ${WHY[lim.reason] || lim.reason})。同時に動かす数は、必ずこの上限以下にすること。`,
    QUOTA_NOTE[lim.quota] || QUOTA_NOTE.unknown,
    ...(lim.limit === 1 ? ['上限が 1 なので、今は並列になりません。作業は 1 つずつ順に進め、そのことを利用者に伝えること。'] : []),
    '1. 計画を JSON ファイルに書く。形は {"failure":"abort","tasks":[{"id":"…","title":"…","dependencies":["…"],"minutes":数}]}。依存のキーは dependencies だけ。',
    '   "failure" は必須: "abort" (1 つ落ちたら残りを始めない) か "continue" (独立した作業は続ける) を選ぶ。',
    `2. 計画を検査する: ${cmd} plan <計画のファイル>`,
    `3. 作業場を作る: ${cmd} prepare "${root}" <この回の名前> <計画のファイル>  (親に未コミットの変更があると作れない)`,
    '4. 子は、自分の作業場の中だけで作業する。作業場の外への書き込みと、変更を消す git の操作は止められる。',
    `5. 結果を締める: ${cmd} settle <計画のファイル> <結果のファイル>  (結果の形は {"id":"done"} か {"id":"failed"}。全部 done の時だけ完了。失敗が無くても、結果の無い作業があれば完了ではない)`,
    `6. 終わったら片付ける: ${cmd} cleanup "${root}" <この回の名前>  (変更が残っている子は取り除かれない)`,
    '検査や作成で出た警告と誤りは、言い換えずに、そのまま利用者に伝えること。',
  ].join('\n');
  return { line, text };
}

function handle(input, deps = {}) {
  const root = deps.root || process.env.CLAUDE_PROJECT_DIR || (input && input.cwd) || process.cwd();
  try {
    if (!triggered(String((input && input.prompt) || ''))) { telemetry.record(root, 'parallel-hook', 'pass', 'idle'); return {}; }
    const m = (deps.measure || P.measure)();
    try { m.quota = (deps.quota || (() => Q.status(root).state))(); } catch { /* 読めなければ不明として進む */ }
    const lim = P.computeLimit(m);
    if (!lim.ok) throw new Error('limit');
    const { line, text } = compose(lim, root);
    telemetry.record(root, 'parallel-hook', 'pass', 'triggered');
    return { systemMessage: line, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } };
  } catch {
    telemetry.record(root, 'parallel-hook', 'error', 'failed');
    return { systemMessage: `${KEY}: 準備に失敗しました`,
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `${KEY}の準備に失敗しました。成功したと報告しないこと。失敗したことを利用者に伝えること。` } };
  }
}

module.exports = { triggered, compose, handle };
if (require.main === module) {
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch {}
  process.stdout.write(JSON.stringify(handle(input)));
}
