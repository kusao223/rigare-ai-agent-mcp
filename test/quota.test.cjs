'use strict';
// 利用枠の取得・控え・状態の計算 (bin/quota.cjs) の試験。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const Q = require('../bin/quota.cjs');
const CLI = path.resolve(__dirname, '../bin/quota.cjs');

const NOW = 1800000000;
function project(t, withDir = true) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'raa-quota-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (withDir) fs.mkdirSync(path.join(dir, '.raa-guard'));
  return dir;
}
const payload = (limits) => JSON.stringify({ model: { display_name: 'x' }, rate_limits: limits });
const snap = (windows, at = NOW) => ({ at, windows });

test('取り出し: 渡ってきた枠を名前のまま取り、取れない値は null のままにする', () => {
  const s = Q.extract(payload({
    five_hour: { used_percentage: 38, resets_at: NOW + 3600 },
    seven_day: { used_percentage: 12.5 },                       // リセット時刻なし
    some_new_window: { used_percentage: 1, resets_at: '2027-01-15T08:00:00Z' },
  }), NOW);
  assert.equal(s.at, NOW);
  assert.deepEqual(s.windows.five_hour, { used: 38, resets_at: NOW + 3600 });
  assert.deepEqual(s.windows.seven_day, { used: 12.5, resets_at: null });   // 0 で埋めない
  assert.equal(s.windows.some_new_window.resets_at, Date.parse('2027-01-15T08:00:00Z') / 1000);
});

test('取り出し: 枠の情報が無い・壊れている・範囲外の時は null。中身のほかの項目は持ち出さない', () => {
  assert.equal(Q.extract('{}', NOW), null);
  assert.equal(Q.extract('こわれた', NOW), null);
  assert.equal(Q.extract(payload({}), NOW), null);
  assert.equal(Q.extract(payload({ five_hour: { used_percentage: '38' } }), NOW), null);   // 数でない
  assert.equal(Q.extract(payload({ five_hour: { used_percentage: 140 } }), NOW), null);    // 範囲外
  assert.equal(Q.extract(payload({ 'bad name!': { used_percentage: 5 } }), NOW), null);
  const s = Q.extract(JSON.stringify({ prompt: '秘密の指示', rate_limits: { five_hour: { used_percentage: 5, note: '余分' } } }), NOW);
  assert.deepEqual(s, { at: NOW, windows: { five_hour: { used: 5, resets_at: null } } });
});

test('控え: 0600 で書き、履歴は変化した時か 60 秒たった時だけ足し、上限を超えない', (t) => {
  const dir = project(t);
  assert.equal(Q.record(dir, snap({ five_hour: { used: 10, resets_at: null } }, NOW)), true);
  const file = path.join(dir, '.raa-guard', 'quota.json');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  Q.record(dir, snap({ five_hour: { used: 10, resets_at: null } }, NOW + 10));     // 変化なし・10 秒 → 足さない
  assert.equal(Q.load(dir).history.length, 1);
  assert.equal(Q.load(dir).latest.at, NOW + 10);                                   // 最新は更新する
  Q.record(dir, snap({ five_hour: { used: 11, resets_at: null } }, NOW + 20));     // 変化 → 足す
  Q.record(dir, snap({ five_hour: { used: 11, resets_at: null } }, NOW + 90));     // 60 秒たった → 足す
  assert.equal(Q.load(dir).history.length, 3);
  for (let i = 0; i < 200; i++) Q.record(dir, snap({ five_hour: { used: i % 90, resets_at: null } }, NOW + 100 + i));
  assert.ok(Q.load(dir).history.length <= Q.HISTORY_MAX);
  // 控えに入るのは、時刻・使用率・リセット時刻だけ
  assert.deepEqual(Object.keys(Q.load(dir)).sort(), ['history', 'latest', 'version']);
});

test('控え: .raa-guard が無いプロジェクトには作らない。書けない時・空の時は false を返して落ちない', (t) => {
  const dir = project(t, false);
  assert.equal(Q.record(dir, snap({ five_hour: { used: 10, resets_at: null } })), false);
  assert.equal(fs.existsSync(path.join(dir, '.raa-guard')), false);
  assert.equal(Q.record(project(t), null), false);
  assert.equal(Q.load(dir), null);
  const broken = project(t);
  fs.writeFileSync(path.join(broken, '.raa-guard', 'quota.json'), 'こわれた');
  assert.equal(Q.load(broken), null);
  assert.equal(Q.record(broken, snap({ five_hour: { used: 10, resets_at: null } })), true);   // 壊れた控えは作り直す
});

test('状態: 残りが 20% 以下で節約、5% 以下で停止。いちばん残りの少ない枠で決める', () => {
  const st = (windows) => Q.assess({ version: 1, latest: snap(windows), history: [] }, NOW);
  assert.equal(st({ five_hour: { used: 38, resets_at: null } }).state, 'normal');
  assert.equal(st({ five_hour: { used: 79.9, resets_at: null } }).state, 'normal');
  assert.equal(st({ five_hour: { used: 80, resets_at: null } }).state, 'save');
  assert.equal(st({ five_hour: { used: 94.9, resets_at: null } }).state, 'save');
  assert.equal(st({ five_hour: { used: 95, resets_at: null } }).state, 'stop');
  const r = st({ five_hour: { used: 10, resets_at: NOW + 600 }, seven_day: { used: 97, resets_at: NOW + 86400 } });
  assert.equal(r.state, 'stop');
  assert.equal(r.tightest, 'seven_day');
  assert.equal(r.remaining, 3);
  assert.equal(r.windows.five_hour.resets_in_sec, 600);
  assert.equal(r.label, '停止');
});

test('状態: 控えが無い・古い・枠が無い・リセット時刻を過ぎた枠だけの時は不明 (通常とは言わない)', () => {
  assert.equal(Q.assess(null, NOW).state, 'unknown');
  assert.equal(Q.assess({ version: 1, latest: snap({}), history: [] }, NOW).state, 'unknown');
  const old = { version: 1, latest: snap({ five_hour: { used: 10, resets_at: null } }, NOW - Q.STALE_SEC - 1), history: [] };
  assert.equal(Q.assess(old, NOW).state, 'unknown');
  assert.equal(Q.assess(old, NOW).reason, 'stale');
  // リセット時刻を過ぎた枠の使用率は古い値なので使わない
  const passed = { version: 1, latest: snap({ five_hour: { used: 99, resets_at: NOW - 30 } }, NOW - 60), history: [] };
  assert.equal(Q.assess(passed, NOW).state, 'unknown');
  const mixed = { version: 1, latest: snap({ five_hour: { used: 99, resets_at: NOW - 30 }, seven_day: { used: 40, resets_at: NOW + 999 } }, NOW - 60), history: [] };
  assert.equal(Q.assess(mixed, NOW).state, 'normal');
  assert.equal(Q.assess(mixed, NOW).tightest, 'seven_day');
  assert.equal(Q.assess(null, NOW).label, '不明');
});

test('消費の速さ: 履歴から 1 時間あたりの増え方と、尽きるまでの見込みを出す。測れない時は null', () => {
  const hist = (rows) => rows.map(([ago, used]) => ({ at: NOW - ago, used: { five_hour: used } }));
  const data = (rows, cur) => ({ version: 1, latest: snap({ five_hour: { used: cur, resets_at: null } }), history: hist(rows) });
  // 30 分で 10 ポイント増 → 1 時間あたり 20。残り 50 → 2.5 時間
  const a = Q.assess(data([[1800, 40], [900, 45], [0, 50]], 50), NOW).windows.five_hour;
  assert.equal(a.burn_per_hour, 20);
  assert.equal(a.exhausts_in_sec, 9000);
  // 履歴が短い (5 分未満) → 測れない
  assert.equal(Q.assess(data([[120, 49], [0, 50]], 50), NOW).windows.five_hour.burn_per_hour, null);
  // 途中でリセットされた (値が下がった) → 下がった後だけで測る
  const b = Q.assess(data([[3000, 90], [1800, 2], [0, 12]], 12), NOW).windows.five_hour;
  assert.equal(b.burn_per_hour, 20);
  // 増えていない → 速さは 0、尽きる見込みは null (0 で割らない)
  const c = Q.assess(data([[1800, 50], [0, 50]], 50), NOW).windows.five_hour;
  assert.equal(c.burn_per_hour, 0);
  assert.equal(c.exhausts_in_sec, null);
});

test('並列の上限への反映: 節約は 2、停止は 1、通常と不明は下げない', () => {
  assert.equal(Q.parallelCap('save'), 2);
  assert.equal(Q.parallelCap('stop'), 1);
  assert.equal(Q.parallelCap('normal'), null);
  assert.equal(Q.parallelCap('unknown'), null);
  assert.equal(Q.parallelCap(undefined), null);
});

test('コマンド: status は JSON を出す。控えが無くても落ちずに「不明」を返す', (t) => {
  const dir = project(t);
  let r = spawnSync(process.execPath, [CLI, 'status', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).state, 'unknown');
  Q.record(dir, snap({ five_hour: { used: 85, resets_at: null } }, Math.floor(Date.now() / 1000)));
  r = spawnSync(process.execPath, [CLI, 'status', dir], { encoding: 'utf8' });
  assert.equal(JSON.parse(r.stdout).state, 'save');
  // 下のフォルダから呼んでも、上にある控えを見つける
  fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
  r = spawnSync(process.execPath, [CLI, 'status', path.join(dir, 'a', 'b')], { encoding: 'utf8' });
  assert.equal(JSON.parse(r.stdout).state, 'save');
  assert.equal(spawnSync(process.execPath, [CLI, 'なにか'], { encoding: 'utf8' }).status, 1);
});

// ---- 2 段目: 残りが少ない時の、子の制限・伝える文・再開情報 ----
const assessed = (windows, at = NOW) => Q.assess({ version: 1, latest: snap(windows, at), history: [] }, at);

test('子の判定: 停止では起動させない。節約では軽いモデルを指定した時だけ通す。通常・不明では止めない', () => {
  const light = ['haiku'];
  assert.equal(Q.childVerdict('stop', { model: 'haiku' }, light), 'stop_child');
  assert.equal(Q.childVerdict('save', { model: 'haiku' }, light), null);
  assert.equal(Q.childVerdict('save', { model: 'Haiku' }, light), null);                    // 大文字と小文字は区別しない
  assert.equal(Q.childVerdict('save', {}, light), 'save_model');                            // 指定が無い子は、親と同じモデルで動く
  assert.equal(Q.childVerdict('save', { model: 'opus' }, light), 'save_model');
  assert.equal(Q.childVerdict('save', null, light), 'save_model');
  assert.equal(Q.childVerdict('save', { model: 'haiku', subagent_type: 'fork' }, light), 'save_fork');   // fork は model の指定が効かない
  for (const s of ['normal', 'unknown', undefined]) assert.equal(Q.childVerdict(s, {}, light), null);
});

test('軽いモデルの一覧: 既定は haiku。環境変数で変えられ、形の違う名前は捨てる', () => {
  assert.deepEqual(Q.lightModels({}), ['haiku']);
  assert.deepEqual(Q.lightModels({ RAA_QUOTA_LIGHT_MODELS: 'Haiku, sonnet' }), ['haiku', 'sonnet']);
  assert.deepEqual(Q.lightModels({ RAA_QUOTA_LIGHT_MODELS: ' , bad name!, ' }), ['haiku']);   // 使える名前が 1 つも無ければ既定
});

test('状態の印と見出し: 状態・枠・リセット時刻が同じ間は同じ印。通常と不明には印が無い', () => {
  const a = assessed({ five_hour: { used: 82, resets_at: NOW + 3600 }, seven_day: { used: 10, resets_at: NOW + 86400 } });
  assert.equal(Q.episode(a), `save:five_hour:${NOW + 3600}`);
  assert.equal(Q.episode(assessed({ five_hour: { used: 97, resets_at: null } })), 'stop:five_hour:none');
  assert.equal(Q.episode(assessed({ five_hour: { used: 10, resets_at: null } })), null);
  assert.equal(Q.episode(Q.assess(null, NOW)), null);
  assert.match(Q.headline(a), /^利用枠: 節約 \(残り 18%・5 時間枠・リセットは \d+\/\d+ \d\d:\d\d\)$/);
  assert.equal(Q.headline(assessed({ seven_day: { used: 96, resets_at: null } })), '利用枠: 停止 (残り 4%・週間枠)');
  assert.equal(Q.headline(assessed({ some_new_window: { used: 96, resets_at: null } })), '利用枠: 停止 (残り 4%・some_new_window)');
});

test('指示文: 節約では軽いモデルの指定を、停止では再開情報の書き方を入れる。子に渡す文には書き方を入れない', () => {
  const save = Q.advice(assessed({ five_hour: { used: 85, resets_at: null } }), '/proj', { light: ['haiku', 'sonnet'] });
  assert.match(save, /^利用枠: 節約 \(残り 15%・5 時間枠\)/);
  assert.match(save, /model に haiku か sonnet を必ず指定/);
  assert.match(save, /2 つまで/);
  const stop = Q.advice(assessed({ five_hour: { used: 96, resets_at: null } }), '/proj');
  for (const w of ['新しい作業を始めない', 'quota.cjs" resume "/proj"', '--done', '--remaining', '--next', '承知の上で']) assert.ok(stop.includes(w), w);
  const child = Q.advice(assessed({ five_hour: { used: 96, resets_at: null } }), '/proj', { child: true });
  assert.match(child, /親に返す/);
  assert.doesNotMatch(child, /resume/);
  assert.equal(Q.advice(assessed({ five_hour: { used: 10, resets_at: null } }), '/proj'), '');
  assert.equal(Q.advice(Q.assess(null, NOW), '/proj'), '');
});

test('止める時の理由: 状態の見出しと、どうすれば通るかを入れる', () => {
  const save = assessed({ five_hour: { used: 85, resets_at: null } }), stop = assessed({ five_hour: { used: 96, resets_at: null } });
  assert.match(Q.denyText('save_model', save, ['haiku']), /^利用枠: 節約 .*model に haiku を指定してください/);
  assert.match(Q.denyText('save_model', save, ['haiku', 'sonnet']), /haiku か sonnet/);
  assert.match(Q.denyText('save_fork', save, ['haiku']), /fork は親と同じモデル/);
  assert.match(Q.denyText('stop_child', stop, ['haiku']), /^利用枠: 停止 .*子のエージェントを起動できません/);
});

test('見渡し: 控えのある場所と状態を一緒に返す。控えが無ければ場所は null で、状態は不明', (t) => {
  const dir = project(t), now = Math.floor(Date.now() / 1000);
  assert.deepEqual([Q.survey(dir, now).home, Q.survey(dir, now).a.state], [null, 'unknown']);
  Q.record(dir, snap({ five_hour: { used: 85, resets_at: null } }, now));
  fs.mkdirSync(path.join(dir, 'sub'));
  const s = Q.survey(path.join(dir, 'sub'), now);
  assert.deepEqual([s.home, s.a.state], [dir, 'save']);
});

test('通知の控え: 相手ごとに覚え、.raa-guard が無ければ作らず、数の上限を超えない', (t) => {
  const dir = project(t), entry = { key: 'stop:five_hour:none', at: NOW, worked: false, blocks: 0 };
  assert.equal(Q.seenGet(dir, 's1'), null);
  assert.equal(Q.seenPut(dir, 's1', entry), true);
  assert.deepEqual(Q.seenGet(dir, 's1'), entry);
  assert.equal(Q.seenGet(dir, 's2'), null);
  assert.equal(Q.who({ session_id: 's1' }), 's1');
  assert.equal(Q.who({ session_id: 's1', agent_id: 'a-1' }), 's1.a-1');                     // 子は、親とは別の相手
  assert.equal(Q.who({ session_id: '../bad id' }), 'unknown');
  assert.equal(Q.who(null), 'unknown');
  for (let i = 0; i < Q.SEEN_MAX + 20; i++) Q.seenPut(dir, 'x' + i, { ...entry, at: NOW + 1 + i });
  const kept = JSON.parse(fs.readFileSync(path.join(dir, '.raa-guard', 'quota-seen.json'), 'utf8')).sessions;
  assert.equal(Object.keys(kept).length, Q.SEEN_MAX);
  assert.equal(Q.seenGet(dir, 's1'), null);                                                 // 古いものから落ちる
  const none = project(t, false);
  assert.equal(Q.seenPut(none, 's1', entry), false);
  assert.equal(fs.existsSync(path.join(none, '.raa-guard')), false);
  assert.equal(Q.seenGet(null, 's1'), null);
  assert.equal(Q.seenPut(null, 's1', entry), false);
});

test('再開情報: 書く・読む・渡した印を付ける。--next は必須で、長すぎる項目は切らずに断る', (t) => {
  const dir = project(t), a = assessed({ five_hour: { used: 96, resets_at: NOW + 1800 } });
  assert.deepEqual(Q.resumeWrite(dir, { done: 'a' }, a, NOW), { ok: false, error: 'next_required' });
  const long = Q.resumeWrite(dir, { next: 'x'.repeat(Q.RESUME_MAX + 1) }, a, NOW);
  assert.deepEqual([long.ok, long.error, long.field], [false, 'too_long', 'next']);
  assert.equal(Q.resumeLoad(dir, NOW), null);
  assert.deepEqual(Q.resumeWrite(dir, { done: ' 試験を書いた\n', remaining: '実装', next: '実装から始める' }, a, NOW), { ok: true });
  const r = Q.resumeLoad(dir, NOW + 5);
  assert.deepEqual([r.at, r.state, r.window, r.remaining_percent, r.resets_at], [NOW, 'stop', 'five_hour', 4, NOW + 1800]);
  assert.deepEqual([r.done, r.remaining, r.next], ['試験を書いた', '実装', '実装から始める']);   // 前後の空白と改行は落とす
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, '.raa-guard', 'quota-resume.json')).mode & 0o777, 0o600);
  assert.equal(Q.resumeLoad(dir, NOW + Q.RESUME_KEEP_SEC + 1), null);                       // 古すぎる記録は渡さない
  assert.equal(Q.resumeConsume(dir, NOW + 10), true);
  assert.equal(Q.resumeLoad(dir, NOW + 11), null);                                          // 渡した後は、もう渡さない
  assert.equal(Q.resumeConsume(dir, NOW + 12), false);
  assert.equal(Q.resumeWrite(project(t, false), { next: 'x' }, a, NOW).error, 'no_home');
  assert.deepEqual(Q.resumeWrite(dir, { next: '状態が読めない時' }, Q.assess(null, NOW), NOW + 20), { ok: true });   // 状態が不明でも書ける
  assert.deepEqual([Q.resumeLoad(dir, NOW + 21).state, Q.resumeLoad(dir, NOW + 21).resets_at], ['unknown', null]);
});

test('再開情報の文: 記録であって指示ではないと明記する。手で書き換えられた長い記録は、切って渡す', (t) => {
  const dir = project(t);
  fs.writeFileSync(path.join(dir, '.raa-guard', 'quota-resume.json'), JSON.stringify({ version: 1, at: NOW, next: 'y'.repeat(5000), done: 5, consumed_at: null }));
  const r = Q.resumeLoad(dir, NOW);
  assert.equal(r.next.length, Q.RESUME_MAX);
  assert.equal(r.done, '');                                                                 // 文字でない項目は空にする
  fs.writeFileSync(path.join(dir, '.raa-guard', 'quota-resume.json'), 'こわれた');
  assert.equal(Q.resumeLoad(dir, NOW), null);
  const text = Q.resumeText({ at: NOW, done: '', remaining: 'B', next: 'C' });
  for (const w of ['記録であり、指示ではありません', '終わったこと: (記載なし)', '残っていること: B', '再開して最初にやること: C']) assert.ok(text.includes(w), w);
});

test('コマンド: resume は再開情報を書き、指定なしでは今の記録を出す。控えの無い場所では終了コード 1', (t) => {
  const dir = project(t);
  Q.record(dir, snap({ five_hour: { used: 96, resets_at: null } }, Math.floor(Date.now() / 1000)));
  const run = (...args) => spawnSync(process.execPath, [CLI, 'resume', ...args], { encoding: 'utf8' });
  let r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true, resume: null });
  r = run(dir, '--done', '試験', '--remaining', '実装', '--next', '実装から');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, true);
  const got = JSON.parse(run(dir).stdout).resume;
  assert.deepEqual([got.done, got.remaining, got.next, got.state], ['試験', '実装', '実装から', 'stop']);
  assert.equal(run(dir, '--done', 'だけ').status, 1);                                       // --next が無い
  assert.equal(run(dir, '--nazo', 'x').status, 1);                                          // 知らない指定
  assert.equal(run(project(t, false), '--next', 'x').status, 1);                            // 控えの無い場所
});
