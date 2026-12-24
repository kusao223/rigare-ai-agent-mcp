'use strict';
// 版数表示 (bin/statusline.cjs) が利用枠を控え、状態を 1 語表示することの試験。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SRC = path.resolve(__dirname, '..');

test('利用枠: 渡ってきた値を控え、状態を 1 語表示する。quota.cjs が無くても表示は壊れない', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raa-sl-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'pkg');
  fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(SRC, 'bin', 'statusline.cjs'), path.join(pkg, 'bin', 'statusline.cjs'));
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'x', version: '9.9.9' }));
  const run = (payload) => {
    const r = spawnSync(process.execPath, [path.join(pkg, 'bin', 'statusline.cjs')], {
      cwd: pkg, input: JSON.stringify(payload), encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root, RAA_STATUSLINE_SOLO: '1' },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.replace(/\x1b\[[0-9;]*m/g, '');
  };
  const payload = { cwd: pkg, rate_limits: { five_hour: { used_percentage: 85 }, seven_day: { used_percentage: 30 } } };
  const file = path.join(pkg, '.raa-guard', 'quota.json');
  // quota.cjs が無い (古い配布物と同じ形): 今までどおり Rate を出し、落ちない
  const plain = run(payload);
  assert.match(plain, /Rate:85%/);
  assert.doesNotMatch(plain, /枠:/);
  // quota.cjs がある: 状態を出す。.raa-guard が無いプロジェクトには控えを作らない
  fs.copyFileSync(path.join(SRC, 'bin', 'quota.cjs'), path.join(pkg, 'bin', 'quota.cjs'));
  assert.match(run(payload), /枠:節約/);
  assert.equal(fs.existsSync(file), false);
  fs.mkdirSync(path.join(pkg, '.raa-guard'));
  assert.match(run(payload), /枠:節約/);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(saved.latest.windows).sort(), ['five_hour', 'seven_day']);
  assert.match(run({ cwd: pkg, rate_limits: { five_hour: { used_percentage: 10 } } }), /枠:通常/);
  assert.match(run({ cwd: pkg, rate_limits: { five_hour: { used_percentage: 99 } } }), /枠:停止/);
  // 利用枠が渡ってこない時は、状態を出さない (通常とは言わない)
  assert.doesNotMatch(run({ cwd: pkg }), /枠:/);
});
