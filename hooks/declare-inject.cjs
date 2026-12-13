#!/usr/bin/env node
'use strict';
// RAA UserPromptSubmit フック:
//   (1) 応答を「作業開始宣言」で始めるよう文脈に注入する
//   (2) 続けて「何をやるのか」が一目で分かる作業ヘッダを書かせる
// Claude Code は stdin に JSON を渡すが、本フックは中身に依存しない。
//
// 無効化: RAA_WORKPLAN=0 (宣言だけに戻す)
// 文面変更: RAA_DECLARATION
const DECL = process.env.RAA_DECLARATION || 'Rigare AI Agentで作業を開始します。';
const WANT_PLAN = process.env.RAA_WORKPLAN !== '0';

const PLAN_SPEC = [
  '',
  'その直後に、これから何をするのかが分かる作業ヘッダを次の 3 行で書くこと',
  '(コードブロックに入れてよい。値は実際の作業に合わせて具体的に書く):',
  '',
  '実行モード: フォアグラウンド | バックグラウンド',
  'スコープ: CHANGE=<変更する対象> ; NOT_CHANGE=<触らない対象> ; BUDGET=<=N lines',
  '適用ルール: <適用する規約を + で連結>',
  '',
  '- CHANGE はファイル名・関数名まで具体に書く。「改善する」のような上限のない動詞は使わない。',
  '- NOT_CHANGE には、近くにあるが今回は触らないものを書く。',
  '- 調べるだけ・答えるだけの応答でも、その旨を CHANGE に書いて 3 行とも必ず出す。',
].join('\n');

let buf = '';
process.stdin.on('data', c => (buf += c));
process.stdin.on('end', () => {
  const head = `この応答は、必ず最初の行に次の一文だけを書いて開始すること（前置き・記号・コードブロックを付けない）: ${DECL}`;
  const out = {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: WANT_PLAN ? head + '\n' + PLAN_SPEC : head,
    },
  };
  process.stdout.write(JSON.stringify(out));
});
process.stdin.on('error', () => process.stdout.write('{}'));
