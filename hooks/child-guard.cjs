#!/usr/bin/env node
'use strict';
// RAA PreToolUse フック (子の作業場用): 並列で動く子が、親やほかの子を壊す操作をするのを実行時に止める。
// 作業フォルダが <親>/.raa-guard/parallel/<run>/<id> の中の時だけ働く。それ以外では何もせず通す。
// bin/parallel.cjs の prepare が、各作業場の .claude/settings.local.json に登録する。
//
// 止めるもの:
//   Bash … git の破壊操作と基点を動かす操作、ほかの場所の git を操作する指定、sudo、
//          「..」「~」$HOME を含むパス、親のフォルダの中で自分の作業場の外を指すパス
//   Edit・Write・MultiEdit・NotebookEdit … 自分の作業場の外への書き込み
// 入力を読めない時は止める。止めた・通したを、親の記録に 1 行残す。
const fs = require('node:fs');
const path = require('node:path');
const telemetry = require('./telemetry.cjs');

const SPACE = /^(.*?)[\/\\]\.raa-guard[\/\\]parallel[\/\\]([A-Za-z0-9_-]{1,40})[\/\\]([A-Za-z0-9_-]{1,40})(?:[\/\\]|$)/;
const WRITERS = { Edit: 'file_path', Write: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };
const GIT_ALWAYS = new Set(['clean', 'push', 'worktree', 'checkout', 'switch', 'rebase', 'pull', 'update-ref', 'gc']);
const REASON = {
  destructive_git: 'この作業場では、変更を消す git の操作と、基点を動かす git の操作は使えません。',
  escape: 'この作業場の外を指す操作は使えません。自分の作業場の中だけで作業してください。',
  privileged: 'この作業場では、管理者権限の操作は使えません。',
  outside_write: 'この作業場の外へは書き込めません。',
  stdin: '入力を読めなかったため、止めました。',
};

// 作業フォルダが子の作業場なら { parent, me } を返す。そうでなければ null。
function workspace(...candidates) {
  for (const c of candidates) {
    const m = typeof c === 'string' ? SPACE.exec(c) : null;
    if (m) return { parent: m[1], me: path.join(m[1], '.raa-guard', 'parallel', m[2], m[3]) };
  }
  return null;
}

// git の 1 つの呼び出しを見る。戻り値は止める理由の符号、または null。
function gitVerdict(words) {
  let i = 0;
  for (; i < words.length; i++) {
    const w = words[i];
    if (w === '-C' || w === '--git-dir' || w === '--work-tree' || w.startsWith('--git-dir=') || w.startsWith('--work-tree=')) return 'escape';
    if (w === '-c') { i++; continue; }
    if (!w.startsWith('-')) break;
  }
  const sub = words[i], rest = words.slice(i + 1);
  if (GIT_ALWAYS.has(sub)) return 'destructive_git';
  if (sub === 'reset' && rest.includes('--hard')) return 'destructive_git';
  if (sub === 'stash' && (rest[0] === 'drop' || rest[0] === 'clear')) return 'destructive_git';
  if (sub === 'branch' && rest.some(w => w === '-d' || w === '-D')) return 'destructive_git';
  return null;
}

function bashVerdict(command, ws) {
  const segments = command.split(/[;&|\n]+/).map(s => s.trim().split(/\s+/).filter(Boolean));
  if (segments.some(words => words.includes('sudo'))) return 'privileged';
  let escape = false;
  for (const words of segments) {
    const at = words.findIndex(w => w === 'git' || w.endsWith('/git'));
    if (at === -1) continue;
    const v = gitVerdict(words.slice(at + 1));
    if (v === 'destructive_git') return v;
    if (v === 'escape') escape = true;
  }
  if (escape) return 'escape';
  if (/(^|[\s"'=:(\/])\.\.($|[\s"'\/)])/.test(command)) return 'escape';      // 「..」のパス
  if (/(^|[\s"'=:])~/.test(command) || /\$\{?HOME\b/.test(command)) return 'escape';
  // 親のフォルダを指すパスは、自分の作業場の中だけを認める
  for (let i = command.indexOf(ws.parent); i !== -1; i = command.indexOf(ws.parent, i + 1)) {
    const next = command[i + ws.me.length];
    const mine = command.startsWith(ws.me, i) && (next === undefined || /[\/\s"')]/.test(next));
    if (!mine) return 'escape';
  }
  return null;
}

function inside(file, cwd, ws) {
  const full = path.resolve(cwd, String(file));
  return full === ws.me || full.startsWith(ws.me + path.sep);
}

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch {}
let input = null;
try { input = JSON.parse(raw); } catch {}

const ws = workspace(process.env.CLAUDE_PROJECT_DIR, input && input.cwd, process.cwd());
if (!ws) { process.stdout.write('{}'); process.exit(0); }       // 子の作業場ではない: 何もしない

const stop = (code) => {
  telemetry.record(ws.parent, 'child-guard', 'block', code);
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: REASON[code] } }));
  process.exit(0);
};
if (!input || typeof input !== 'object') stop('stdin');

const tool = input.tool_name, args = input.tool_input || {}, cwd = typeof input.cwd === 'string' ? input.cwd : ws.me;
if (tool === 'Bash') {
  const v = bashVerdict(String(args.command || ''), ws);
  if (v) stop(v);
} else if (WRITERS[tool]) {
  if (!inside(args[WRITERS[tool]], cwd, ws)) stop('outside_write');
}
telemetry.record(ws.parent, 'child-guard', 'pass', 'ok');
process.stdout.write('{}');
