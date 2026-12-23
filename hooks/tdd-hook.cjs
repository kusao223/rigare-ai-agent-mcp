#!/usr/bin/env node
'use strict';
/*
  テスト駆動の強制の入口 (UserPromptSubmit フック)。AI の判断を挟まず、利用者の言葉で動く。
    「テスト駆動開発で実装して」「完璧AIテスト駆動開発で」 → 態勢 (mode) を張り、定義と手順を AI への指示文に足す
    「テスト駆動開発を解除して」                            → 態勢を解く
  説明・質問・否定・条件の中で触れただけでは動かない。語の判定は tdd-words.cjs に置く。
*/
const fs = require('node:fs');
const path = require('node:path');
const T = require('../bin/tdd.cjs');
const W = require('./tdd-words.cjs');
const telemetry = require('./telemetry.cjs');

const CLI = path.join(__dirname, '..', 'bin', 'tdd.cjs');
const out = (line, text) => ({ systemMessage: line, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } });

function compose(status, root) {
  const cmd = `node "${CLI}"`;
  const reach = status && status.ok ? `到達 ${status.done}/${status.total} 本` : '範囲は未凍結';
  const text = [
    '利用者がテスト駆動開発を指示しました。次の定義と手順で進めること。',
    '定義: シーケンス図の矢印 1 本ごとに、5 段 (①根本原因の確認 ②改修 ③単体テスト ④配備 ⑤ブラウザ操作での確認) の証跡が要る。必要な証跡は 矢印の数 × 5。',
    `今の状態: ${reach}。`,
    `1. 範囲を凍結する: ${cmd} freeze "${root}" <シーケンス図のあるフォルダ>  (後から減らす凍結は拒否される)`,
    `2. 矢印 1 本ごとに実際に 5 段を行い、証跡を残す: ${cmd} record "${root}" <矢印> --root-cause … --fix … --unit-test … --deploy … --browser-verify …`,
    `3. 到達を確かめる: ${cmd} status "${root}"`,
    `4. 全部そろわないまま終える時は、未達を記録する: ${cmd} report "${root}"  そのうえで、未達を未達として利用者に報告する。`,
    '証跡が全部そろうまで、合否を肯定する言葉 (合格・完璧・問題なし など) は使えない。行っていない段を、行ったことにして書かないこと。',
    '対象の範囲を狭めないこと。総量が収まらない時は、範囲を縮めずに、到達をそのまま報告すること。',
  ].join('\n');
  return { line: `テスト駆動の強制: 有効 (${reach})`, text };
}

function handle(input, deps = {}) {
  const root = deps.root || process.env.CLAUDE_PROJECT_DIR || (input && input.cwd) || process.cwd();
  try {
    const what = W.intent((input && input.prompt) || '');
    if (what === 'none') { telemetry.record(root, 'tdd-hook', 'pass', 'idle'); return {}; }
    if (what === 'release') {
      T.clear(root, ['mode']);
      telemetry.record(root, 'tdd-hook', 'pass', 'released');
      return out('テスト駆動の強制: 解除', '利用者がテスト駆動の強制を解除しました。解除したことを利用者に伝えること。');
    }
    const status = (deps.status || T.status)(root);
    const mode = T.fileOf(root, 'mode');
    if (!fs.existsSync(mode)) {
      fs.mkdirSync(path.dirname(mode), { recursive: true });
      fs.writeFileSync(mode, JSON.stringify({ since: new Date().toISOString() }));
    }
    const { line, text } = compose(status, root);
    telemetry.record(root, 'tdd-hook', 'pass', 'armed');
    return out(line, text);
  } catch {
    telemetry.record(root, 'tdd-hook', 'error', 'failed');
    return out('テスト駆動の強制: 準備に失敗しました', 'テスト駆動の強制の準備に失敗しました。成功したと報告しないこと。失敗したことを利用者に伝えること。');
  }
}

module.exports = { compose, handle };
if (require.main === module) {
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch {}
  process.stdout.write(JSON.stringify(handle(input)));
}
