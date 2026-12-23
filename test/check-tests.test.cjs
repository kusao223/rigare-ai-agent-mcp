'use strict';
// 試験の実行を確かめる道具の試験: 落ちる試験と、1 件も実行されない試験を「通った」にしないこと。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const C = require('../bin/check-tests.cjs');
const CLI = path.resolve(__dirname, '../bin/check-tests.cjs');

function files(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'raa-ct-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (name, body) => { const f = path.join(dir, name); fs.writeFileSync(f, body); return f; };
  const head = "const { test } = require('node:test'); const assert = require('node:assert/strict');\n";
  return {
    dir,
    pass: put('pass.test.cjs', head + "test('通る 1', () => assert.equal(1, 1));\ntest('通る 2', () => assert.ok(true));\n"),
    fail: put('fail.test.cjs', head + "test('通る', () => assert.ok(true));\ntest('落ちる', () => assert.equal(1, 2));\n"),
    empty: put('empty.test.cjs', "'use strict';\n// 試験が 1 件も無いファイル\n"),
  };
}

test('通る試験: 件数を読み、ok にする', (t) => {
  const f = files(t), r = C.run([f.pass]);
  assert.deepEqual([r.ok, r.tests, r.pass, r.fail], [true, 2, 2, 0]);
});

test('落ちる試験がある時は ok にしない', (t) => {
  const f = files(t), r = C.run([f.pass, f.fail]);
  assert.deepEqual([r.ok, r.error, r.tests, r.pass, r.fail], [false, 'failed', 4, 3, 1]);
});

test('1 件も実行されなかった時は、通ったことにしない', (t) => {
  const f = files(t), r = C.run([f.empty]);
  assert.deepEqual([r.ok, r.error], [false, 'no_tests']);
  assert.equal(r.pass, 0);
});

test('ファイルが無い時・指定が無い時は、実行せずに誤りにする', (t) => {
  const f = files(t);
  assert.deepEqual(C.run([f.pass, path.join(f.dir, 'none.test.cjs')]), { ok: false, error: 'missing_file', file: path.join(f.dir, 'none.test.cjs') });
  assert.deepEqual(C.run([]), { ok: false, error: 'no_files' });
  assert.deepEqual(C.run(undefined), { ok: false, error: 'no_files' });
});

test('コマンド: 通る時だけ終了コード 0。結果は JSON で出す', (t) => {
  const f = files(t);
  const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
  const ok = run(f.pass);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(JSON.parse(ok.stdout).tests, 2);
  for (const args of [[f.fail], [f.empty], [path.join(f.dir, 'none.test.cjs')], []]) {
    const ng = run(...args);
    assert.equal(ng.status, 1, JSON.stringify(args));
    assert.equal(JSON.parse(ng.stdout).ok, false);
  }
});
