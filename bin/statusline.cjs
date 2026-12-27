#!/usr/bin/env node
'use strict';
/**
 * Rigare AI Agent statusLine — Windows / macOS / Linux 共通。
 *
 * Claude Code の statusLine から呼ばれ、標準入力でセッション情報の JSON を受け取る。
 *
 *  - CCAGI SDK が入っていれば、その出力の「MCP」行に Rigare AI Agent の版数を足す
 *  - 入っていなければ、Rigare AI Agent だけの statusLine を自前で描く
 *
 * ネットワークには一切出ない (ローカルのファイルを読むだけ)。
 * 何が失敗しても statusLine を壊さないよう、全て握りつぶして素の出力を返す。
 */
const { spawnSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const IS_WIN = process.platform === 'win32';
const C = { dim: '\x1b[2m', cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m',
            red: '\x1b[31m', magenta: '\x1b[35m', blue: '\x1b[34m', off: '\x1b[0m',
            // 明るい系。暗い灰色 (dim) は区切り記号だけに使い、読む情報には使わない。
            // white は端末の標準の文字色の太字。明るい白 (97m) は明るい背景の端末で読めなくなる。
            white: '\x1b[1m', bgreen: '\x1b[92m', bcyan: '\x1b[96m',
            byellow: '\x1b[93m', bblue: '\x1b[94m', bmagenta: '\x1b[95m' };

// ---- 明るい背景 / 暗い背景 ----
// 上の色は暗い背景向け。明るい背景では明るい系の色が薄くて読めないので、濃い色に差し替える。
// 判定の順: RAA_STATUSLINE_THEME (light|dark) > 端末の実際の背景色 (term-theme.cjs) > 端末が知らせる背景色 (COLORFGBG)
//           > Claude Code のテーマ設定 > 暗い背景。設定ファイルは読むだけ。
function lightTheme() {
  try {
    const forced = String(process.env.RAA_STATUSLINE_THEME || '').trim().toLowerCase();
    if (forced === 'light') return true;
    if (forced === 'dark') return false;
    let actual = null;
    try { actual = require('./term-theme.cjs').detect(); } catch { /* 部品が無くても続ける */ }
    if (actual) return actual === 'light';
    const m = /(?:^|;)(\d+)$/.exec(String(process.env.COLORFGBG || '').trim());
    if (m) return m[1] === '7' || m[1] === '15';
    const files = [process.env.RAA_CLAUDE_JSON || path.join(os.homedir(), '.claude.json'),
                   path.join(os.homedir(), '.claude', 'settings.json')];
    for (const file of files) {
      const j = readJson(file);
      const theme = j && typeof j.theme === 'string' ? j.theme.toLowerCase() : '';
      if (theme.includes('light')) return true;
      if (theme.includes('dark')) return false;
    }
  } catch { /* 判定できなければ暗い背景として扱う */ }
  return false;
}
if (lightTheme()) {
  const deep = (n) => `\x1b[38;5;${n}m`;
  Object.assign(C, {
    dim: deep(245),
    green: deep(28), bgreen: deep(28),
    cyan: deep(30), bcyan: deep(30),
    yellow: deep(130), byellow: deep(130),
    blue: deep(25), bblue: deep(25),
    magenta: deep(127), bmagenta: deep(127),
    red: deep(160),
  });
}

// ---- 小道具 ----
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function which(name) {
  const exts = IS_WIN ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* 次へ */ }
    }
  }
  return null;
}

// ---- このスクリプトが属するパッケージ ----
const PKG_ROOT = path.resolve(__dirname, '..');
const PKG = readJson(path.join(PKG_ROOT, 'package.json')) || {};
// ソースチェックアウトなら .git がある = 開発機。その親を「このプロジェクト」とみなす。
const IS_CHECKOUT = fs.existsSync(path.join(PKG_ROOT, '.git'));
const PROJECT_ROOT = IS_CHECKOUT ? path.dirname(PKG_ROOT) : null;

// ---- CCAGI SDK (あれば土台として使う) ----
// RAA_STATUSLINE_SOLO=1 で CCAGI SDK を土台にせず、Rigare AI Agent 単独で描く。
// (顧客端末と同じ表示を手元で確認したいとき / CCAGI の情報を出したくないとき)
function soloMode() {
  return /^(1|true|yes|on)$/i.test(String(process.env.RAA_STATUSLINE_SOLO || '').trim());
}
function ccagiBinary() {
  if (soloMode()) return null;          // 単独表示 → CCAGI を呼ばない
  const candidates = [
    process.env.CCAGI_SDK_BIN,
    path.join(os.homedir(), '.ccagi', 'bin', IS_WIN ? 'ccagi-sdk.exe' : 'ccagi-sdk'),
  ].filter(Boolean);
  for (const c of candidates) { try { if (fs.statSync(c).isFile()) return c; } catch { /* 次へ */ } }
  return which('ccagi-sdk');
}
function ccagiOutput(payload) {
  const bin = ccagiBinary();
  if (!bin) return '';
  try {
    const r = spawnSync(bin, ['statusline', ...process.argv.slice(2)],
      { input: payload, encoding: 'utf8', timeout: 10000 });
    return r.stdout || '';
  } catch { return ''; }
}

// ---- Rigare AI Agent の情報 ----
function tagPending() {
  if (!IS_CHECKOUT || !PKG.version) return false;
  try {
    const r = spawnSync('git', ['-C', PKG_ROOT, 'tag', '--list', 'v' + PKG.version],
      { encoding: 'utf8', timeout: 3000 });
    return r.status === 0 && !String(r.stdout).trim();
  } catch { return false; }
}
function projectLocalHome(dir) {
  let d = dir;
  for (let i = 0; i < 12 && d; i++) {
    const cand = path.join(d, '.raa-runtime', '.raa-client');
    try { if (fs.statSync(path.join(cand, 'config.json')).isFile()) return cand; } catch { /* 次 */ }
    const up = path.dirname(d); if (up === d) break; d = up;
  }
  return null;
}
// 端末情報の置き場所: 明示指定 > プロジェクトローカル > グローバル
function clientHome(dir) {
  const local = dir ? projectLocalHome(dir) : null;
  return process.env.RAA_CLIENT_HOME || local || path.join(os.homedir(), '.raa-client');
}
function device(dir) {
  const local = dir ? projectLocalHome(dir) : null;
  const base = clientHome(dir);
  const scope = !process.env.RAA_CLIENT_HOME && local ? 'local' : 'global';
  const cfg = readJson(path.join(base, 'config.json'));
  if (!cfg) return { ok: false, label: '未登録', scope };
  let host = '';
  try { host = new URL(cfg.server).host; } catch { /* 省略 */ }
  return { ok: true, label: host || '登録済', scope };
}
function segment(dir) {
  if (!PKG.version) return null;
  const star = tagPending() ? C.yellow + '*' + C.off : '';
  const d = device(dir);
  const scope = d.scope === 'local' ? `${C.bblue}(local)${C.off}` : '';
  const state = d.ok ? `${C.bgreen}●${C.off}${C.bgreen}${d.label}${C.off}${scope}`
                     : `${C.byellow}○${C.off}${C.byellow}${d.label}${C.off}`;
  return `${C.white}Rigare AI Agent${C.off} ${C.bcyan}v${PKG.version}${C.off}${star} ${state}`;
}

// ---- CCAGI の MCP 表示を実測で補正 ----
// CCAGI SDK は .mcp.json の "command" だけで pgrep する。venv の python は
// 実行時に実体パス (Framework Python) へ置き換わるため、動いていても未検出になる。
// さらにサーバー名を 4 文字 + "…" に切り詰める。両方ここで直す。
function mcpServersAt(start) {
  let d = start;
  for (let i = 0; i < 12 && d; i++) {
    const j = readJson(path.join(d, '.mcp.json'));
    if (j && j.mcpServers) {
      return Object.entries(j.mcpServers).map(([name, v]) => ({
        name, command: String((v || {}).command || ''),
        args: Array.isArray((v || {}).args) ? (v || {}).args.map(String) : [],
      }));
    }
    const up = path.dirname(d); if (up === d) break; d = up;
  }
  return [];
}
function mcpEntries(servers) {
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return [];
  return Object.entries(servers).map(([name, v]) => ({
    name, command: String((v || {}).command || ''),
    args: Array.isArray((v || {}).args) ? (v || {}).args.map(String) : [],
  }));
}
// `claude mcp add` で登録した MCP。Claude Code は ~/.claude.json に置く (読むだけ)。
//   利用者全体 (--scope user)      : mcpServers
//   このフォルダだけ (--scope local): projects[<フォルダ>].mcpServers
function mcpServersUser(dir) {
  const j = readJson(process.env.RAA_CLAUDE_JSON || path.join(os.homedir(), '.claude.json'));
  if (!j || typeof j !== 'object') return [];
  const out = [];
  const projects = j.projects && typeof j.projects === 'object' ? j.projects : {};
  const keys = new Set();
  for (const d of [process.cwd(), dir].filter(Boolean)) {
    keys.add(d); keys.add(path.resolve(d));
    try { keys.add(fs.realpathSync(d)); } catch { /* 無いフォルダ */ }
  }
  for (const key of keys) out.push(...mcpEntries((projects[key] || {}).mcpServers));
  out.push(...mcpEntries(j.mcpServers));
  return out;
}
// CCAGI SDK は実行時 cwd の .mcp.json を読む。payload の dir と食い違うことが
// あるので両方から集め、cwd 側を優先する (同名は cwd 側を採用)。
// その後ろに、claude mcp add で登録した分を足す (同名はプロジェクト側を採用)。
function mcpServers(dir) {
  const out = [];
  for (const start of [process.cwd(), dir].filter(Boolean)) {
    for (const s of mcpServersAt(start)) {
      if (!out.some(x => x.name === s.name)) out.push(s);
    }
  }
  for (const s of mcpServersUser(dir)) {
    if (!out.some(x => x.name === s.name)) out.push(s);
  }
  return out;
}
function mcpAlive(srv) {
  // args (スクリプトのフルパス等) は実行中のコマンドラインに必ず残る
  const probes = [...srv.args, srv.command].filter(a => a && a.length > 8);
  for (const probe of probes) {
    try {
      const r = spawnSync('pgrep', ['-f', probe], { encoding: 'utf8', timeout: 2000 });
      if (r.status === 0 && String(r.stdout).trim()) return true;
    } catch { /* 次の probe へ */ }
  }
  return false;
}
function fixMcpLine(line, dir) {
  const servers = mcpServers(dir);
  if (!servers.length) return line;
  // <色>●<reset><色><名前(切り詰め済みのことがある)><reset>
  const re = /\u001b\[[0-9;]*m([●○])\u001b\[0m\u001b\[[0-9;]*m([0-9A-Za-z_.-]+)(…?)\u001b\[0m/g;
  return line.replace(re, (m, mark, head, cut) => {
    const srv = servers.find(s => s.name === head)
             || (cut ? servers.find(s => s.name.startsWith(head)) : null);
    if (!srv) return m;
    const up = mcpAlive(srv);
    return (up ? C.green : C.yellow) + (up ? '●' : '○') + C.off
         + C.bgreen + srv.name + C.off;
  });
}

// ---- メトリクス (CCAGI SDK が無い端末でも同等の情報を出すため) ----
// 全て Node 標準 + OS 標準コマンドのみ。ネットワークには出ない。
function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
// 値が大きいほど危険な指標の色 (使用率など)
function heat(pct, warn = 60, bad = 85) {
  if (pct === null) return C.dim;
  return pct >= bad ? C.red : pct >= warn ? C.yellow : C.green;
}
function payloadMetrics(payload) {
  let d = {};
  try { d = JSON.parse(payload) || {}; } catch { return []; }
  const out = [];
  const ctx = (d.context_window || {});
  const used = num(ctx.used_percentage);
  if (used !== null) out.push(`${heat(used, 70, 90)}CTX:${used}%${C.off}`);
  const cost = num((d.cost || {}).total_cost_usd);
  if (cost !== null) out.push(`${C.bmagenta}\u0024${cost.toFixed(2)}${C.off}`);
  const rl = ((d.rate_limits || {}).five_hour || {});
  const rate = num(rl.used_percentage);
  if (rate !== null) out.push(`${heat(rate, 60, 85)}Rate:${rate}%${C.off}`);
  return out;
}
// 利用枠: 渡ってきた値をプロジェクトに控え (bin/quota.cjs)、状態を 1 語で返す。
// 渡ってこない時・quota.cjs が無い時は null (状態を出さない)。控えに失敗しても表示は続ける。
let Quota = null;
try { Quota = require('./quota.cjs'); } catch { /* 無ければ利用枠は扱わない */ }
function quotaLabel(payload) {
  if (!Quota) return null;
  try {
    const snap = Quota.extract(payload);
    if (!snap) return null;
    const dir = sessionDir(payload);
    if (dir) Quota.record(projectRoot(dir), snap);
    const a = Quota.assess({ version: 1, latest: snap, history: [] });
    if (a.state === 'unknown') return null;
    const col = a.state === 'stop' ? C.red : a.state === 'save' ? C.byellow : C.bgreen;
    return `${col}枠:${a.label}${C.off}`;
  } catch { return null; }
}
// CPU 使用率: os.cpus() の積算 times を前回値と差分する (10 秒ごとに呼ばれる前提)
function cpuPercent() {
  try {
    const cpus = os.cpus();
    let idle = 0, total = 0;
    for (const c of cpus) {
      for (const k of Object.keys(c.times)) total += c.times[k];
      idle += c.times.idle;
    }
    const file = path.join(os.tmpdir(), 'raa-statusline-cpu.json');
    const prev = readJson(file);
    let pct = null;
    if (prev && typeof prev.total === 'number' && total > prev.total) {
      const dt = total - prev.total, di = idle - prev.idle;
      pct = Math.max(0, Math.min(100, Math.round((1 - di / dt) * 100)));
    }
    try { fs.writeFileSync(file, JSON.stringify({ idle, total })); } catch { /* 省略 */ }
    return pct;
  } catch { return null; }
}
// 使用中メモリ: 「空き」の定義が OS ごとに違うので、取れる範囲で実際に近い値を出す
function memory() {
  const totalB = os.totalmem();
  const GiB = 1024 ** 3;
  let availB = os.freemem();
  try {
    if (process.platform === 'darwin') {
      const r = spawnSync('vm_stat', [], { encoding: 'utf8', timeout: 1500 });
      if (r.status === 0) {
        const page = Number((r.stdout.match(/page size of (\d+)/) || [])[1]) || 4096;
        const get = (label) => Number((r.stdout.match(new RegExp(label + ':\\s+(\\d+)')) || [])[1]) || 0;
        availB = (get('Pages free') + get('Pages inactive') + get('Pages speculative')
                  + get('Pages purgeable')) * page;
      }
    } else if (process.platform === 'linux') {
      const mi = fs.readFileSync('/proc/meminfo', 'utf8');
      const kb = Number((mi.match(/MemAvailable:\s+(\d+)/) || [])[1]);
      if (kb) availB = kb * 1024;
    }
  } catch { /* os.freemem() のまま */ }
  const usedB = Math.max(0, totalB - availB);
  return { used: usedB / GiB, total: totalB / GiB, pct: Math.round((usedB / totalB) * 100) };
}
function diskFreeGiB(dir) {
  try { const s = fs.statfsSync(dir || os.homedir()); return (s.bavail * s.bsize) / 1024 ** 3; }
  catch { return null; }
}
// macOS 用の温度ヘルパー。初回だけ裏でビルドし、以降はそのバイナリを使う。
// macOS には権限なしに CPU 温度を読む公開 API が無く、IOKit の非公開シンボルを
// 叩く小さな Swift を同梱している (client/system/raa_mac_temp.swift)。
// ビルド中は温度を出さない (CPU% と同じく 2 回目以降から出る)。
// swiftc が無い端末では何も起きず、温度は出ないままになる。
function macTempBinary(dir) {
  try {
    const bin = path.join(clientHome(dir), 'bin', 'raa-mac-temp');
    if (fs.existsSync(bin)) return bin;
    const src = path.join(PKG_ROOT, 'client', 'system', 'raa_mac_temp.swift');
    if (!fs.existsSync(src)) return null;
    const marker = bin + '.building';
    try {   // 直近 5 分以内に始めたビルドが居るなら重ねて起動しない
      if (Date.now() - fs.statSync(marker).mtimeMs < 5 * 60 * 1000) return null;
    } catch {}
    if (!which('swiftc')) return null;
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(marker, String(process.pid));
    const q = (v) => JSON.stringify(v);
    const child = spawn('/bin/sh',
      ['-c', `swiftc -O -o ${q(bin)} ${q(src)} >/dev/null 2>&1; rm -f ${q(marker)}`],
      { detached: true, stdio: 'ignore' });
    child.unref();
  } catch { /* ビルドできなくても statusline は動く */ }
  return null;
}

// CPU 温度: 権限なしで取れる環境だけ。取れなければ出さない。
function tempC(dir) {
  try {
    if (process.platform === 'linux') {
      for (const z of fs.readdirSync('/sys/class/thermal')) {
        if (!z.startsWith('thermal_zone')) continue;
        const v = Number(fs.readFileSync(`/sys/class/thermal/${z}/temp`, 'utf8').trim());
        if (v > 1000) return Math.round(v / 1000);
      }
    } else if (process.platform === 'darwin') {
      const bin = macTempBinary(dir) || which('osx-cpu-temp');
      if (!bin) return null;
      const r = spawnSync(bin, [], { encoding: 'utf8', timeout: 2000 });
      if (r.status === 0) { const v = parseFloat(r.stdout); if (isFinite(v) && v > 0) return Math.round(v); }
    }
  } catch { /* 取れない */ }
  return null;
}
function systemLine(dir) {
  const parts = [];
  const cpu = cpuPercent();
  if (cpu !== null) parts.push(`${heat(cpu, 60, 85)}CPU:${cpu}%${C.off}`);
  const m = memory();
  parts.push(`${heat(m.pct, 70, 90)}RAM:${m.used.toFixed(1)}/${Math.round(m.total)}G${C.off}`);
  const d = diskFreeGiB(dir);
  if (d !== null) parts.push(`${d < 10 ? C.red : C.bcyan}DISK:${Math.round(d)}G${C.off}`);
  const t = tempC(dir);
  if (t !== null) parts.push(`${heat(t, 75, 90)}${t}\u00b0C${C.off}`);
  return parts.length ? '\u{1f4bb} ' + parts.join(' ') : null;
}
// 稼働状態。MCP サーバーが動いていれば「稼働中」、登録済みで止まっていれば「待機」、
// 端末未登録なら「停止」。pgrep の実測なので、落ちていればそのまま出る。
function runState(dir) {
  const d = device(dir);
  // device() は未登録でも {ok:false} を返す。null 判定では停止を取りこぼす。
  if (!d || !d.ok) return { label: '停止', color: C.red, mark: '\u26aa' };
  const running = mcpServers(dir).some(mcpAlive);
  return running
    ? { label: '稼働中', color: C.green, mark: '\u25cf' }
    : { label: '待機',   color: C.yellow, mark: '\u26aa' };
}

// 表示名。git の設定 → OS のフルネーム → OS のユーザー名 の順に探す。
function userName() {
  try {
    const r = spawnSync('git', ['config', '--global', 'user.name'], { encoding: 'utf8', timeout: 1200 });
    const n = String(r.stdout || '').trim();
    if (n) return n;
  } catch {}
  try {
    const u = os.userInfo();
    const full = String(u.gecos || '').split(',')[0].trim();
    return full || u.username;
  } catch {}
  return null;
}

// 稼働記録 (client が MCP を使うたびに書く) と契約の控えから 4 行目を組む
function activity(dir) {
  return readJson(path.join(clientHome(dir), 'activity.json')) || {};
}
function ago(sec) {
  const d = Math.max(0, Math.floor(Date.now() / 1000) - sec);
  if (d < 60) return '今';
  if (d < 3600) return `${Math.floor(d / 60)}分前`;
  if (d < 86400) return `${Math.floor(d / 3600)}時間前`;
  return `${Math.floor(d / 86400)}日前`;
}
function raaMetrics(dir) {
  const out = [];
  const act = activity(dir);
  const last = num(act.last_tool_at);
  if (last !== null) {
    // 1 日以上使っていなければ黄、それより新しければ緑
    const stale = Date.now() / 1000 - last > 86400;
    out.push(`${C.white}RAAI${C.off} ${stale ? C.byellow : C.bgreen}\u25cf${ago(last)}${C.off}`);
  }
  const sub = readJson(path.join(clientHome(dir), 'subscription.json'));
  const exp = sub && num(sub.expires_at);
  if (exp !== null && exp !== undefined) {
    const days = Math.floor((exp - Date.now() / 1000) / 86400);
    const col = days <= 0 ? C.red : days <= 30 ? C.byellow : C.bgreen;
    out.push(`${col}${days > 0 ? `残${days}日` : '期限切れ'}${C.off}`);
  }
  const tools = num(act.tool_count);
  if (tools !== null) out.push(`${C.bcyan}TOOLS:${tools}${C.off}`);
  return out;
}

// 契約プラン: ネットワークに出ず、クライアントが残したローカルの控えだけを読む
function planLabel(dir) {
  const base = clientHome(dir);
  const cfg = readJson(path.join(base, 'config.json')) || {};
  const cache = readJson(path.join(base, 'subscription.json')) || {};
  const plan = cache.plan || cfg.plan;
  return typeof plan === 'string' && /^[A-Za-z0-9 _-]{1,20}$/.test(plan) ? plan : null;
}

// ---- 入力 ----
function sessionDir(payload) {
  try {
    const d = JSON.parse(payload);
    if (d && typeof d === 'object') return (d.workspace || {}).current_dir || d.cwd || null;
  } catch { /* 省略 */ }
  return null;
}
function sessionModel(payload) {
  try {
    const d = JSON.parse(payload);
    return ((d || {}).model || {}).display_name || null;
  } catch { return null; }
}
function sessionEffort(payload) {
  try { const d = JSON.parse(payload); return ((d || {}).effort || {}).level || null; } catch { return null; }
}
// CCAGI が無いときは MCP サーバー一覧を自前で描く (稼働=緑● / 停止=黄○)
function mcpSummary(dir) {
  const servers = mcpServers(dir);
  if (!servers.length) return `${C.byellow}MCP (なし)${C.off}`;
  return `${C.white}MCP${C.off} ` + servers.map(srv => {
    const up = mcpAlive(srv);
    return `${up ? C.bgreen : C.byellow}${up ? '\u25cf' : '\u25cb'}${C.off}${up ? C.bgreen : C.byellow}${srv.name}${C.off}`;
  }).join(' ');
}
// ---- プロジェクトの根を求める ----
// 子フォルダ (配布物のチェックアウト等) で起動していても、案件の根を表示する。
// 目印は「案件単位で置かれるもの」に限る。.git や package.json は
// 子のリポジトリにも在るため根の判定に使わない。
// HOME 直下 (~/.claude) を根と誤認しないよう、HOME に達したら打ち切る。
const ROOT_MARKS = ['.mcp.json', '.raa-runtime', 'CLAUDE.md', '.claude'];

function projectRoot(dir) {
  try {
    const home = os.homedir();
    let cur = path.resolve(dir || process.cwd());
    let found = null;
    for (let i = 0; i < 24; i++) {
      if (cur === home) break;                       // HOME 以上は案件ではない
      if (ROOT_MARKS.some(m => fs.existsSync(path.join(cur, m)))) found = cur;
      const up = path.dirname(cur);
      if (up === cur) break;
      cur = up;                                      // 外側ほど優先 (最も高い階層が根)
    }
    return found || path.resolve(dir || process.cwd());
  } catch { return dir; }
}

// 画面に出すフォルダ名。根の名前を出し、下位にいるときだけ相対位置を添える。
function placeLabel(dir) {
  if (!dir) return null;
  const root = projectRoot(dir);
  const name = path.basename(root);
  let rel = '';
  try {
    const r = path.relative(root, path.resolve(dir));
    if (r && !r.startsWith('..')) rel = `${C.dim}/${r}${C.off}`;
  } catch { /* 相対化できなければ根だけ出す */ }
  return `${C.bcyan}${name}${C.off}${rel}`;
}

function insideProject(dir) {
  if (!PROJECT_ROOT) return true;           // 配布版 (チェックアウトでない) は常に表示
  try {
    const here = fs.realpathSync(dir || process.cwd());
    const root = fs.realpathSync(PROJECT_ROOT);
    return here === root || here.startsWith(root + path.sep);
  } catch { return false; }
}

function main(payload) {
  const quota = quotaLabel(payload);          // 表示の有無にかかわらず、控えはここで更新する
  const base = ccagiOutput(payload);
  const seg = segment(sessionDir(payload));
  if (!seg) return base;                                    // 版数が読めない
  if (base && !insideProject(sessionDir(payload))) return base;  // 別プロジェクトでは足さない

  if (!base) {
    // CCAGI SDK が無い端末: Rigare AI Agent だけで同等の statusLine を描く
    const dir = sessionDir(payload);
    const sep = ` ${C.dim}│${C.off} `;
    const lines = [];

    // 1 行目: 思考設定 / 稼働状態 / 製品名と版数 / 利用者 / モデル
    const eff = sessionEffort(payload);
    const st = runState(dir);
    const who = userName();
    lines.push([
      eff ? `${C.bblue}[${eff}]${C.off}` : null,
      `${C.magenta}\u258a${C.off}`,
      `${st.color}${st.mark}${C.off} ${C.white}Rigare AI Agent${C.off} ${st.color}${st.label}${C.off}`,
      `${C.bcyan}v${PKG.version}${C.off}${tagPending() ? C.byellow + '*' + C.off : ''}`,
      who ? `${C.bgreen}\u25cf${C.off} ${C.bcyan}${who}${C.off}` : null,
      sessionModel(payload) ? `${C.dim}\u2502${C.off} ${C.bblue}${sessionModel(payload)}${C.off}` : null,
    ].filter(Boolean).join(' '));

    // 2 行目: 契約プラン / 作業フォルダ
    const plan = planLabel(dir);
    const second = [
      plan ? `${C.bgreen}\u25cf${C.off}${C.bgreen}${plan}${C.off}` : null,
      dir ? placeLabel(dir) : null,
    ].filter(Boolean);
    if (second.length) lines.push('  ' + second.join(sep));

    // 3 行目: MCP サーバー / 端末
    lines.push('\u{1f527} ' + mcpSummary(dir));   // 版数は 1 行目にあるので重ねない

    // 4 行目: RAA の稼働指標 + セッションの指標 (文脈残量 / 費用 / レート)
    const fourth = raaMetrics(dir).concat(payloadMetrics(payload), quota ? [quota] : []);
    if (fourth.length) lines.push('  ' + fourth.join(sep));

    // 5 行目: 計算機の状態
    const sys = systemLine(dir);
    if (sys) lines.push(sys);

    return lines.join('\n');
  }
  const lines = base.split('\n');
  const i = lines.findIndex(l => l.includes('MCP'));
  // 版数・接続先を MCP 行へ重ねて出さない (利用者指示 2026-12-14)。
  if (i >= 0) lines[i] = fixMcpLine(lines[i], sessionDir(payload)).replace(/\s+$/, '');
  // 利用枠の状態は、レート (Rate:) のある行の末尾に足す
  const j = quota ? lines.findIndex(l => l.includes('Rate:')) : -1;
  if (j >= 0) lines[j] = `${lines[j].replace(/\s+$/, '')} ${C.dim}│${C.off} ${quota}`;
  return lines.join('\n');
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => { try { process.stdout.write(main(input)); } catch { /* 無音 */ } });
process.stdin.on('error', () => { try { process.stdout.write(main('')); } catch { /* 無音 */ } });
