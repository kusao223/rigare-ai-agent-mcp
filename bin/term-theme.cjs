'use strict';
// 端末の実際の背景色から、明るい背景 ('light') か暗い背景 ('dark') かを判定する。
//   - Mac のターミナル: 開いているタブの背景色を osascript で読む
//   - Windows のコマンドプロンプト: 画面色の設定 (レジストリ) を読む
//   - Windows Terminal: settings.json の配色を読む
// 読むだけで、何も書き換えない。分からない時は null を返し、呼び出し側のほかの手がかりに任せる。
// 版数表示は約 10 秒ごとに描き直されるので、結果を一時フォルダに控える (分かった時 60 秒・分からない時 10 分)。
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const KEEP_MS = 60 * 1000;
const KEEP_UNKNOWN_MS = 10 * 60 * 1000;

function runCommand(command, args) {
  const r = spawnSync(command, args, { encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 ? r.stdout : null;
}

// r・g・b は 0〜1
const byColor = (r, g, b) => (0.2126 * r + 0.7152 * g + 0.0722 * b > 0.5 ? 'light' : 'dark');

// ---- Mac のターミナル ----
// 版数表示は端末につながっていないことがあるので、親をたどって端末の名前を探す
function findTty(run) {
  let pid = process.ppid;
  for (let i = 0; i < 8 && pid > 1; i++) {
    const m = /^\s*(\S+)\s+(\d+)/.exec(run('ps', ['-o', 'tty=,ppid=', '-p', String(pid)]) || '');
    if (!m) return null;
    if (/^ttys\d+$/.test(m[1])) return '/dev/' + m[1];
    pid = Number(m[2]);
  }
  return null;
}

const TERMINAL_SCRIPT = [
  'use framework "Foundation"',
  'use scripting additions',
  'on run argv',
  'set look to (current application\'s NSUserDefaults\'s standardUserDefaults()\'s stringForKey:"AppleInterfaceStyle")',
  'if look is missing value then',
  'set look to "Light"',
  'else',
  'set look to look as text',
  'end if',
  'set AppleScript\'s text item delimiters to ","',
  'tell application "Terminal"',
  'repeat with w in windows',
  'try',
  'repeat with t in tabs of w',
  'if tty of t is (item 1 of argv) then return ((background color of t) as text) & "|" & (name of current settings of t) & "|" & look',
  'end repeat',
  'end try',
  'end repeat',
  'end tell',
  'return "none"',
  'end run',
];

function macTerminal(run) {
  const tty = findTty(run);
  if (!tty) return null;
  const args = [];
  for (const line of TERMINAL_SCRIPT) args.push('-e', line);
  const m = /^(\d+),(\d+),(\d+)\|(.*)\|(\w+)\s*$/.exec(run('osascript', [...args, tty]) || '');
  if (!m) return null;
  const theme = byColor(m[1] / 65535, m[2] / 65535, m[3] / 65535);
  // プロファイル「Basic」はシステムの外観に合わせて暗くなるが、設定の色は白のまま返ることがある
  if (theme === 'light' && m[4] === 'Basic' && m[5] === 'Dark') return 'dark';
  return theme;
}

// ---- Windows のコマンドプロンプト ----
function windowsConsole(run) {
  const main = run('reg', ['query', 'HKCU\\Console']) || '';
  const own = run('reg', ['query', 'HKCU\\Console\\%SystemRoot%_system32_cmd.exe']) || '';
  const read = (name) => {
    for (const text of [own, main]) {
      const m = new RegExp('^\\s*' + name + '\\s+REG_DWORD\\s+0x([0-9a-f]+)', 'im').exec(text);
      if (m) return parseInt(m[1], 16);
    }
    return null;
  };
  const colors = read('ScreenColors');
  if (colors === null) return null;
  const index = (colors >> 4) & 15;
  // 背景 0 は初期値のまま。Windows Terminal の中で動いていることもあるので、手がかりにしない
  if (index === 0) return null;
  const custom = read('ColorTable' + String(index).padStart(2, '0'));   // 0x00BBGGRR
  if (custom !== null) return byColor((custom & 255) / 255, ((custom >> 8) & 255) / 255, ((custom >> 16) & 255) / 255);
  return [7, 10, 11, 14, 15].includes(index) ? 'light' : 'dark';
}

// ---- Windows Terminal ----
function parseLoose(text) {   // 注釈と末尾のカンマを許す JSON
  const plain = text.replace(/^\uFEFF/, '')
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, s) => s || '')
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, s) => s || '');
  return JSON.parse(plain);
}

function byHex(value) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(value || ''));
  if (!m) return null;
  const hex = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1];
  return byColor(...[0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255));
}

function windowsTerminal(env) {
  const local = env.LOCALAPPDATA;
  if (!local) return null;
  const files = ['Microsoft.WindowsTerminal_8wekyb3d8bbwe', 'Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe']
    .map((name) => path.join(local, 'Packages', name, 'LocalState', 'settings.json'));
  files.push(path.join(local, 'Microsoft', 'Windows Terminal', 'settings.json'));
  const file = files.find((f) => fs.existsSync(f));
  if (!file) return null;
  const cfg = parseLoose(fs.readFileSync(file, 'utf8'));
  const profiles = cfg.profiles || {};
  const list = Array.isArray(profiles) ? profiles : profiles.list || [];
  const id = String(env.WT_PROFILE_ID || cfg.defaultProfile || '').toLowerCase();
  const profile = { ...(profiles.defaults || {}), ...(list.find((p) => p && String(p.guid).toLowerCase() === id) || {}) };
  const direct = byHex(profile.background);
  if (direct) return direct;
  const scheme = (name) => {
    const own = (cfg.schemes || []).find((s) => s && s.name === name);
    return (own && byHex(own.background)) || (/light/i.test(name) ? 'light' : 'dark');
  };
  const chosen = profile.colorScheme;
  if (chosen && typeof chosen === 'object') {   // 明るい時と暗い時で配色を分けている
    const light = scheme(String(chosen.light || ''));
    return light === scheme(String(chosen.dark || '')) ? light : null;
  }
  return scheme(String(chosen || 'Campbell'));
}

// options は試験で差し替えるためのもの。版数表示からは引数なしで呼ぶ
function detect(options) {
  const o = options || {};
  const env = o.env || process.env;
  const platform = o.platform || process.platform;
  const run = o.run || runCommand;
  const now = o.now || Date.now();
  let look;
  if (platform === 'darwin' && env.TERM_PROGRAM === 'Apple_Terminal') look = () => macTerminal(run);
  else if (platform === 'win32') look = () => (env.WT_SESSION ? windowsTerminal(env) : windowsConsole(run));
  else return null;

  const key = [platform, env.TERM_SESSION_ID, env.WT_SESSION, env.WT_PROFILE_ID].join('|');
  const file = path.join(o.cacheDir || os.tmpdir(), 'raa-term-theme-' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 16) + '.json');
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const age = now - saved.at;
    if (age >= 0 && age < (saved.theme ? KEEP_MS : KEEP_UNKNOWN_MS)) return saved.theme;
  } catch { /* 控えが無い */ }
  let theme = null;
  try { theme = look(); } catch { /* 分からない */ }
  try { fs.writeFileSync(file, JSON.stringify({ at: now, theme }), { mode: 0o600 }); } catch { /* 控えられなくても続ける */ }
  return theme;
}

module.exports = { detect };
