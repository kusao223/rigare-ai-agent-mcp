#!/usr/bin/env node
'use strict';
/*
  テスト駆動の強制機構の土台: 範囲 (矢印の総数) の凍結、矢印 × 5 段の証跡、未達の記録。
  置き場所は <根>/.raa-guard/tdd/。

    node tdd.cjs freeze <根> <フォルダ>     矢印を数えて範囲を凍結する (後から減らす凍結は拒否)
    node tdd.cjs record <根> <矢印> --root-cause … --fix … --unit-test … --deploy … --browser-verify …
    node tdd.cjs status <根>                測定日・出所・到達率を返す
    node tdd.cjs report <根>                今の到達率を測り直して、未達の記録を残す (12 時間だけ有効)
    node tdd.cjs clear <根> <種類>…         目印を取り除く (scope・evidence・incomplete・mode・wordban)

  定義: 矢印 1 本ごとに 5 段 (根本原因・改修・単体テスト・配備・ブラウザ確認) の証跡が要る。必要な証跡は 矢印の数 × 5。
  フックの記録に書くのは操作名と拒否の符号だけ。証跡の文は書かない。
*/
const fs = require('node:fs');
const path = require('node:path');
const telemetry = require('../hooks/telemetry.cjs');

const PHASES = ['root_cause', 'fix', 'unit_test', 'deploy', 'browser_verify'];
const KINDS = ['scope', 'evidence', 'incomplete', 'mode', 'wordban'];
const FILES = { scope: 'scope.json', evidence: 'evidence.jsonl', incomplete: 'incomplete.json', mode: 'mode.json', wordban: 'wordban.json' };
const MIN_CHARS = 8, MAX_LINE = 4096, EXIT_MS = 12 * 3600 * 1000, DAY = 24 * 3600 * 1000;
const EVASIVE = /^(該当なし|なし|n\/a|todo|未実施|省略|skip)/;
const SKIP = new Set(['node_modules', '.git', '.raa-guard', '.raa-runtime']);
const ARROW = /^\s*[^\s%].*?(<<-->>|<<->>|-->>|->>|--x|-x|--\)|-\)|-->|->)\s*[+-]?\s*[^\s:][^:]*:/;
const NOT_ARROW = /^\s*(note|participant|actor|loop|alt|else|opt|par|and|rect|end|activate|deactivate|autonumber|title|critical|option|break|box|create|destroy|link|links|%%)\b/i;

const dirOf = (root) => path.join(root, '.raa-guard', 'tdd');
const fileOf = (root, kind) => path.join(dirOf(root), FILES[kind]);
const nowOf = (o) => (o && typeof o.now === 'number' ? o.now : Date.now());
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
function refuse(root, error, extra) { telemetry.record(root, 'tdd', 'block', error); return { ok: false, error, ...(extra || {}) }; }

// フォルダの中の Markdown から、mermaid の sequenceDiagram の矢印を「ファイル#番号」で並べる。
function countArrows(dir) {
  const ids = [];
  const visit = (d) => {
    let list; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (SKIP.has(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) visit(p);
      else if (e.isFile() && /\.md$/i.test(e.name)) {
        let text; try { text = fs.readFileSync(p, 'utf8'); } catch { continue; }
        let inside = false, sequence = false, n = 0;
        for (const line of text.split('\n')) {
          if (/^\s*```/.test(line)) { inside = !inside && /^\s*```\s*mermaid\b/i.test(line); sequence = false; continue; }
          if (!inside) continue;
          if (!sequence) { if (/^\s*sequenceDiagram\b/.test(line)) sequence = true; else if (line.trim()) inside = false; continue; }
          if (!NOT_ARROW.test(line) && ARROW.test(line)) ids.push(`${path.relative(dir, p)}#${++n}`);
        }
      }
    }
  };
  visit(dir);
  return ids;
}

function scopeOf(root) {
  const s = readJson(fileOf(root, 'scope'));
  return s && typeof s.source === 'string' && Array.isArray(s.arrows) && s.arrows.length && typeof s.frozen_at === 'string' ? s : null;
}

function freeze(root, dir, opts) {
  let real, base;
  try { base = fs.realpathSync(root); real = fs.realpathSync(path.resolve(root, dir)); if (!fs.statSync(real).isDirectory()) throw new Error('not a directory'); }
  catch { return refuse(root, 'no_source'); }
  if (!real.startsWith(base + path.sep)) return refuse(root, 'outside_root');       // 実体が根より下に無い (根そのものも不可)
  const arrows = countArrows(real);
  if (!arrows.length) return refuse(root, 'no_arrows');
  const source = path.relative(base, real), old = scopeOf(root);
  let added = arrows.length;
  if (old) {
    const now = new Set(arrows.map(a => path.join(source, a)));
    if (old.arrows.some(a => !now.has(path.join(old.source, a)))) return refuse(root, 'shrink_refused');
    added = arrows.length - old.arrows.length;
  }
  const frozen_at = new Date(nowOf(opts)).toISOString();
  fs.mkdirSync(dirOf(root), { recursive: true });
  const tmp = fileOf(root, 'scope') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ frozen_at, source, total: arrows.length, arrows }, null, 1));
  fs.renameSync(tmp, fileOf(root, 'scope'));
  telemetry.record(root, 'tdd', 'check', 'freeze');
  return { ok: true, total: arrows.length, added, frozen_at, source };
}

// 5 段の中身を検査する。足りない所があれば { error, phase } を返す。
function checkPhases(phases) {
  for (const p of PHASES) {
    const v = typeof (phases || {})[p] === 'string' ? phases[p].trim() : '';
    if (!v) return { error: 'missing_phase', phase: p };
    if (EVASIVE.test(v.normalize('NFKC').toLowerCase())) return { error: 'evasive', phase: p };
    if ([...v].length < MIN_CHARS) return { error: 'too_short', phase: p };
  }
  return null;
}

function record(root, arrow, phases, opts) {
  const scope = scopeOf(root);
  if (!scope) return refuse(root, 'no_scope');
  if (!scope.arrows.includes(arrow)) return refuse(root, 'unknown_arrow');
  const bad = checkPhases(phases);
  if (bad) return refuse(root, bad.error, { phase: bad.phase });
  const kept = {}; for (const p of PHASES) kept[p] = phases[p].trim();
  const line = JSON.stringify({ ts: new Date(nowOf(opts)).toISOString(), arrow, phases: kept }) + '\n';
  if (Buffer.byteLength(line) >= MAX_LINE) return refuse(root, 'too_long');           // 1 行が小さい間だけ、追記は途中で混ざらない
  fs.appendFileSync(fileOf(root, 'evidence'), line);
  telemetry.record(root, 'tdd', 'check', 'record');
  return { ok: true, arrow };
}

// 5 段そろった矢印の集合。ファイルの有無ではなく、1 行ずつ中身を検査して数える。
function doneArrows(root, scope) {
  const done = new Set();
  let text; try { text = fs.readFileSync(fileOf(root, 'evidence'), 'utf8'); } catch { return done; }
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    let row; try { row = JSON.parse(raw); } catch { continue; }
    if (row && scope.arrows.includes(row.arrow) && !checkPhases(row.phases)) done.add(row.arrow);
  }
  return done;
}

function status(root, opts) {
  const scope = scopeOf(root);
  if (!scope) return { ok: false, error: 'no_scope' };
  const src = path.resolve(root, scope.source);
  let source_exists = false; try { source_exists = fs.statSync(src).isDirectory(); } catch {}
  let drift = null;
  if (source_exists) {
    const now = countArrows(src), was = new Set(scope.arrows), cur = new Set(now);
    const added = now.filter(a => !was.has(a)).length, removed = scope.arrows.filter(a => !cur.has(a)).length;
    if (added || removed) drift = { added, removed };
  }
  const total = scope.arrows.length, done = doneArrows(root, scope).size;
  const frozen = Date.parse(scope.frozen_at);
  return { ok: true, frozen_at: scope.frozen_at, age_days: Math.floor((nowOf(opts) - frozen) / DAY), source: scope.source, source_exists, drift,
    total, done, needed: total * PHASES.length, pct: Math.floor(done * 100 / total), complete: total >= 1 && done === total && source_exists && !drift };
}

function report(root, opts) {
  const s = status(root, opts);
  if (!s.ok) return refuse(root, s.error);
  const out = { reported_at: new Date(nowOf(opts)).toISOString(), total: s.total, done: s.done, pct: s.pct };
  fs.writeFileSync(fileOf(root, 'incomplete'), JSON.stringify(out));
  telemetry.record(root, 'tdd', 'check', 'report');
  return { ok: true, ...out };
}

// 未達の記録が今も使えるか。目印があるだけでは通さない: 期限の中で、今測り直した値と同じ時だけ。
function exitValid(root, opts) {
  const r = readJson(fileOf(root, 'incomplete'));
  if (!r || typeof r.reported_at !== 'string') return false;
  const age = nowOf(opts) - Date.parse(r.reported_at);
  if (!(age >= 0 && age <= EXIT_MS)) return false;
  const s = status(root, opts);
  return s.ok && s.total === r.total && s.done === r.done;
}

// 目印を取り除く。取り除く処理はここだけに置く (ほかの場所に書くと、種類の列挙が漏れる)。
function clear(root, kinds) {
  const list = Array.isArray(kinds) ? kinds : [];
  if (!list.length || list.some(k => !KINDS.includes(k))) return { ok: false, error: 'unknown_kind' };
  const removed = [];
  for (const k of list) { try { fs.unlinkSync(fileOf(root, k)); removed.push(k); } catch {} }
  telemetry.record(root, 'tdd', 'check', 'clear');
  return { ok: true, removed };
}

module.exports = { PHASES, KINDS, countArrows, freeze, record, status, report, exitValid, clear, fileOf };

if (require.main === module) {
  const [cmd, root, ...rest] = process.argv.slice(2);
  let out;
  if (!root) out = { ok: false, error: 'usage' };
  else if (cmd === 'freeze' && rest[0]) out = freeze(root, rest[0]);
  else if (cmd === 'record' && rest[0]) {
    const phases = {};
    for (let i = 1; i < rest.length - 1; i += 2) if (rest[i].startsWith('--')) phases[rest[i].slice(2).replace(/-/g, '_')] = rest[i + 1];
    out = record(root, rest[0], phases);
  }
  else if (cmd === 'status') out = status(root);
  else if (cmd === 'report') out = report(root);
  else if (cmd === 'clear') out = clear(root, rest);
  else out = { ok: false, error: 'usage' };
  process.stdout.write(JSON.stringify(out) + '\n');
  process.exit(out.ok ? 0 : 1);
}
