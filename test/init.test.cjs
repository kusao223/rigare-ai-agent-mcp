'use strict';
// raa init の試験: フックの登録と、/raa-upgrade のコマンドファイルの設置。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const CLI = path.resolve(__dirname, '../bin/raa.cjs');

function project(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'raa-init-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const init = (dir) => spawnSync(process.execPath, [CLI, 'init', dir], { encoding: 'utf8' });
const settings = (dir) => JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
const commands = (cfg, event) => (cfg.hooks[event] || []).flatMap(g => g.hooks.map(h => h.command));
const names = (cfg, event) => commands(cfg, event).map(c => path.basename(c.replace(/"$/, '')));
const upgradeFile = (dir) => path.join(dir, '.claude', 'commands', 'raa-upgrade.md');

test('init: 宣言・並列・テスト駆動のフックを、決めたイベントに登録する', (t) => {
  const dir = project(t), r = init(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const cfg = settings(dir);
  assert.deepEqual(names(cfg, 'UserPromptSubmit'), ['declare-inject.cjs', 'parallel-hook.cjs', 'tdd-hook.cjs', 'quota-hook.cjs']);
  assert.deepEqual(names(cfg, 'Stop'), ['declare-gate.cjs', 'tdd-gate.cjs', 'quota-gate.cjs']);
  // 利用枠: 道具の後に伝えるフックと、子の起動前に止めるフック (子を起動する道具だけ)
  assert.deepEqual(names(cfg, 'PostToolUse'), ['quota-hook.cjs']);
  assert.deepEqual(names(cfg, 'PreToolUse'), ['quota-gate.cjs']);
  assert.deepEqual(cfg.hooks.PreToolUse.map(g => g.matcher), ['Agent|Task']);
  // 登録したフックのファイルは、どれも実際にある
  for (const c of ['UserPromptSubmit', 'Stop', 'PostToolUse', 'PreToolUse'].flatMap(e => commands(cfg, e))) {
    const m = /^node "(.+)"$/.exec(c);
    assert.ok(m && fs.existsSync(m[1]), c);
  }
});

test('init: /raa-upgrade のコマンドファイルを置く。中身は raa-upgrade を実行させる指示', (t) => {
  const dir = project(t);
  assert.equal(init(dir).status, 0);
  const text = fs.readFileSync(upgradeFile(dir), 'utf8');
  assert.match(text, /^---\n[\s\S]*description: [\s\S]*\n---\n/);
  assert.match(text, /^\s+raa-upgrade\s*$/m);
});

test('init: 2 回実行しても、登録もファイルも増えない', (t) => {
  const dir = project(t);
  init(dir);
  const first = fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8');
  const second = init(dir);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'), first);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.claude', 'commands')), ['raa-upgrade.md']);
});

test('init: 既にある設定・ほかのフック・既にあるコマンドファイルを壊さない', (t) => {
  const dir = project(t);
  fs.mkdirSync(path.join(dir, '.claude', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({
    env: { KEEP: '1' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }] },
  }));
  fs.writeFileSync(upgradeFile(dir), '自分で書いた内容\n');
  assert.equal(init(dir).status, 0);
  const cfg = settings(dir);
  assert.deepEqual(cfg.env, { KEEP: '1' });
  assert.deepEqual(commands(cfg, 'Stop').slice(0, 1), ['echo mine']);
  assert.deepEqual(names(cfg, 'Stop').slice(1), ['declare-gate.cjs', 'tdd-gate.cjs', 'quota-gate.cjs']);
  assert.deepEqual(commands(cfg, 'PreToolUse').slice(0, 1), ['echo pre']);
  assert.deepEqual(cfg.hooks.PreToolUse.map(g => g.matcher), ['Bash', 'Agent|Task']);   // 既にある登録の matcher は変えない
  assert.equal(fs.readFileSync(upgradeFile(dir), 'utf8'), '自分で書いた内容\n');   // 上書きしない
});
