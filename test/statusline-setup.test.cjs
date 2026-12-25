'use strict';
// 版数表示 (statusLine) の設定を、利用者全体の設定へ自動で入れる。
// 試験は一時フォルダだけを使う。実際の ~/.claude には触らない。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const setup = require('../bin/statusline-setup.cjs');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'raa-sl-')); }
function read(dir) { return JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')); }

test('設定ファイルが無い時は作って入れる', () => {
  const dir = path.join(tmp(), 'nested');
  const r = setup.ensure({ dir });
  assert.strictEqual(r.status, 'installed');
  assert.deepStrictEqual(read(dir).statusLine, { type: 'command', command: 'raa-statusline' });
});

test('statusLine が無い時は入れ、ほかの項目はそのまま残す', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: 'x', hooks: { Stop: [] } }));
  const r = setup.ensure({ dir });
  assert.strictEqual(r.status, 'installed');
  const cfg = read(dir);
  assert.strictEqual(cfg.model, 'x');
  assert.deepStrictEqual(cfg.hooks, { Stop: [] });
  assert.strictEqual(cfg.statusLine.command, 'raa-statusline');
});

test('別の statusLine がある時は、控えを残して置き換える', () => {
  const dir = tmp();
  const other = { type: 'command', command: 'other-tool statusline', padding: 0 };
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ statusLine: other, env: { A: '1' } }));
  const r = setup.ensure({ dir });
  assert.strictEqual(r.status, 'replaced');
  assert.ok(r.backup && fs.existsSync(r.backup));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(r.backup, 'utf8')).statusLine, other);
  const cfg = read(dir);
  assert.strictEqual(cfg.statusLine.command, 'raa-statusline');
  assert.deepStrictEqual(cfg.env, { A: '1' });
});

test('すでに Rigare AI Agent の表示なら変えない (ファイルも書き直さない)', () => {
  for (const command of ['raa-statusline', 'node "/x/rigare/bin/statusline.cjs"', 'RAA_STATUSLINE_SOLO=1 raa-statusline']) {
    const dir = tmp();
    const body = JSON.stringify({ statusLine: { type: 'command', command, refreshInterval: 10 } });
    fs.writeFileSync(path.join(dir, 'settings.json'), body);
    const r = setup.ensure({ dir });
    assert.strictEqual(r.status, 'present', command);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), body);
  }
});

test('2 回実行しても結果は同じで、控えは増えない', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'other' } }));
  setup.ensure({ dir });
  const before = fs.readdirSync(dir).sort();
  assert.strictEqual(setup.ensure({ dir }).status, 'present');
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), before);
});

test('壊れた JSON や、オブジェクトでない設定には触らない', () => {
  for (const body of ['{ broken', '[1,2]', '"text"']) {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'settings.json'), body);
    const r = setup.ensure({ dir });
    assert.strictEqual(r.status, 'skipped', body);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), body);
  }
});

test('置き場は RAA_CLAUDE_DIR で変えられ、既定は ~/.claude', () => {
  const dir = tmp();
  assert.strictEqual(setup.claudeDir({ RAA_CLAUDE_DIR: dir }), dir);
  assert.strictEqual(setup.claudeDir({}), path.join(os.homedir(), '.claude'));
});

test('run は --no-statusline で何もしない。失敗しても例外を投げない', () => {
  const dir = tmp();
  assert.strictEqual(setup.run(['--no-statusline'], { RAA_CLAUDE_DIR: dir }, () => {}).status, 'skipped');
  assert.ok(!fs.existsSync(path.join(dir, 'settings.json')));
  const file = path.join(dir, 'not-a-dir');
  fs.writeFileSync(file, 'x');
  assert.strictEqual(setup.run([], { RAA_CLAUDE_DIR: file }, () => {}).status, 'skipped');
  assert.strictEqual(setup.run([], { RAA_CLAUDE_DIR: dir }, () => {}).status, 'installed');
});

test('raa.cjs の setup・init・activate が、版数表示の設定を呼んでいる', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bin', 'raa.cjs'), 'utf8');
  assert.strictEqual(src.split("require('./statusline-setup.cjs').run(args)").length - 1, 3);
});
