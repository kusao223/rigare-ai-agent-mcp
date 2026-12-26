'use strict';
// Rigare AI Agent self-upgrade. Resolves the newest published tag and reinstalls globally.
const { spawnSync } = require('node:child_process');

const REPO = 'kusao223/rigare-ai-agent-mcp';
const TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

function parse(tag) {
  const m = TAG.exec(tag);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

async function latestTag() {
  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${REPO}/tags?per_page=100`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'RAA-upgrade' },
    });
  } catch (e) {
    throw new Error('cannot reach GitHub: ' + e.message);
  }
  if (!res.ok) throw new Error('GitHub returned HTTP ' + res.status + ' while listing tags');
  const tags = await res.json();
  if (!Array.isArray(tags)) throw new Error('unexpected tag listing');
  const versions = tags.map(t => t && t.name).filter(n => typeof n === 'string' && TAG.test(n));
  if (!versions.length) throw new Error('no published version tags found');
  versions.sort((a, b) => compare(parse(b), parse(a)));
  return versions[0];
}

// 更新の後の `raa setup` を、誰として実行するか。
// sudo で実行された時に root のまま動かすと、Python の環境 (~/.raa-npm) が root の持ち物になり、
// ふだんの利用者からは読めなくなる。元の利用者に戻して実行する。
function setupCommand(env, uid) {
  const user = String((env || {}).SUDO_USER || '');
  if (uid === 0 && user !== 'root' && /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(user)) {
    return { command: 'sudo', args: ['-u', user, '-H', 'raa', 'setup'], shell: false };
  }
  return { command: 'raa setup', args: [], shell: true };
}

module.exports = async function upgrade(argv) {
  const checkOnly = argv.includes('--check');
  const current = 'v' + require('../package.json').version;
  console.log('Rigare AI Agent: installed  ' + current);
  let latest;
  try {
    latest = await latestTag();
  } catch (e) {
    console.error('Rigare AI Agent: ' + e.message);
    return 1;
  }
  console.log('Rigare AI Agent: available  ' + latest);
  if (compare(parse(latest), parse(current)) <= 0) {
    console.log('Rigare AI Agent: already up to date.');
    return 0;
  }
  if (checkOnly) {
    console.log('Rigare AI Agent: an update is available. Run: raa-upgrade');
    return 0;
  }
  // latest is validated against TAG above, so it is safe inside the shell command.
  const install = `npm install -g "github:${REPO}#${latest}"`;
  console.log('Rigare AI Agent: ' + install);
  if (spawnSync(install, { stdio: 'inherit', shell: true }).status !== 0) {
    console.error('Rigare AI Agent: npm install failed. Run the command above manually.');
    return 1;
  }
  console.log('Rigare AI Agent: preparing dependencies (raa setup)');
  const setup = setupCommand(process.env, typeof process.getuid === 'function' ? process.getuid() : -1);
  if (spawnSync(setup.command, setup.args, { stdio: 'inherit', shell: setup.shell }).status !== 0) {
    console.error('Rigare AI Agent: could not run "raa setup" automatically. Run it yourself (without sudo).');
    return 1;
  }
  console.log('Rigare AI Agent: upgraded to ' + latest + '. The device registration is kept.');
  return 0;
};
module.exports.setupCommand = setupCommand;
