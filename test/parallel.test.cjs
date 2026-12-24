'use strict';
// 「究極並列実行」の計算の部品の試験: 同時に動かす数の上限と、依存の計画。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const P = require('../bin/parallel.cjs');
const CLI = path.resolve(__dirname, '../bin/parallel.cjs');
const GB = 1024 ** 3;
const roomy = { cores: 16, availBytes: 64 * GB, swapUsed: 0, swapTotal: 0 };

test('上限: コア数・空きメモリ・全体の上限 8 のうち、いちばん小さいものになる', () => {
  assert.equal(P.computeLimit({ ...roomy, cores: 4 }).limit, 3);                    // コア数 − 1
  assert.equal(P.computeLimit({ ...roomy, availBytes: 3.2 * GB }).limit, 2);        // 空きメモリ ÷ 1.5GB
  assert.equal(P.computeLimit(roomy).limit, 8);                                     // 全体の上限
  assert.equal(P.computeLimit({ ...roomy, cores: 1, availBytes: 0.5 * GB }).limit, 1);   // 最低 1
});

test('上限: スワップを半分以上使っている時は 1。半分未満なら下げない', () => {
  const hot = P.computeLimit({ ...roomy, swapUsed: 1 * GB, swapTotal: 2 * GB });
  assert.deepEqual([hot.limit, hot.reason], [1, 'swap']);
  assert.equal(P.computeLimit({ ...roomy, swapUsed: 0.9 * GB, swapTotal: 2 * GB }).limit, 8);
});

test('上限: 読めない項目がある時は、読めなかったと返して控えめな値 (1) を使う', () => {
  const r = P.computeLimit({ cores: 16, availBytes: null, swapUsed: 0, swapTotal: 0 });
  assert.deepEqual([r.ok, r.limit, r.reason], [true, 1, 'unreadable']);
  assert.deepEqual(r.unreadable, ['memory']);
  assert.deepEqual(P.computeLimit({ cores: 16, availBytes: 64 * GB, swapUsed: null, swapTotal: null }).unreadable, ['swap']);
  assert.deepEqual(P.computeLimit(roomy).unreadable, []);                           // 対: 読めていれば下げない
});

test('上限: 希望の数は上限以下の時だけ採用する。0・負・数でない値は無制限にせず誤りにする', () => {
  assert.equal(P.computeLimit({ ...roomy, want: 3 }).limit, 3);
  const over = P.computeLimit({ ...roomy, want: 50 });
  assert.deepEqual([over.limit, over.capped], [8, true]);
  for (const bad of [0, -1, 1.5, '3', NaN, Infinity, null]) {
    const r = P.computeLimit({ ...roomy, want: bad });
    assert.deepEqual([r.ok, r.error, r.limit], [false, 'invalid_want', undefined], String(bad));
  }
});

test('上限: 利用枠の状態を入れる。節約は 2 まで、停止は 1。通常と不明は下げず、不明は不明と返す', () => {
  const save = P.computeLimit({ ...roomy, quota: 'save' });
  assert.deepEqual([save.limit, save.reason, save.quota], [2, 'quota', 'save']);
  const stop = P.computeLimit({ ...roomy, quota: 'stop' });
  assert.deepEqual([stop.limit, stop.reason, stop.quota], [1, 'quota', 'stop']);
  const normal = P.computeLimit({ ...roomy, quota: 'normal' });
  assert.deepEqual([normal.limit, normal.reason, normal.quota], [8, 'cap', 'normal']);
  for (const q of [undefined, 'unknown', 'へんな値', 5]) {
    const r = P.computeLimit({ ...roomy, quota: q });
    assert.deepEqual([r.limit, r.quota], [8, 'unknown'], String(q));
  }
  // 機械の余力のほうが小さい時は、そちらが理由のまま
  const tight = P.computeLimit({ ...roomy, cores: 2, quota: 'save' });
  assert.deepEqual([tight.limit, tight.reason], [1, 'cpu']);
  // 希望の数は、利用枠で下げた上限を超えられない
  const over = P.computeLimit({ ...roomy, quota: 'save', want: 4 });
  assert.deepEqual([over.limit, over.capped], [2, true]);
});

test('コマンド: limit は、今いるフォルダの利用枠の控えを読んで上限に入れ、状態を出す', (t) => {
  const Q = require('../bin/quota.cjs');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'raa-plimit-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = () => JSON.parse(spawnSync(process.execPath, [CLI, 'limit'], { cwd: dir, encoding: 'utf8' }).stdout);
  assert.equal(run().quota.state, 'unknown');                      // 控えが無い → 不明 (下げない)
  fs.mkdirSync(path.join(dir, '.raa-guard'));
  Q.record(dir, { at: Math.floor(Date.now() / 1000), windows: { five_hour: { used: 97, resets_at: null } } });
  const r = run();
  assert.equal(r.quota.state, 'stop');
  assert.equal(r.limit, 1);
});

test('実測: 読み取りの形を読める。読めない形は null を返す', () => {
  const vm = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 1000.\nPages active: 5.\nPages inactive: 2000.\nPages speculative: 500.\n';
  assert.equal(P.parseVmStat(vm), 3500 * 16384);
  assert.equal(P.parseVmStat('なにか別の出力'), null);
  assert.deepEqual(P.parseSwapUsage('total = 2048.00M  used = 512.00M  free = 1536.00M  (encrypted)'), { swapTotal: 2048 * 1024 ** 2, swapUsed: 512 * 1024 ** 2 });
  assert.equal(P.parseSwapUsage('???'), null);
  const mi = 'MemTotal: 8000000 kB\nMemAvailable: 4000000 kB\nSwapTotal: 2000000 kB\nSwapFree: 1500000 kB\n';
  assert.deepEqual(P.parseMeminfo(mi), { availBytes: 4000000 * 1024, swapTotal: 2000000 * 1024, swapUsed: 500000 * 1024 });
  assert.deepEqual(P.parseMeminfo('MemTotal: 1 kB\n'), { availBytes: null, swapTotal: null, swapUsed: null });
  const m = P.measure();
  assert.ok(Number.isInteger(m.cores) && m.cores >= 1);
});

const T = (id, dependencies, minutes) => ({ id, ...(dependencies ? { dependencies } : {}), ...(minutes === undefined ? {} : { minutes }) });
const codes = (r) => r.errors.map(e => e.code).sort();

test('計画: 同時に動かせる組の並びと、最長経路の所要時間を返す (合計ではない)', () => {
  const r = P.plan({ failure: 'abort', tasks: [T('a', [], 10), T('b', ['a'], 20), T('c', ['a'], 5), T('d', ['b', 'c'], 1)] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.waves, [['a'], ['b', 'c'], ['d']]);
  assert.equal(r.minutes, 31);                                // a → b → d。合計なら 36
  assert.deepEqual(r.warnings, []);
});

test('計画: 依存のキーは dependencies だけ。ほかのキーは誤りにする', () => {
  for (const key of ['deps', 'depends_on', 'dependsOn', 'needs', 'after']) {
    const r = P.plan({ tasks: [{ id: 'a' }, { id: 'b', [key]: ['a'] }] });
    assert.deepEqual([r.ok, codes(r)], [false, ['unknown_key']], key);
    assert.equal(r.errors[0].key, key);
  }
  assert.equal(P.plan({ failure: 'abort', tasks: [{ id: 'a', title: '準備', minutes: 3 }, { id: 'b', dependencies: ['a'] }] }).ok, true);   // 対
});

test('計画: 無い相手への依存・循環・id の重複・置き残しを誤りにする', () => {
  assert.deepEqual(codes(P.plan({ tasks: [T('a', ['zz'])] })), ['unknown_dependency']);
  assert.deepEqual(codes(P.plan({ tasks: [T('a', ['b']), T('b', ['a'])] })), ['cycle']);
  assert.deepEqual(codes(P.plan({ tasks: [T('a', ['a'])] })), ['cycle']);
  assert.deepEqual(codes(P.plan({ tasks: [T('a'), T('a')] })), ['duplicate_id']);
  assert.deepEqual(codes(P.plan({ tasks: [{ id: 'a', title: '{{task_name}} を直す' }, T('b', ['a'])] })), ['placeholder']);
  assert.deepEqual(codes(P.plan({ failure: 'abort', tasks: [{ id: 'a', title: '{ 波かっこ 1 つは置き残しではない }' }, T('b', ['a'])] })), []);   // 対
});

test('計画: 形の誤り (タスクが無い・id が無い・依存が配列でない・時間が数でない) を誤りにする', () => {
  assert.deepEqual(codes(P.plan({ tasks: [] })), ['no_tasks']);
  assert.deepEqual(codes(P.plan(null)), ['no_tasks']);
  assert.deepEqual(codes(P.plan({ tasks: [{ title: 'x' }] })), ['bad_id']);
  assert.deepEqual(codes(P.plan({ tasks: [{ id: 'a', dependencies: 'b' }] })), ['bad_dependencies']);
  assert.deepEqual(codes(P.plan({ tasks: [{ id: 'a', minutes: -1 }] })), ['bad_minutes']);
});

test('計画: 依存が全体で 0 件なら警告する。1 件でもあれば警告しない', () => {
  const flat = P.plan({ failure: 'continue', tasks: [T('a'), T('b'), T('c')] });
  assert.deepEqual([flat.ok, flat.warnings.map(w => w.code)], [true, ['no_dependencies']]);
  assert.deepEqual(flat.waves, [['a', 'b', 'c']]);
  assert.deepEqual(P.plan({ failure: 'continue', tasks: [T('a'), T('b', ['a'])] }).warnings, []);
});

test('コマンド: limit と plan は JSON を出し、誤りなら終了コード 1', (t) => {
  const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
  const lim = run('limit');
  assert.equal(lim.status, 0, lim.stderr);
  const got = JSON.parse(lim.stdout);
  assert.ok(Number.isInteger(got.limit) && got.limit >= 1 && got.limit <= 8);
  assert.equal(run('limit', '--want', '0').status, 1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'raa-par-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const good = path.join(dir, 'good.json'), bad = path.join(dir, 'bad.json');
  fs.writeFileSync(good, JSON.stringify({ failure: 'abort', tasks: [T('a', [], 2), T('b', ['a'], 3)] }));
  fs.writeFileSync(bad, JSON.stringify({ tasks: [T('a'), { id: 'b', deps: ['a'] }] }));
  const ok = run('plan', good);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).minutes, 5);
  const ng = run('plan', bad);
  assert.equal(ng.status, 1);
  assert.equal(JSON.parse(ng.stdout).errors[0].code, 'unknown_key');
  assert.equal(run('plan', path.join(dir, 'none.json')).status, 1);
  assert.equal(run('なにか').status, 1);
});

// ---- 作業場の隔離 (一時フォルダに作った git のリポジトリで確かめる) ----
const { execFileSync } = require('node:child_process');
const TEL = require('../hooks/telemetry.cjs');
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function repo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'raa-wt-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.raa-guard/\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'first\n');
  git(dir, 'add', '.');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init');
  return dir;
}
const child = (root, run, id) => path.join(root, '.raa-guard', 'parallel', run, id);
const runLog = (root, run) => fs.readFileSync(path.join(root, '.raa-guard', 'parallel', run, 'run.jsonl'), 'utf8').split('\n').filter(Boolean);

test('隔離: 親に未コミットの変更がある時は作らない。清潔なら作る', (t) => {
  const root = repo(t);
  fs.writeFileSync(path.join(root, 'a.txt'), 'changed\n');
  assert.deepEqual(P.prepare(root, 'r1', ['x', 'y']), { ok: false, error: 'parent_dirty' });
  assert.equal(fs.existsSync(child(root, 'r1', 'x')), false);
  git(root, 'checkout', '-q', '--', 'a.txt');
  const r = P.prepare(root, 'r1', ['x', 'y']);
  assert.equal(r.ok, true);
  assert.deepEqual(r.children.map(c => c.id), ['x', 'y']);
  assert.ok(fs.existsSync(path.join(child(root, 'r1', 'x'), 'a.txt')));
});

test('隔離: 子は全員同じ基点で、子の変更は親にもほかの子にも現れない', (t) => {
  const root = repo(t), head = git(root, 'rev-parse', 'HEAD');
  const r = P.prepare(root, 'r1', ['x', 'y']);
  assert.equal(r.base, head);
  for (const c of r.children) assert.equal(git(c.dir, 'rev-parse', 'HEAD'), head);
  fs.writeFileSync(path.join(child(root, 'r1', 'x'), 'a.txt'), 'x が書いた\n');
  fs.writeFileSync(path.join(child(root, 'r1', 'x'), 'new.txt'), 'x\n');
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'first\n');
  assert.equal(fs.readFileSync(path.join(child(root, 'r1', 'y'), 'a.txt'), 'utf8'), 'first\n');
  assert.equal(fs.existsSync(path.join(child(root, 'r1', 'y'), 'new.txt')), false);
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('隔離: git でない場所・使えない名前・id の重複・既にある作業場は、何も作らずに誤りにする', (t) => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'raa-nogit-'));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  assert.equal(P.prepare(plain, 'r1', ['x']).error, 'not_git');
  const root = repo(t);
  for (const [run, ids] of [['r 1', ['x']], ['r1', ['../x']], ['r1', ['a/b']], ['r1', ['x'.repeat(41)]], ['r1', []]]) {
    assert.equal(P.prepare(root, run, ids).error, 'bad_name', JSON.stringify([run, ids]));
  }
  assert.equal(P.prepare(root, 'r1', ['x', 'x']).error, 'duplicate_id');
  assert.equal(fs.existsSync(path.join(root, '.raa-guard', 'parallel')), false);        // ここまで何も作っていない
  assert.equal(P.prepare(root, 'r1', ['x']).ok, true);
  const again = P.prepare(root, 'r1', ['x', 'y']);
  assert.deepEqual([again.error, again.ids], ['exists', ['x']]);
  assert.equal(fs.existsSync(child(root, 'r1', 'y')), false);
});

test('隔離: 途中で失敗したら、その回に作った作業場を取り除いて誤りを返す', (t) => {
  const root = repo(t);
  let adds = 0;
  const flaky = (args, cwd) => {
    if (args[0] === 'worktree' && args[1] === 'add' && ++adds === 2) throw new Error('boom');
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };
  const r = P.prepare(root, 'r1', ['x', 'y', 'z'], { git: flaky });
  assert.deepEqual([r.ok, r.error, r.id], [false, 'worktree_failed', 'y']);
  assert.equal(fs.existsSync(child(root, 'r1', 'x')), false);
  assert.equal(git(root, 'worktree', 'list').split('\n').length, 1);                    // 親だけが残る
});

test('片付け: 変更のある子は force が無ければ取り除かない。force があれば取り除く', (t) => {
  const root = repo(t);
  P.prepare(root, 'r1', ['x', 'y']);
  fs.writeFileSync(path.join(child(root, 'r1', 'x'), 'new.txt'), 'x\n');
  const kept = P.cleanup(root, 'r1', false);
  assert.deepEqual([kept.ok, kept.error, kept.ids], [false, 'child_dirty', ['x']]);
  assert.ok(fs.existsSync(child(root, 'r1', 'x')) && fs.existsSync(child(root, 'r1', 'y')));   // どれも消していない
  const gone = P.cleanup(root, 'r1', true);
  assert.deepEqual([gone.ok, gone.removed], [true, ['x', 'y']]);
  assert.equal(fs.existsSync(child(root, 'r1', 'x')), false);
  assert.equal(git(root, 'worktree', 'list').split('\n').length, 1);
  // 対: 変更の無い子は force が無くても取り除く
  P.prepare(root, 'r2', ['x']);
  assert.deepEqual(P.cleanup(root, 'r2', false).removed, ['x']);
});

test('記録: 作った・取り除いたが 1 行ずつ残り、フックの記録にも残る', (t) => {
  const root = repo(t), head = git(root, 'rev-parse', 'HEAD');
  P.prepare(root, 'r1', ['x', 'y']);
  P.cleanup(root, 'r1', false);
  const raw = runLog(root, 'r1');
  for (const l of raw) assert.ok(Buffer.byteLength(l) < 4096);
  const got = raw.map(l => JSON.parse(l));
  assert.deepEqual(got.map(l => `${l.event}:${l.id}`), ['prepared:x', 'prepared:y', 'removed:x', 'removed:y']);
  for (const l of got) { assert.deepEqual(Object.keys(l).sort(), ['base', 'event', 'id', 'ts']); assert.equal(l.base, head); }
  const tel = fs.readFileSync(TEL.file(root), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.deepEqual(tel.map(l => `${l.hook}:${l.kind}/${l.code}`), ['parallel:check/prepared', 'parallel:check/cleaned']);
});

test('隔離: 作った作業場には、破壊操作を止めるフックが登録される。片付けはその登録を変更に数えない', (t) => {
  const root = repo(t);
  const r = P.prepare(root, 'r1', ['x']);
  const f = path.join(r.children[0].dir, '.claude', 'settings.local.json');
  const pre = JSON.parse(fs.readFileSync(f, 'utf8')).hooks.PreToolUse;
  assert.equal(pre.length, 1);
  const cmd = pre[0].hooks[0].command, file = /"([^"]+)"/.exec(cmd)[1];
  assert.equal(path.basename(file), 'child-guard.cjs');
  assert.ok(fs.existsSync(file));
  // 実際にその登録のコマンドを子の作業場で動かすと、破壊操作が止まる
  const p = spawnSync(process.execPath, [file], { input: JSON.stringify({ cwd: r.children[0].dir, tool_name: 'Bash', tool_input: { command: 'git push' } }), encoding: 'utf8', cwd: r.children[0].dir, env: { ...process.env, CLAUDE_PROJECT_DIR: r.children[0].dir } });
  assert.equal(JSON.parse(p.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual(P.cleanup(root, 'r1', false).removed, ['x']);          // 登録のファイルだけなら、変更なしとして取り除ける
  assert.equal(fs.existsSync(r.children[0].dir), false);
});

test('隔離: 登録のファイルのほかに変更があれば、今までどおり取り除かない', (t) => {
  const root = repo(t);
  const r = P.prepare(root, 'r1', ['x']);
  fs.writeFileSync(path.join(r.children[0].dir, '.claude', 'other.json'), '{}');
  assert.equal(P.cleanup(root, 'r1', false).error, 'child_dirty');
  assert.ok(fs.existsSync(path.join(r.children[0].dir, '.claude', 'settings.local.json')));   // 取り除かない時は、登録も消さない
});

test('隔離: フックの登録に失敗した作業場は取り除き、その回に作った分も取り除いて誤りを返す', (t) => {
  const root = repo(t);
  // .claude がフォルダではなくファイルだと、登録のファイルを置けない
  fs.writeFileSync(path.join(root, '.claude'), 'これはファイル\n');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'file');
  const r = P.prepare(root, 'r1', ['x', 'y']);
  assert.deepEqual([r.ok, r.error, r.id], [false, 'worktree_failed', 'x']);
  assert.equal(fs.existsSync(child(root, 'r1', 'x')), false);
  assert.equal(git(root, 'worktree', 'list').split('\n').length, 1);       // 親だけが残る
});

test('コマンド: prepare は計画に誤りがあれば作らない。正しければ作り、cleanup で取り除く', (t) => {
  const root = repo(t);
  const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'raa-par-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const good = path.join(dir, 'good.json'), bad = path.join(dir, 'bad.json');
  fs.writeFileSync(good, JSON.stringify({ failure: 'abort', tasks: [T('a'), T('b', ['a'])] }));
  fs.writeFileSync(bad, JSON.stringify({ tasks: [T('a'), { id: 'b', deps: ['a'] }] }));
  assert.equal(run('prepare', root, 'r1', bad).status, 1);
  assert.equal(fs.existsSync(path.join(root, '.raa-guard', 'parallel')), false);
  const ok = run('prepare', root, 'r1', good);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const got = JSON.parse(ok.stdout);
  assert.deepEqual([got.children.map(c => c.id), got.waves], [['a', 'b'], [['a'], ['b']]]);
  assert.equal(run('cleanup', root, 'r1').status, 0);
  assert.equal(fs.existsSync(child(root, 'r1', 'a')), false);
});

// ---- 失敗の方針と、結果の締め (完了は「失敗が無いこと」ではなく、全部が済んだことで決める) ----

const FIVE = (failure) => ({ failure, tasks: [T('a'), T('b', ['a']), T('c', ['a']), T('d', ['b', 'c']), T('e')] });

test('計画: 失敗の方針 (failure) が無い計画・値の違う計画は誤り。abort と continue は通る', () => {
  assert.deepEqual(codes(P.plan({ tasks: [T('a'), T('b', ['a'])] })), ['no_failure_policy']);
  for (const v of ['stop', '', 0, null, true, ['abort']]) assert.deepEqual(codes(P.plan({ failure: v, tasks: [T('a'), T('b', ['a'])] })), [v === null ? 'no_failure_policy' : 'bad_failure_policy'], String(v));
  assert.equal(P.plan({ failure: 'abort', tasks: [T('a'), T('b', ['a'])] }).ok, true);
  assert.equal(P.plan({ failure: 'continue', tasks: [T('a'), T('b', ['a'])] }).ok, true);
  assert.deepEqual(codes(P.plan({ tasks: [T('a'), { id: 'b', deps: ['a'] }] })), ['unknown_key']);   // ほかの誤りが先
});

test('締め: 全部 done の時だけ complete。失敗が 0 件でも、結果の無い作業があれば complete にしない', () => {
  const all = P.settle(FIVE('abort'), { a: 'done', b: 'done', c: 'done', d: 'done', e: 'done' });
  assert.deepEqual([all.ok, all.complete, all.pct, all.total], [true, true, 100, 5]);
  assert.deepEqual(all.counts, { done: 5, failed: 0, skipped: 0, unknown: 0 });
  for (const policy of ['abort', 'continue']) {
    const part = P.settle(FIVE(policy), { a: 'done', b: 'done' });
    assert.deepEqual([part.ok, part.complete, part.pct], [true, false, 40], policy);
    assert.deepEqual(part.counts, { done: 2, failed: 0, skipped: 0, unknown: 3 }, policy);
    assert.deepEqual(part.statuses, { a: 'done', b: 'done', c: 'unknown', d: 'unknown', e: 'unknown' }, policy);
  }
  const none = P.settle(FIVE('abort'), {});
  assert.deepEqual([none.complete, none.counts.failed, none.counts.unknown], [false, 0, 5]);
  assert.equal(P.settle(FIVE('abort'), null).complete, false);
});

test('締め: abort は失敗が 1 つでもあれば残りを「飛ばした」にする。continue は依存先が落ちた作業だけを飛ばす', () => {
  const res = { a: 'done', b: 'failed' };
  assert.deepEqual(P.settle(FIVE('abort'), res).statuses, { a: 'done', b: 'failed', c: 'skipped', d: 'skipped', e: 'skipped' });
  assert.deepEqual(P.settle(FIVE('continue'), res).statuses, { a: 'done', b: 'failed', c: 'unknown', d: 'skipped', e: 'unknown' });
  const more = P.settle(FIVE('continue'), { a: 'done', b: 'failed', c: 'done', e: 'done' });
  assert.deepEqual(more.counts, { done: 3, failed: 1, skipped: 1, unknown: 0 });
  assert.deepEqual([more.pct, more.complete], [60, false]);
  assert.deepEqual(P.settle(FIVE('continue'), { a: 'failed' }).statuses, { a: 'failed', b: 'skipped', c: 'skipped', d: 'skipped', e: 'unknown' });
  assert.deepEqual(P.settle(FIVE('abort'), { a: 'done', b: 'failed', e: 'done' }).statuses.e, 'done');   // 済んだ結果は変えない
});

test('締め: done・failed 以外の値は「未決着」。計画に無い id の結果・誤りのある計画は誤りにする', () => {
  const odd = P.settle(FIVE('abort'), { a: 'ok', b: 'done' });
  assert.deepEqual([odd.statuses.a, odd.complete], ['unknown', false]);
  assert.equal(P.settle(FIVE('abort'), { a: 'done', b: 'failed', c: 'たぶん済み' }).statuses.c, 'unknown');
  const stray = P.settle(FIVE('abort'), { a: 'done', z: 'done' });
  assert.deepEqual([stray.ok, stray.errors.map(e => e.code)], [false, ['unknown_result']]);
  const bad = P.settle({ tasks: [T('a')] }, { a: 'done' });
  assert.deepEqual([bad.ok, bad.errors.map(e => e.code)], [false, ['no_failure_policy']]);
});

test('コマンド: settle は complete の時だけ終了コード 0', (t) => {
  const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'raa-par-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spec = path.join(dir, 'plan.json'), full = path.join(dir, 'full.json'), part = path.join(dir, 'part.json');
  fs.writeFileSync(spec, JSON.stringify({ failure: 'continue', tasks: [T('a'), T('b', ['a'])] }));
  fs.writeFileSync(full, JSON.stringify({ a: 'done', b: 'done' }));
  fs.writeFileSync(part, JSON.stringify({ a: 'done' }));
  const ok = run('settle', spec, full);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(JSON.parse(ok.stdout).complete, true);
  const ng = run('settle', spec, part);
  assert.equal(ng.status, 1);
  assert.deepEqual(JSON.parse(ng.stdout).counts, { done: 1, failed: 0, skipped: 0, unknown: 1 });
  assert.equal(run('settle', spec, path.join(dir, 'none.json')).status, 1);
  assert.equal(run('settle', spec).status, 1);
});
