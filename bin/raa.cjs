#!/usr/bin/env node
'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const root = path.resolve(__dirname, '..');
const version = require('../package.json').version;
const NODE_MIN = 20;
const IS_WIN = process.platform === 'win32';

const home = path.join(os.homedir(), '.raa-npm', version);
const venv = path.join(home, 'venv');
// Windows の venv は Scripts\python.exe、それ以外は bin/python
const venvPython = path.join(venv, IS_WIN ? 'Scripts' : 'bin', IS_WIN ? 'python.exe' : 'python');
const args = process.argv.slice(2);

function run(command, argv) {
  const result = spawnSync(command, argv, { stdio: 'inherit', shell: false });
  if (result.error) { console.error('Rigare AI Agent: ' + result.error.message); process.exit(1); }
  if (result.status !== 0) process.exit(result.status === null ? 1 : result.status);
}
function ok(command, argv) {
  const r = spawnSync(command, argv, { stdio: 'ignore', shell: false });
  return !r.error && r.status === 0;
}

// ---- STEP 1: Node.js のバージョン確認 (必要なら更新) ----
function nodeMajor() { return parseInt(process.versions.node.split('.')[0], 10); }

function tryUpgradeNode() {
  // volta はユーザー単位で切り替えが永続するため自動実行してよい。
  // nvm はシェル関数、fnm は現在シェルのみ有効なので、子プロセスから変更しても持続しない。
  if (ok('volta', ['--version'])) {
    console.error('Rigare AI Agent: volta を検出しました。Node ' + NODE_MIN + ' を導入します。');
    run('volta', ['install', 'node@' + NODE_MIN]);
    console.error('Rigare AI Agent: 導入しました。同じコマンドをもう一度実行してください。');
    return true;
  }
  return false;
}

function requireNode() {
  if (nodeMajor() >= NODE_MIN) return;
  console.error('Rigare AI Agent: Node.js ' + NODE_MIN + ' 以上が必要です (現在 v' + process.versions.node + ')');
  if (tryUpgradeNode()) process.exit(0);
  console.error('Rigare AI Agent: 次のいずれかで更新してください。');
  if (IS_WIN) {
    console.error('  winget install OpenJS.NodeJS.LTS');
    console.error('  または https://nodejs.org/ja/download から LTS 版を導入');
  } else if (process.platform === 'darwin') {
    console.error('  brew install node');
    console.error('  または curl -fsSL https://fnm.vercel.app/install | bash && fnm install ' + NODE_MIN);
  } else {
    console.error('  curl -fsSL https://fnm.vercel.app/install | bash && fnm install ' + NODE_MIN);
  }
  console.error('  nvm 利用中の場合: nvm install ' + NODE_MIN + ' && nvm use ' + NODE_MIN);
  process.exit(1);
}

// ---- Python 実行体の解決 (OS 別) ----
function findPython() {
  const cands = IS_WIN
    ? [['py', ['-3']], ['python', []], ['python3', []]]
    : [['python3', []], ['python', []]];
  for (let i = 0; i < cands.length; i++) {
    if (ok(cands[i][0], cands[i][1].concat(['--version']))) return { cmd: cands[i][0], pre: cands[i][1] };
  }
  return null;
}

if (!args.length || args[0] === '--help') {
  console.log('Rigare AI Agent ' + version
    + '\n  raa setup   # Python 3.12 recommended; install dependencies in private venv'
    + '\n  raa activate --server https://YOUR-HOST --email YOU@example.com [--token PORTAL-KEY]'
    + '\n                [--key-type ed25519|secure-enclave(macOS)|windows-tpm(Windows)]'
    + '\n  raa deactivate  # release this device on the server and delete the local key'
    + '\n                  (activate installs the skill entry points into ~/.claude/skills;'
    + '\n                   pass --no-skills to skip)'
    + '\n  raa harden  # re-apply owner-only permissions on the local key folder'
    + '\n  raa init    # install the "Rigare AI Agent で作業を開始します。" declaration hooks into this project'
    + '\n  raa skills  # list the skills your plan includes (--write writes .claude/skills stubs)'
    + '\n  raa upgrade # update to the newest published version (same as raa-upgrade)'
    + '\n  raa status | tools | mcp | verify | compare | subscription'
    + '\n  Supported: Windows / macOS / Linux, Node >= ' + NODE_MIN);
} else if (args[0] === '--version') {
  console.log(version);
} else if (args[0] === 'upgrade') {
  require('./upgrade.cjs')(args.slice(1)).then(code => process.exit(code));
} else if (args[0] === 'setup') {
  requireNode();
  if (args.filter(a => a !== '--no-statusline').length !== 1) { console.error('Usage: raa setup [--no-statusline]'); process.exit(2); }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  // Windows の NTFS では POSIX モードが無効。失敗しても処理を止めない。
  try { fs.chmodSync(home, 0o700); } catch (e) { /* Windows: 権限は ACL 管理 */ }
  if (!fs.existsSync(venvPython)) {
    const py = findPython();
    if (!py) {
      console.error('Rigare AI Agent: Python 3 が見つかりません。');
      if (IS_WIN) console.error('  https://www.python.org/downloads/ から導入し、インストーラの "Add python.exe to PATH" を有効にしてください。');
      process.exit(1);
    }
    run(py.cmd, py.pre.concat(['-m', 'venv', venv]));
  }
  run(venvPython, ['-m', 'pip', 'install', '-r', path.join(root, 'client', 'requirements.txt')]);
  require('./statusline-setup.cjs').run(args);   // 版数表示を自動で入れる (--no-statusline で省ける)
  console.log('Rigare AI Agent dependencies ready. Next: raa activate');
} else if (args[0] === 'init') {
  // プロジェクトにフックを導入する: 作業開始の宣言、「究極並列実行」の入口、「テスト駆動開発」の入口と門。
  // あわせて /raa-upgrade のコマンドファイルを置く。
  const target = path.resolve(args.slice(1).filter(a => a !== '--no-statusline')[0] || process.cwd());
  const dir = path.join(target, '.claude');
  const file = path.join(dir, 'settings.json');
  const hooksDir = path.join(root, 'hooks');
  const hookCommand = (name) => 'node ' + JSON.stringify(path.join(hooksDir, name).split(path.sep).join('/'));
  const inject = hookCommand('declare-inject.cjs');
  const gate = hookCommand('declare-gate.cjs');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (!cfg.hooks || typeof cfg.hooks !== 'object') cfg.hooks = {};
  const add = (event, command, matcher) => {
    const list = Array.isArray(cfg.hooks[event]) ? cfg.hooks[event] : (cfg.hooks[event] = []);
    const has = list.some(g => Array.isArray(g.hooks) && g.hooks.some(h => h && h.command === command));
    if (!has) list.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command }] });
    return !has;
  };
  const added = [
    add('UserPromptSubmit', inject),
    add('UserPromptSubmit', hookCommand('parallel-hook.cjs')),   // 「究極並列実行」の入口
    add('UserPromptSubmit', hookCommand('tdd-hook.cjs')),        // 「テスト駆動開発」の入口
    add('Stop', gate),
    add('Stop', hookCommand('tdd-gate.cjs')),                    // 「テスト駆動開発」の終了時の門
    // 利用枠: 残りが少ない時に伝える (発言時・道具の後) / 止める (子の起動前・終了時)
    add('UserPromptSubmit', hookCommand('quota-hook.cjs')),
    add('PostToolUse', hookCommand('quota-hook.cjs')),
    add('PreToolUse', hookCommand('quota-gate.cjs'), 'Agent|Task'),
    add('Stop', hookCommand('quota-gate.cjs')),
  ].some(Boolean);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
  // /raa-upgrade: Claude Code の中から更新できるようにする。既にあるファイルは上書きしない。
  const upgradeFile = path.join(dir, 'commands', 'raa-upgrade.md');
  let wroteUpgrade = false;
  if (!fs.existsSync(upgradeFile)) {
    fs.mkdirSync(path.dirname(upgradeFile), { recursive: true });
    fs.writeFileSync(upgradeFile, [
      '---',
      'description: Rigare AI Agent を最新版に更新する',
      'allowed-tools: Bash(raa-upgrade:*)',
      '---',
      'Rigare AI Agent を最新版に更新します。次のコマンドをそのまま 1 回だけ実行してください。',
      '',
      '    raa-upgrade',
      '',
      '出力をもとに、結果を日本語で短く伝えてください: 更新した版数、既に最新であること、または失敗した理由。',
      '更新された場合は「Claude Code を開き直すと新しい版が有効になります」と伝えてください。',
      '',
    ].join('\n'));
    wroteUpgrade = true;
  }
  console.log('Rigare AI Agent: ' + (added ? 'installed' : 'already present') + ' the hooks (declaration / 究極並列実行 / テスト駆動開発)');
  console.log('  settings: ' + file);
  console.log('  /raa-upgrade: ' + upgradeFile + (wroteUpgrade ? '' : ' (already present)'));
  require('./statusline-setup.cjs').run(args);   // 版数表示を自動で入れる (--no-statusline で省ける)
  console.log('  次に Claude Code をこのフォルダで開き直すと有効になります。');
} else if (args[0] === 'activate') {
  // 端末登録。run() は失敗時に exit するので、次の行に来た = 登録が通った。
  requireNode();
  if (!fs.existsSync(venvPython)) { console.error('Run raa setup first.'); process.exit(1); }
  run(venvPython, [path.join(root, 'client', 'raa_client.py')].concat(args.filter(a => a !== '--no-skills' && a !== '--no-statusline')));
  require('./statusline-setup.cjs').run(args);   // 版数表示を自動で入れる (--no-statusline で省ける)
  // 正式に導入されたので、スキルの呼び出し口を利用者全体 (~/.claude/skills) に置く。
  // 置かれるのは名前・説明・呼び出し方だけ。手順の本文と合否の基準はサーバーに残る。
  if (!args.includes('--no-skills')) {
    try {
      require('./skills-sync.cjs')(['--write', '--global'], venvPython);
      console.log('Claude Code を開き直すと /スキル名 で呼べます。');
    } catch (e) {
      console.error('note: スキルの呼び出し口を置けませんでした (' + e.message + ')');
      console.error('      後で次を実行してください: raa skills --write --global');
    }
  }
} else if (args[0] === 'skills') {
  // 索引はサーバーから取る。手順の本文と合否の基準は返らない (サーバー側に保持)。
  requireNode();
  if (!fs.existsSync(venvPython)) { console.error('Run raa setup first.'); process.exit(1); }
  require('./skills-sync.cjs')(args.slice(1), venvPython);
} else {
  requireNode();
  if (!fs.existsSync(venvPython)) { console.error('Run raa setup first.'); process.exit(1); }
  run(venvPython, [path.join(root, 'client', 'raa_client.py')].concat(args));
}
