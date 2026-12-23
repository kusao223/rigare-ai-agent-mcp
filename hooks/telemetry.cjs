'use strict';
// フックの記録の部品。フックが通した・止めた・代替動作に落ちた、を判定ごとに 1 行残す。
// 画面に出すだけでは記録と認めない: 必ずファイルに追記する。
//
// 書くのは 時刻・フック名・種類・符号 の 4 項目だけ。指示や結果の中身・ファイル名・コマンドは書かない。
// 符号は短い英数字に限り、形が違うものは書かずに invalid に置き換える (中身が紛れ込まないようにする)。
// 1 行は 4,096 バイト未満なので、複数のフックが同時に追記しても行が混ざらない。
// 記録に失敗しても例外にしない。フックの判定を変えないため。
const fs = require('node:fs');
const path = require('node:path');

const DIR = '.raa-guard';
const KINDS = new Set(['pass', 'block', 'fallback', 'error', 'check']);
const DAY = 86400000;
const WINDOW_DAYS = 7;        // 種類を数える期間
const MIN_FOR_KINDS = 50;     // これより少ないうちは、1 種類でも異常と見ない
const EMPTY_AFTER = DAY;      // 見始めてからこれだけたっても空なら警告する
const TAIL_BYTES = 512 * 1024;

const file = (root) => path.join(root, DIR, 'telemetry.jsonl');
const sinceFile = (root) => path.join(root, DIR, 'telemetry-since');
const dailyFile = (root) => path.join(root, DIR, 'telemetry-daily');

function record(root, hook, kind, code) {
  try {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      hook: /^[a-z0-9-]{1,40}$/.test(String(hook)) ? hook : 'unknown',
      kind: KINDS.has(kind) ? kind : 'other',
      code: /^[a-z0-9_.-]{1,64}$/.test(String(code)) ? code : 'invalid',
    }) + '\n';
    fs.mkdirSync(path.join(root, DIR), { recursive: true });
    fs.appendFileSync(file(root), line, { flag: 'a' });
    return true;
  } catch { return false; }
}

// 記録の終わりの部分を読む。読めない行は数えない。
function read(root) {
  let text = '';
  try {
    const f = file(root), size = fs.statSync(f).size, start = Math.max(0, size - TAIL_BYTES);
    const fd = fs.openSync(f, 'r');
    try { const b = Buffer.alloc(size - start); fs.readSync(fd, b, 0, b.length, start); text = b.toString('utf8'); } finally { fs.closeSync(fd); }
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
  } catch { return []; }
  const out = [];
  for (const l of text.split('\n')) { if (!l) continue; try { out.push(JSON.parse(l)); } catch {} }
  return out;
}

// 記録そのものが生きているかの点検。警告の一覧と、数えた件数を返す。
function health(root, now = Date.now()) {
  let since = now;
  try { since = Number(fs.readFileSync(sinceFile(root), 'utf8')) || now; }
  catch { try { fs.mkdirSync(path.join(root, DIR), { recursive: true }); fs.writeFileSync(sinceFile(root), String(now)); } catch {} }
  const all = read(root);
  const recent = all.filter(r => now - Date.parse(r.ts) <= WINDOW_DAYS * DAY);
  const kinds = {};
  for (const r of recent) kinds[r.kind] = (kinds[r.kind] || 0) + 1;
  const warnings = [];
  if (all.length === 0 && now - since >= EMPTY_AFTER) {
    warnings.push({ code: 'empty', text: `フックの記録が ${Math.floor((now - since) / DAY)} 日以上、1 件もありません。記録が働いていない可能性があります。` });
  }
  if (recent.length >= MIN_FOR_KINDS && Object.keys(kinds).length === 1) {
    warnings.push({ code: 'single_kind', text: `直近 ${WINDOW_DAYS} 日の記録 ${recent.length} 件が、すべて同じ種類 (${Object.keys(kinds)[0]}) です。ほかの事象が記録されていない可能性があります。` });
  }
  return { warnings, total: recent.length, kinds, last_ts: all.length ? all[all.length - 1].ts : null, since: new Date(since).toISOString() };
}

// 今日まだ点検していなければ true を返し、点検した日を残す。残せない時は false (毎回の点検にしない)。
function dailyDue(root, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  try { if (fs.readFileSync(dailyFile(root), 'utf8').trim() === day) return false; } catch {}
  try { fs.mkdirSync(path.join(root, DIR), { recursive: true }); fs.writeFileSync(dailyFile(root), day); return true; } catch { return false; }
}

module.exports = { record, health, dailyDue, file };
