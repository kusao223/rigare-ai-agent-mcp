#!/usr/bin/env node
'use strict';
/*
  テスト駆動の強制の、終了時の門 (Stop フック)。
  状態は 2 つ: 態勢 (mode.json・24 時間で失効) と、語の禁止 (wordban.json・12 時間で失効)。どちらも無ければ何もしない。

  判定の順 (上が先):
    ① 範囲があり、全部そろっている      → 目印を片付けて通す
    ② 応答に肯定の宣言がある            → 止める (下のどの条件よりも先)
    ③ 態勢があり、未達の記録が有効      → 態勢を解き、語の禁止を残して通す
    ④ 語の禁止だけ                      → 通す
    ⑤ 態勢があり、範囲が無い            → 凍結を求めて止める
    ⑥ 範囲があり、有効な未達の記録が無い → 到達を示して止める
  3 回続けて止めた次は、止めずに通し、理由と到達を利用者の画面に出す (無限に止め続けないため。目印は残す)。

  語の一覧は tdd-words.cjs、目印を取り除く処理は bin/tdd.cjs の clear に置く。ここには持たない。
*/
const fs = require('node:fs');
const path = require('node:path');
const T = require('../bin/tdd.cjs');
const W = require('./tdd-words.cjs');
const telemetry = require('./telemetry.cjs');

const HOUR = 3600 * 1000;
const LIMIT = { mode: 24 * HOUR, wordban: 12 * HOUR };
const MAX_BLOCKS = 3;
const CLI = path.join(__dirname, '..', 'bin', 'tdd.cjs');
const LABEL = { claim: '証跡で裏付けられていない肯定の宣言', no_scope: '範囲が未凍結', incomplete: '未達の記録が無い' };

// 期限の中にある目印を読む。期限を過ぎたもの・中身を読めないものは取り除いて、無いものとして扱う。
function live(root, kind, now) {
  let raw; try { raw = fs.readFileSync(T.fileOf(root, kind), 'utf8'); } catch { return null; }
  let o = null; try { o = JSON.parse(raw); } catch {}
  const age = o && typeof o.since === 'string' ? now - Date.parse(o.since) : NaN;
  if (age >= 0 && age <= LIMIT[kind]) return o;
  T.clear(root, [kind]);
  return null;
}
function save(root, kind, obj) {
  const f = T.fileOf(root, kind);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(obj));
}

// 直近の利用者の発言より後の、アシスタントの文をつなぐ。読めない時は null。
const NOTES = ['[Image:', '[Request interrupted', '[Image #', '<system-reminder>', '<command-name>', '<command-message>',
  '<local-command-stdout>', '<local-command-stderr>', 'Stop hook feedback:', 'Caveat: The messages below'];
function turnText(file) {
  let lines; try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return null; }
  const rows = []; for (const l of lines) { try { rows.push(JSON.parse(l)); } catch {} }
  const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n') : '');
  const roleOf = (e) => ((e.message || e).role || e.type);
  const isUser = (e) => { const t = textOf((e.message || e).content).trim(); return roleOf(e) === 'user' && t.length > 0 && !NOTES.some(p => t.startsWith(p)); };
  let last = -1; rows.forEach((e, i) => { if (isUser(e)) last = i; });
  return rows.slice(last + 1).filter(e => roleOf(e) === 'assistant').map(e => textOf((e.message || e).content)).filter(Boolean).join('\n');
}

function decide(root, payload, now) {
  const mode = live(root, 'mode', now), ban = live(root, 'wordban', now);
  if (!mode && !ban) return { out: {}, kind: 'pass', code: 'idle' };
  const text = payload.transcript_path ? turnText(payload.transcript_path) : null;
  if (text === null) return { out: {}, kind: 'fallback', code: 'unreadable' };

  const s = T.status(root, { now });
  const reach = s.ok ? `到達 ${s.done}/${s.total} 本` : '範囲は未凍結';
  if (s.ok && s.complete) {                                                                  // ①
    T.clear(root, ['mode', 'wordban', 'incomplete']);
    return { out: {}, kind: 'pass', code: 'complete' };
  }
  const holder = mode ? 'mode' : 'wordban', state = mode || ban;
  const stop = (code, reason) => {
    const n = state.blocks || 0;
    if (n >= MAX_BLOCKS) {
      save(root, holder, { ...state, blocks: 0 });
      return { out: { systemMessage: `テスト駆動の強制: 3 回止めましたが解消されなかったため、通しました (理由: ${LABEL[code]}、${reach})` }, kind: 'fallback', code: 'gave_up' };
    }
    save(root, holder, { ...state, blocks: n + 1 });
    return { out: { decision: 'block', reason }, kind: 'block', code };
  };

  const words = W.claims(text);
  if (words.length) {                                                                        // ②
    return stop('claim', `テスト駆動の強制: 証跡がそろっていない状態で、肯定の宣言 (${words.join('・')}) が使われています。${reach}。`
      + 'この語を使わずに、到達をそのまま報告し直してください。否定形 (「〜には達していません」) は使えます。');
  }
  if (mode && T.exitValid(root, { now })) {                                                  // ③
    T.clear(root, ['mode', 'incomplete']);
    save(root, 'wordban', { since: new Date(now).toISOString(), blocks: 0 });
    return { out: {}, kind: 'pass', code: 'reported' };
  }
  if (!mode) {                                                                               // ④
    if (ban.blocks) save(root, 'wordban', { ...ban, blocks: 0 });
    return { out: {}, kind: 'pass', code: 'wordban' };
  }
  if (!s.ok) {                                                                               // ⑤
    return stop('no_scope', `テスト駆動の強制: 範囲が凍結されていません。node "${CLI}" freeze "${root}" <シーケンス図のあるフォルダ> で凍結してください。`
      + 'シーケンス図が無くて凍結できない時は、その事実を利用者に伝えてください。');
  }
  const moved = s.drift || !s.source_exists ? '範囲の出所が、凍結した時から変わっています。' : '';
  return stop('incomplete', `テスト駆動の強制: ${reach} (必要な証跡は ${s.needed} 個)。${moved}`                 // ⑥
    + `作業を続けるか、node "${CLI}" report "${root}" で未達を記録し、未達を未達として報告してください。`);
}

module.exports = { decide, turnText };
if (require.main === module) {
  let payload = {};
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch {}
  const root = process.env.CLAUDE_PROJECT_DIR || payload.cwd || process.cwd();
  let r;
  try { r = decide(root, payload, Date.now()); } catch { r = { out: {}, kind: 'fallback', code: 'failed' }; }   // 門の中の例外では止めない
  telemetry.record(root, 'tdd-gate', r.kind, r.code);
  process.stdout.write(JSON.stringify(r.out));
}
