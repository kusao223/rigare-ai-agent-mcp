#!/usr/bin/env node
'use strict';
/*
  利用枠の残りが少ない時に、その状態と進め方を AI に伝えるフック。止めることはしない (止めるのは quota-gate.cjs)。
    UserPromptSubmit … 節約・停止の間、発言のたびに状態と進め方を足す。
                       前回の再開情報があれば、枠が戻った (状態が通常か節約と読めた) 後の最初の発言で 1 回だけ渡す。
    PostToolUse      … 作業の途中で節約・停止になった時に、1 回だけ伝える。停止の間に作業の道具を使ったことを覚える。
  状態が通常の時は進め方を足さない。状態が不明の時は何もしない (再開情報も渡さずに残す)。
  状態の決め方・文面・控えは bin/quota.cjs に置く。
  PostToolUse は道具のたびに呼ばれるので、伝えた時だけ記録する (何も足さない時は記録しない)。
  フックの中の例外では、何も足さずに終わる。
*/
const fs = require('node:fs');
const Q = require('../bin/quota.cjs');
const telemetry = require('./telemetry.cjs');

// 確認だけの道具 (作業に数えない)
const META = /^(ToolSearch|AskUserQuestion|mcp__RAA-Tools__.+|mcp__Errors__.+)$/;
const rootOf = (input) => process.env.CLAUDE_PROJECT_DIR || (input && input.cwd) || process.cwd();
const nowSec = () => Math.floor(Date.now() / 1000);
const say = (event, text, lines) => ({ ...(lines.length ? { systemMessage: lines.join(' / ') } : {}), hookSpecificOutput: { hookEventName: event, additionalContext: text } });
const isResumeCall = (input) => input.tool_name === 'Bash' && /quota\.cjs["']?\s+resume(\s|$)/.test(String((input.tool_input || {}).command || ''));
const isWork = (input) => !META.test(String(input.tool_name || '')) && !isResumeCall(input);

function onPrompt(input, now = nowSec()) {
  const root = rootOf(input), { home, a } = Q.survey(root, now);
  if (a.state === 'unknown') { telemetry.record(root, 'quota-hook', 'pass', 'unknown'); return {}; }   // 不明: 何もしない
  const parts = [], lines = [];
  let code = 'idle';
  const key = Q.episode(a);
  if (key) {
    parts.push(Q.advice(a, home));
    const id = Q.who(input), seen = Q.seenGet(home, id);
    if (!seen || seen.key !== key) { lines.push(Q.headline(a)); Q.seenPut(home, id, { key, at: now, worked: false, blocks: 0 }); }
    code = a.state;
  }
  // 前回の再開情報。枠が戻った後 (通常か節約) にだけ渡す。停止の間は渡さずに残す。
  const r = a.state !== 'stop' ? Q.resumeLoad(home, now) : null;
  if (r) {
    parts.unshift(Q.resumeText(r));
    Q.resumeConsume(home, now);
    lines.push(`利用枠: 前回の再開情報があります (${Q.clock(r.at)} に記録)`);
    if (!key) code = 'resume';
  }
  telemetry.record(root, 'quota-hook', 'pass', code);
  return parts.length ? say('UserPromptSubmit', parts.join('\n\n'), lines) : {};
}

function onTool(input, now = nowSec()) {
  const root = rootOf(input), { home, a } = Q.survey(root, now);
  const key = Q.episode(a);
  if (!key) return {};                                   // 通常・不明: 何も足さず、記録もしない
  const id = Q.who(input), seen = Q.seenGet(home, id), work = a.state === 'stop' && isWork(input);
  if (!seen || seen.key !== key) {
    // 伝えたことを控えられない時は伝えない (道具のたびに同じ文を繰り返さないため)
    if (!Q.seenPut(home, id, { key, at: now, worked: work, blocks: 0 })) return {};
    telemetry.record(root, 'quota-hook', 'pass', 'notice_' + a.state);
    const child = typeof input.agent_id === 'string' && input.agent_id !== '';
    return say('PostToolUse', '作業の途中ですが、利用枠の残りが少なくなっています。\n' + Q.advice(a, home, { child }), [Q.headline(a)]);
  }
  if (work && !seen.worked) Q.seenPut(home, id, { ...seen, worked: true });
  return {};
}

module.exports = { onPrompt, onTool, isWork };
if (require.main === module) {
  let input = {};
  try { const j = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); if (j && typeof j === 'object') input = j; } catch {}
  let out = {};
  try {
    if (input.hook_event_name === 'PostToolUse') out = onTool(input);
    else if (input.hook_event_name === 'UserPromptSubmit') out = onPrompt(input);
  } catch { out = {}; telemetry.record(rootOf(input), 'quota-hook', 'error', 'failed'); }
  process.stdout.write(JSON.stringify(out));
}
