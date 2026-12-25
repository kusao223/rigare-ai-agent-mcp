'use strict';
// 版数表示 (Claude Code の statusLine) の設定を、利用者全体の設定へ自動で入れる。
// raa setup・raa activate・raa init から呼ぶ。
//   - statusLine が無ければ入れる。
//   - 別の statusLine があれば、元の設定ファイルを控えに残してから置き換える。
//   - すでに Rigare AI Agent の表示なら何もしない。
//   - 読めない設定ファイルには触らない。失敗しても導入は止めない。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const COMMAND = 'raa-statusline';

function claudeDir(env) {
  const e = env || process.env;
  return e.RAA_CLAUDE_DIR ? path.resolve(e.RAA_CLAUDE_DIR) : path.join(os.homedir(), '.claude');
}

// Rigare AI Agent の版数表示か (配布版の raa-statusline、または開発機の bin/statusline.cjs)
function isOurs(statusLine) {
  const command = statusLine && typeof statusLine.command === 'string' ? statusLine.command : '';
  return command.includes(COMMAND) || /[\\/]bin[\\/]statusline\.cjs/.test(command);
}

function backupPath(file) {
  const base = file + '.before-raa-statusline';
  if (!fs.existsSync(base)) return base;
  for (let i = 2; i < 1000; i++) if (!fs.existsSync(base + '.' + i)) return base + '.' + i;
  return base + '.' + Date.now();
}

function ensure(options) {
  const dir = (options && options.dir) || claudeDir();
  const file = path.join(dir, 'settings.json');
  let raw = null;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') return { status: 'skipped', file, reason: e.code || e.message }; }
  let cfg = {};
  if (raw !== null && raw.trim() !== '') {
    try { cfg = JSON.parse(raw); } catch { return { status: 'skipped', file, reason: 'unreadable settings.json' }; }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { status: 'skipped', file, reason: 'unexpected settings.json' };
  }
  if (isOurs(cfg.statusLine)) return { status: 'present', file };
  const had = cfg.statusLine !== undefined && cfg.statusLine !== null;
  let backup = null;
  fs.mkdirSync(dir, { recursive: true });
  if (had) { backup = backupPath(file); fs.writeFileSync(backup, raw); }
  cfg.statusLine = { type: 'command', command: COMMAND };
  const tmp = file + '.raa-tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n');
  fs.renameSync(tmp, file);
  return { status: had ? 'replaced' : 'installed', file, backup };
}

// 導入コマンドから呼ぶ入口。何が起きても例外を外へ出さない。
function run(args, env, log) {
  const say = log || ((line) => console.log(line));
  if ((args || []).includes('--no-statusline')) return { status: 'skipped', reason: '--no-statusline' };
  let result;
  try { result = ensure({ dir: claudeDir(env) }); } catch (e) { result = { status: 'skipped', reason: e.code || e.message }; }
  if (result.status === 'installed') say('Rigare AI Agent: 版数表示 (statusLine) を設定しました: ' + result.file);
  else if (result.status === 'replaced') say('Rigare AI Agent: 版数表示 (statusLine) を置き換えました。元の設定の控え: ' + result.backup);
  else if (result.status === 'skipped' && result.reason !== '--no-statusline') {
    say('note: 版数表示 (statusLine) を設定できませんでした (' + result.reason + ')。'
      + '~/.claude/settings.json に "statusLine": {"type":"command","command":"' + COMMAND + '"} を足してください。');
  }
  return result;
}

module.exports = { ensure, run, claudeDir, isOurs, COMMAND };
