#!/usr/bin/env node
'use strict';
/*
  利用枠の残りが少ない時に止めるフック。伝えるのは quota-hook.cjs、止めるのはここ。
    PreToolUse (Agent・Task) … 節約の間は、軽いモデルを指定した子だけを通す。停止の間は、子を起動させない。
    Stop                     … 停止の間に作業をしたのに、再開情報が無いまま終わる時に、1 回だけ差し戻す。
  親の道具は止めない。状態が通常・不明の時は止めない。
  RAA_QUOTA_GATE=0 で、止める動きを切れる (伝える動きは残る)。門の中の例外では止めない。
  判定・文面・控えは bin/quota.cjs に置く。
*/
const fs = require('node:fs');
const Q = require('../bin/quota.cjs');
const telemetry = require('./telemetry.cjs');

const CHILD_TOOLS = new Set(['Agent', 'Task']);          // 子のエージェントを起動する道具 (新旧の名前)
const MAX_BLOCKS = 1;
const rootOf = (input) => process.env.CLAUDE_PROJECT_DIR || (input && input.cwd) || process.cwd();
const nowSec = () => Math.floor(Date.now() / 1000);
const off = () => process.env.RAA_QUOTA_GATE === '0';
const pass = (code) => ({ out: {}, kind: 'pass', code });

function onChild(input, now = nowSec()) {
  if (!CHILD_TOOLS.has(String(input.tool_name || ''))) return { out: {} };        // 子を起動しない道具: 何もせず、記録もしない
  if (off()) return { out: {}, kind: 'fallback', code: 'disabled' };
  const { a } = Q.survey(rootOf(input), now), light = Q.lightModels();
  const v = Q.childVerdict(a.state, input.tool_input, light);
  if (!v) return pass(a.state === 'unknown' ? 'unknown' : 'ok');
  return { out: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: Q.denyText(v, a, light) } }, kind: 'block', code: v };
}

function onStop(input, now = nowSec()) {
  const { home, a } = Q.survey(rootOf(input), now);
  if (a.state !== 'stop') return pass('idle');
  if (off()) return { out: {}, kind: 'fallback', code: 'disabled' };
  const key = Q.episode(a), id = Q.who(input), seen = Q.seenGet(home, id);
  if (!seen || seen.key !== key) {                                                 // まだ伝えていない: 止めずに、画面に出す
    Q.seenPut(home, id, { key, at: now, worked: false, blocks: 0 });
    return { out: { systemMessage: Q.headline(a) + '。次の依頼の前に確かめてください。' }, kind: 'pass', code: 'first_seen' };
  }
  if (!seen.worked) return pass('no_work');                                        // 答えただけの応答
  const r = Q.resumeLoad(home, now);
  if (r && r.at >= seen.at) return pass('resumed');                                // 伝えた後に書いてある
  if (input.stop_hook_active) return pass('loop_guard');                           // 差し戻した直後の終了
  if ((seen.blocks || 0) >= MAX_BLOCKS) {
    return { out: { systemMessage: '利用枠: 停止の間に作業をしましたが、再開情報は書かれないまま終わりました。' }, kind: 'fallback', code: 'gave_up' };
  }
  Q.seenPut(home, id, { ...seen, blocks: (seen.blocks || 0) + 1 });
  return { out: { decision: 'block', reason: `${Q.headline(a)}。作業をしたのに、再開情報が書かれていません。終える前に書いてください: ${Q.resumeCommand(home)} ${Q.RESUME_NOTE}` },
    kind: 'block', code: 'no_resume' };
}

module.exports = { onChild, onStop };
if (require.main === module) {
  let input = {};
  try { const j = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); if (j && typeof j === 'object') input = j; } catch {}
  let r = { out: {} };
  try {
    if (input.hook_event_name === 'PreToolUse') r = onChild(input);
    else if (input.hook_event_name === 'Stop') r = onStop(input);
  } catch { r = { out: {}, kind: 'fallback', code: 'failed' }; }                   // 門の中の例外では止めない
  if (r.kind) telemetry.record(rootOf(input), 'quota-gate', r.kind, r.code);
  process.stdout.write(JSON.stringify(r.out));
}
