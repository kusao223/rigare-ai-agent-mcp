'use strict';
// 端末の実際の背景色から、明るい背景 / 暗い背景を自動で判定すること (bin/term-theme.cjs) の試験。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SRC = path.resolve(__dirname, '..');
const { detect } = require('../bin/term-theme.cjs');

function box(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'raa-tt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Mac のターミナル: osascript の返事を差し替えて判定を見る
function mac(t, answer, more) {
  const calls = [];
  const run = (command, args) => {
    calls.push(command);
    if (command === 'ps') return 'ttys004 1\n';
    if (command === 'osascript') { assert.ok(args.includes('/dev/ttys004')); return answer; }
    return null;
  };
  const options = { platform: 'darwin', env: { TERM_PROGRAM: 'Apple_Terminal', TERM_SESSION_ID: 'A' }, cacheDir: box(t), run, now: 1000000, ...(more || {}) };
  return { calls, options, theme: detect(options) };
}

test('Mac のターミナル: タブの背景色で決める', (t) => {
  assert.equal(mac(t, '65535,65535,65535|Basic|Light\n').theme, 'light');
  assert.equal(mac(t, '0,0,0|Pro|Light\n').theme, 'dark');
  assert.equal(mac(t, '65278,62580,40092|Novel|Dark\n').theme, 'light');
  // Basic はシステムの外観に合わせて暗くなる。白と返ってきても、ダークモードなら暗い背景
  assert.equal(mac(t, '65535,65535,65535|Basic|Dark\n').theme, 'dark');
  // 読めない・許可されない時は、決めつけない
  assert.equal(mac(t, null).theme, null);
  assert.equal(mac(t, 'none\n').theme, null);
});

test('Mac: 結果を 60 秒控え、期限が切れたら読み直す。ほかの端末アプリでは何も起動しない', (t) => {
  const x = mac(t, '65535,65535,65535|Basic|Light\n');
  const count = () => x.calls.filter((c) => c === 'osascript').length;
  assert.equal(detect({ ...x.options, now: x.options.now + 59000 }), 'light');
  assert.equal(count(), 1);
  assert.equal(detect({ ...x.options, now: x.options.now + 61000 }), 'light');
  assert.equal(count(), 2);
  // 別のタブの控えは使わない
  detect({ ...x.options, env: { ...x.options.env, TERM_SESSION_ID: 'B' } });
  assert.equal(count(), 3);
  const other = mac(t, '65535,65535,65535|Basic|Light\n', { env: { TERM_PROGRAM: 'vscode' } });
  assert.equal(other.theme, null);
  assert.deepEqual(other.calls, []);
});

test('Windows のコマンドプロンプト: 画面色の設定で決める', (t) => {
  const win = (main, cmd) => detect({ platform: 'win32', env: {}, cacheDir: box(t), now: 1,
    run: (command, args) => (command === 'reg' ? (/cmd\.exe$/.test(args[1]) ? cmd : main) : null) });
  const row = (name, value) => `    ${name}    REG_DWORD    ${value}\r\n`;
  assert.equal(win(row('ScreenColors', '0xf0'), null), 'light');
  assert.equal(win(row('ScreenColors', '0x1f'), null), 'dark');
  assert.equal(win(row('ScreenColors', '0x7'), row('ScreenColors', '0xf0')), 'light');   // cmd.exe だけの設定が優先
  // 色の表が入れ替えてある時は、その色で決める (値は 0x00BBGGRR)
  assert.equal(win(row('ScreenColors', '0xf0') + row('ColorTable15', '0x201010'), null), 'dark');
  // 初期値のまま (0x07) は手がかりにしない。読めない時も決めつけない
  assert.equal(win(row('ScreenColors', '0x7'), null), null);
  assert.equal(win(null, null), null);
});

test('Windows Terminal: 開いているプロファイルの配色で決める', (t) => {
  const dir = box(t);
  const folder = path.join(dir, 'Microsoft', 'Windows Terminal');
  fs.mkdirSync(folder, { recursive: true });
  const wt = (settings, id) => {
    fs.writeFileSync(path.join(folder, 'settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings));
    return detect({ platform: 'win32', env: { WT_SESSION: 's', WT_PROFILE_ID: id || '{a}', LOCALAPPDATA: dir }, cacheDir: box(t), now: 1, run: () => null });
  };
  const list = (profile, more) => ({ profiles: { defaults: {}, list: [{ guid: '{a}', ...profile }, { guid: '{b}' }] }, ...(more || {}) });
  assert.equal(wt(list({})), 'dark');                                      // 初期の配色 (Campbell)
  assert.equal(wt(list({ colorScheme: 'One Half Light' })), 'light');
  assert.equal(wt(list({ colorScheme: 'One Half Light' }), '{b}'), 'dark');
  assert.equal(wt(list({ background: '#FFFFFF' })), 'light');
  assert.equal(wt(list({ colorScheme: 'Mine' }, { schemes: [{ name: 'Mine', background: '#FAFAFA' }] })), 'light');
  assert.equal(wt('{ // 注釈\n "profiles": { "defaults": { "colorScheme": "Solarized Light", }, "list": [] } }'), 'light');
  assert.equal(wt('{ broken'), null);
});

test('版数表示: Claude Code のテーマが暗いままでも、端末の背景が明るければ濃い色になる',
  { skip: process.platform !== 'darwin' && 'Mac だけ' }, (t) => {
    const root = box(t);
    const pkg = path.join(root, 'pkg');
    const fake = path.join(root, 'fake');
    fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
    fs.mkdirSync(fake);
    for (const f of ['statusline.cjs', 'term-theme.cjs']) fs.copyFileSync(path.join(SRC, 'bin', f), path.join(pkg, 'bin', f));
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'x', version: '9.9.9' }));
    fs.writeFileSync(path.join(root, '.claude.json'), JSON.stringify({ theme: 'dark' }));
    fs.writeFileSync(path.join(fake, 'ps'), '#!/bin/sh\necho "ttys004 1"\n', { mode: 0o755 });
    const show = (answer, session, more) => {
      fs.writeFileSync(path.join(fake, 'osascript'), `#!/bin/sh\necho "${answer}"\n`, { mode: 0o755 });
      const r = spawnSync(process.execPath, [path.join(pkg, 'bin', 'statusline.cjs')], {
        cwd: pkg, input: JSON.stringify({ cwd: pkg, model: { display_name: 'M' } }), encoding: 'utf8',
        env: { PATH: fake + path.delimiter + process.env.PATH, HOME: root, TMPDIR: root, RAA_STATUSLINE_SOLO: '1',
               TERM_PROGRAM: 'Apple_Terminal', TERM_SESSION_ID: session, ...(more || {}) },
      });
      assert.equal(r.status, 0, r.stderr);
      return /\x1b\[38;5;\d+m/.test(r.stdout) ? 'light' : 'dark';
    };
    assert.equal(show('65535,65535,65535|Basic|Light', 'one'), 'light');
    assert.equal(show('0,0,0|Pro|Light', 'two'), 'dark');
    assert.equal(show('65535,65535,65535|Basic|Light', 'three', { RAA_STATUSLINE_THEME: 'dark' }), 'dark');   // 手での指定が最優先
  });
