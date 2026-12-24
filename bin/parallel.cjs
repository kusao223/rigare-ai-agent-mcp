#!/usr/bin/env node
'use strict';
// 「究極並列実行」の計算の部品。
//   1. 同時に動かす数の上限を、機械の余力 (コア数・空きメモリ・スワップ) から決める。決める場所はここ 1 か所だけ。
//   2. 依存の計画を検査し、同時に動かせる組の並びと、最長経路の所要時間を出す。
//
// 使い方: node bin/parallel.cjs limit [--want <数>]
//         node bin/parallel.cjs plan <計画の JSON ファイル>
// 結果は JSON で出す。誤りがあれば終了コード 1。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const telemetry = require('../hooks/telemetry.cjs');
const Quota = require('./quota.cjs');
const QUOTA_STATES = ['normal', 'save', 'stop'];

const HARD_CAP = 8;                     // 余力がいくらあっても、これより多くは動かさない
const PER_CHILD_BYTES = 1.5 * 1024 ** 3;   // 子 1 つあたりに見込むメモリ
const SWAP_BUSY = 0.5;                  // スワップをこの割合以上使っていたら、1 つずつにする
const TASK_KEYS = ['id', 'title', 'dependencies', 'minutes'];
const FAILURE = ['abort', 'continue'];   // 失敗の方針: abort = 1 つ落ちたら残りを始めない / continue = 独立した作業は続ける

// ---- 上限 ----

// 入力: コア数、空きメモリ、スワップの使用量と総量 (読めなかった項目は null)、希望の数 (任意)。
// 0 や数でない希望を「無制限」とは解釈しない。誤りとして返す。
function computeLimit(m) {
  const unreadable = [];
  if (!Number.isFinite(m.availBytes)) unreadable.push('memory');
  if (!Number.isFinite(m.swapUsed) || !Number.isFinite(m.swapTotal)) unreadable.push('swap');
  const hasWant = Object.prototype.hasOwnProperty.call(m, 'want') && m.want !== undefined;
  if (hasWant && !(Number.isInteger(m.want) && m.want >= 1)) return { ok: false, error: 'invalid_want', unreadable };

  const by = {
    cpu: Math.max(1, (Number.isInteger(m.cores) && m.cores >= 1 ? m.cores : 1) - 1),
    memory: unreadable.includes('memory') ? 1 : Math.max(1, Math.floor(m.availBytes / PER_CHILD_BYTES)),
    cap: HARD_CAP,
  };
  let limit = Math.min(by.cpu, by.memory, by.cap);
  let reason = limit === by.cap ? 'cap' : limit === by.memory ? 'memory' : 'cpu';
  // 利用枠の状態 (bin/quota.cjs)。節約・停止の時だけ上限を下げる。読めていない時は下げず、不明と返す。
  const quota = QUOTA_STATES.includes(m.quota) ? m.quota : 'unknown';
  const quotaCap = Quota.parallelCap(quota);
  if (quotaCap !== null) { by.quota = quotaCap; if (quotaCap < limit) { limit = quotaCap; reason = 'quota'; } }
  if (unreadable.length) { limit = 1; reason = 'unreadable'; }
  else if (m.swapTotal > 0 && m.swapUsed / m.swapTotal >= SWAP_BUSY) { limit = 1; reason = 'swap'; }

  const out = { ok: true, limit, reason, by, unreadable, quota };
  if (hasWant) {
    if (m.want <= limit) { out.limit = m.want; out.reason = 'requested'; }
    else out.capped = true;             // 上限より多い希望は採用しない
  }
  return out;
}

function parseVmStat(text) {
  const size = /page size of (\d+) bytes/.exec(text);
  const pages = (name) => { const r = new RegExp('Pages ' + name + ':\\s+(\\d+)').exec(text); return r ? Number(r[1]) : null; };
  const parts = [pages('free'), pages('inactive'), pages('speculative')];
  if (!size || parts.some(p => p === null)) return null;
  return parts.reduce((a, b) => a + b, 0) * Number(size[1]);
}

function parseSwapUsage(text) {
  const unit = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 };
  const pick = (name) => { const r = new RegExp(name + ' = ([\\d.]+)([KMG])').exec(text); return r ? Math.round(Number(r[1]) * unit[r[2]]) : null; };
  const swapTotal = pick('total'), swapUsed = pick('used');
  return swapTotal === null || swapUsed === null ? null : { swapTotal, swapUsed };
}

function parseMeminfo(text) {
  const kb = (name) => { const r = new RegExp('^' + name + ':\\s+(\\d+) kB', 'm').exec(text); return r ? Number(r[1]) * 1024 : null; };
  const avail = kb('MemAvailable'), total = kb('SwapTotal'), free = kb('SwapFree');
  const swapOk = total !== null && free !== null;
  return { availBytes: avail, swapTotal: swapOk ? total : null, swapUsed: swapOk ? total - free : null };
}

// この機械の今の値を読む。読めなかった項目は null のまま返す (computeLimit が控えめに扱う)。
function measure() {
  const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
  const out = { cores: typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length, availBytes: null, swapUsed: null, swapTotal: null };
  if (process.platform === 'darwin') {
    out.availBytes = parseVmStat(run('vm_stat', []));
    Object.assign(out, parseSwapUsage(run('sysctl', ['-n', 'vm.swapusage'])) || {});
  } else if (process.platform === 'linux') {
    let text = '';
    try { text = fs.readFileSync('/proc/meminfo', 'utf8'); } catch {}
    Object.assign(out, parseMeminfo(text));
  } else {
    out.availBytes = os.freemem();      // スワップは os からは読めない
  }
  return out;
}

// ---- 計画 ----

// 計画を検査する。依存のキーは dependencies だけを認める。
function plan(spec) {
  const errors = [], warnings = [];
  const fail = () => ({ ok: false, errors, warnings, waves: [], minutes: null, tasks: 0 });
  const tasks = spec && Array.isArray(spec.tasks) ? spec.tasks : [];
  if (tasks.length === 0) { errors.push({ code: 'no_tasks' }); return fail(); }
  if (/\{\{[^{}]*\}\}/.test(JSON.stringify(spec))) errors.push({ code: 'placeholder' });

  const seen = new Set();
  for (const t of tasks) {
    if (!t || typeof t !== 'object' || typeof t.id !== 'string' || !t.id) { errors.push({ code: 'bad_id' }); continue; }
    for (const key of Object.keys(t)) if (!TASK_KEYS.includes(key)) errors.push({ code: 'unknown_key', id: t.id, key });
    if (seen.has(t.id)) errors.push({ code: 'duplicate_id', id: t.id });
    seen.add(t.id);
    if (t.dependencies !== undefined && !(Array.isArray(t.dependencies) && t.dependencies.every(d => typeof d === 'string'))) errors.push({ code: 'bad_dependencies', id: t.id });
    if (t.minutes !== undefined && !(Number.isFinite(t.minutes) && t.minutes >= 0)) errors.push({ code: 'bad_minutes', id: t.id });
  }
  if (errors.length) return fail();

  const deps = new Map(tasks.map(t => [t.id, t.dependencies || []]));
  for (const [id, list] of deps) for (const d of list) if (!deps.has(d)) errors.push({ code: 'unknown_dependency', id, dependency: d });
  if (errors.length) return fail();

  // 依存が済んだものから順に組にする。どれも進めなくなったら循環。
  const done = new Map(), waves = [];   // done: id → その作業が終わるまでの最長の時間
  const cost = new Map(tasks.map(t => [t.id, t.minutes || 0]));
  while (done.size < tasks.length) {
    const wave = tasks.map(t => t.id).filter(id => !done.has(id) && deps.get(id).every(d => done.has(d)));
    if (wave.length === 0) { errors.push({ code: 'cycle' }); return fail(); }
    const finish = wave.map(id => [id, cost.get(id) + Math.max(0, ...deps.get(id).map(d => done.get(d)))]);
    for (const [id, at] of finish) done.set(id, at);
    waves.push(wave);
  }
  // 失敗の方針は必須。無指定のまま走らせると、1 つ落ちた後に残りをどうするかが決まらない。
  if (spec.failure === undefined || spec.failure === null) { errors.push({ code: 'no_failure_policy' }); return fail(); }
  if (!FAILURE.includes(spec.failure)) { errors.push({ code: 'bad_failure_policy' }); return fail(); }
  if ([...deps.values()].every(list => list.length === 0)) warnings.push({ code: 'no_dependencies' });
  return { ok: true, errors, warnings, waves, minutes: Math.max(...done.values()), tasks: tasks.length, failure: spec.failure };
}

// ---- 結果の締め ----
// 完了は「失敗が無かったこと」ではなく、「計画の全部が済んだこと」で決める。
// 結果 (id → 'done' か 'failed') を計画に当て、作業ごとに印を付ける:
//   done / failed / skipped (飛ばした) / unknown (未決着: 結果が無い、または読めない値)
function settle(spec, results) {
  const p = plan(spec);
  if (!p.ok) return { ok: false, errors: p.errors };
  const res = results && typeof results === 'object' && !Array.isArray(results) ? results : {};
  const order = p.waves.flat(), ids = new Set(order);
  const stray = Object.keys(res).filter(k => !ids.has(k));
  if (stray.length) return { ok: false, errors: stray.map(id => ({ code: 'unknown_result', id })) };

  const deps = new Map(spec.tasks.map(t => [t.id, t.dependencies || []]));
  const anyFailed = order.some(id => res[id] === 'failed');
  const statuses = {};
  for (const id of order) {                      // 依存先が先に決まる順
    const v = res[id];
    if (v === 'done' || v === 'failed') statuses[id] = v;
    else if (v !== undefined) statuses[id] = 'unknown';
    else if (spec.failure === 'abort' ? anyFailed : deps.get(id).some(d => statuses[d] === 'failed' || statuses[d] === 'skipped')) statuses[id] = 'skipped';
    else statuses[id] = 'unknown';
  }
  const counts = { done: 0, failed: 0, skipped: 0, unknown: 0 };
  for (const id of order) counts[statuses[id]]++;
  const total = order.length;
  return { ok: true, policy: spec.failure, total, counts, pct: Math.floor(counts.done * 100 / total), complete: counts.done === total, statuses };
}

// ---- 作業場の隔離 ----

const NAME = /^[A-Za-z0-9_-]{1,40}$/;   // フォルダ名に使うので、この形だけを認める
const realGit = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
const runDir = (root, run) => path.join(root, '.raa-guard', 'parallel', run);

// 作った・取り除いたを 1 行ずつ残す。1 行は 4,096 バイト未満なので、同時に追記しても行が混ざらない。
function logRun(root, run, event, id, base) {
  try { fs.appendFileSync(path.join(runDir(root, run), 'run.jsonl'), JSON.stringify({ ts: new Date().toISOString(), event, id, base }) + '\n', { flag: 'a' }); } catch {}
}
function loggedBase(root, run, id) {
  try {
    const rows = fs.readFileSync(path.join(runDir(root, run), 'run.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    const row = rows.reverse().find(r => r.event === 'prepared' && r.id === id);
    return row ? row.base : null;
  } catch { return null; }
}

// 子の作業場に、破壊操作を止めるフック (hooks/child-guard.cjs) を登録する。既に登録があれば PreToolUse に足す。
const CHILD_GUARD = path.join(__dirname, '..', 'hooks', 'child-guard.cjs');
const GUARD_FILE = path.join('.claude', 'settings.local.json');
function registerChildGuard(dir) {
  const f = path.join(dir, GUARD_FILE);
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch {}
  cfg.hooks = cfg.hooks && typeof cfg.hooks === 'object' ? cfg.hooks : {};
  cfg.hooks.PreToolUse = Array.isArray(cfg.hooks.PreToolUse) ? cfg.hooks.PreToolUse : [];
  cfg.hooks.PreToolUse.push({ hooks: [{ type: 'command', command: `node "${CHILD_GUARD}"` }] });
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(cfg, null, 2) + '\n');
}
// 子の未コミットの変更の一覧。登録のファイル (追跡されていないもの) は変更に数えない。
const GUARD_LINE = '?? ' + GUARD_FILE.split(path.sep).join('/');
function childChanges(git, dir) {
  return git(['status', '--porcelain', '--untracked-files=all'], dir).split('\n').filter(l => l.trim() !== '' && l !== GUARD_LINE);
}

// 子ごとに独立した作業場を作る。親が清潔でなければ作らない。全員を同じ基点 (その時点の HEAD) に固定する。
function prepare(root, run, ids, opt = {}) {
  const git = opt.git || realGit;
  if (!NAME.test(String(run)) || !Array.isArray(ids) || ids.length === 0 || ids.some(id => typeof id !== 'string' || !NAME.test(id))) return { ok: false, error: 'bad_name' };
  if (new Set(ids).size !== ids.length) return { ok: false, error: 'duplicate_id' };
  let base;
  try {
    if (git(['rev-parse', '--is-inside-work-tree'], root).trim() !== 'true') return { ok: false, error: 'not_git' };
    if (git(['status', '--porcelain'], root).trim() !== '') return { ok: false, error: 'parent_dirty' };
    base = git(['rev-parse', 'HEAD'], root).trim();
  } catch { return { ok: false, error: 'not_git' }; }
  const dir = runDir(root, run);
  const exists = ids.filter(id => fs.existsSync(path.join(dir, id)));
  if (exists.length) return { ok: false, error: 'exists', ids: exists };

  fs.mkdirSync(dir, { recursive: true });
  const made = [];
  for (const id of ids) {
    const d = path.join(dir, id);
    let added = false;
    try { git(['worktree', 'add', '--detach', d, base], root); added = true; registerChildGuard(d); }
    catch {
      // フックの登録に失敗した作業場は、取り除く (登録の無い作業場を残さない)
      if (added) { try { git(['worktree', 'remove', '--force', d], root); } catch {} }
      // 途中で失敗したら、この回に作った分を取り除く
      for (const c of made) { try { git(['worktree', 'remove', '--force', c.dir], root); logRun(root, run, 'removed', c.id, base); } catch {} }
      return { ok: false, error: 'worktree_failed', id };
    }
    made.push({ id, dir: d });
    logRun(root, run, 'prepared', id, base);
  }
  telemetry.record(root, 'parallel', 'check', 'prepared');
  return { ok: true, base, children: made };
}

// 子の作業場を取り除く。取り除く処理はここ 1 か所だけ。未コミットの変更がある子がいれば、force が無い限りどれも取り除かない。
function cleanup(root, run, force, opt = {}) {
  const git = opt.git || realGit;
  if (!NAME.test(String(run))) return { ok: false, error: 'bad_name' };
  const dir = runDir(root, run);
  let ids = [];
  try { ids = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort(); } catch {}
  const dirty = ids.filter(id => { try { return childChanges(git, path.join(dir, id)).length > 0; } catch { return true; } });
  if (dirty.length && !force) return { ok: false, error: 'child_dirty', ids: dirty };
  const removed = [];
  for (const id of ids) {
    const base = loggedBase(root, run, id);
    // 登録のファイル (追跡されていないもの) は、取り除く前に消す。追跡されている場合は触らない。
    try {
      const d = path.join(dir, id);
      if (git(['status', '--porcelain', '--untracked-files=all'], d).split('\n').includes(GUARD_LINE)) {
        fs.rmSync(path.join(d, GUARD_FILE), { force: true });
        try { fs.rmdirSync(path.join(d, '.claude')); } catch {}             // 空になった時だけ消える
      }
    } catch {}
    try { git(['worktree', 'remove', ...(force ? ['--force'] : []), path.join(dir, id)], root); }
    catch { return { ok: false, error: 'worktree_failed', id, removed }; }
    removed.push(id);
    logRun(root, run, 'removed', id, base);
  }
  telemetry.record(root, 'parallel', 'check', 'cleaned');
  return { ok: true, removed };
}

function main(argv) {
  const print = (o) => process.stdout.write(JSON.stringify(o, null, 2) + '\n');
  if (argv[0] === 'prepare') {
    let spec;
    try { spec = JSON.parse(fs.readFileSync(argv[3], 'utf8')); }
    catch { print({ ok: false, errors: [{ code: 'unreadable_file' }] }); process.exit(1); }
    const p = plan(spec);
    if (!p.ok) { print(p); process.exit(1); }       // 計画に誤りがあれば作らない
    const r = prepare(path.resolve(argv[1]), argv[2], p.waves.flat());
    print({ ...r, waves: p.waves, minutes: p.minutes, warnings: p.warnings });
    process.exit(r.ok ? 0 : 1);
  }
  if (argv[0] === 'cleanup') {
    const r = cleanup(path.resolve(argv[1] || ''), argv[2], argv.includes('--force'));
    print(r);
    process.exit(r.ok ? 0 : 1);
  }
  if (argv[0] === 'limit') {
    const m = measure();
    const i = argv.indexOf('--want');
    if (i !== -1) m.want = /^-?\d+$/.test(argv[i + 1] || '') ? Number(argv[i + 1]) : NaN;
    let q = { state: 'unknown', label: Quota.LABEL.unknown, reason: 'unreadable' };
    try { q = Quota.status(process.cwd()); } catch { /* 読めなければ不明のまま */ }
    m.quota = q.state;
    const r = computeLimit(m);
    print({ ...r, quota: q, measured: { cores: m.cores, availBytes: m.availBytes, swapUsed: m.swapUsed, swapTotal: m.swapTotal } });
    process.exit(r.ok ? 0 : 1);
  }
  if (argv[0] === 'plan') {
    let spec;
    try { spec = JSON.parse(fs.readFileSync(argv[1], 'utf8')); }
    catch { print({ ok: false, errors: [{ code: 'unreadable_file' }], warnings: [], waves: [], minutes: null, tasks: 0 }); process.exit(1); }
    const r = plan(spec);
    print(r);
    process.exit(r.ok ? 0 : 1);
  }
  if (argv[0] === 'settle') {
    let spec, results;
    try { spec = JSON.parse(fs.readFileSync(argv[1], 'utf8')); results = JSON.parse(fs.readFileSync(argv[2], 'utf8')); }
    catch { print({ ok: false, errors: [{ code: 'unreadable_file' }] }); process.exit(1); }
    const r = settle(spec, results);
    print(r);
    process.exit(r.ok && r.complete ? 0 : 1);      // 全部 done の時だけ 0
  }
  print({ ok: false, errors: [{ code: 'usage' }], usage: 'limit [--want <数>] | plan <計画の JSON ファイル> | prepare <root> <run> <計画の JSON ファイル> | cleanup <root> <run> [--force] | settle <計画の JSON ファイル> <結果の JSON ファイル>' });
  process.exit(1);
}

module.exports = { computeLimit, measure, plan, settle, prepare, cleanup, parseVmStat, parseSwapUsage, parseMeminfo, HARD_CAP };
if (require.main === module) main(process.argv.slice(2));
