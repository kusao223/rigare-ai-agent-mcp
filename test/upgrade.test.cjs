'use strict';
// raa-upgrade: 更新の後の `raa setup` を誰として実行するか。
// sudo で実行された時に root のまま動かすと、Python の環境が root の持ち物になり、
// ふだんの利用者からは読めなくなる (`raa mcp` が「Run raa setup first」になる)。
const test = require('node:test');
const assert = require('node:assert/strict');
const upgrade = require('../bin/upgrade.cjs');

test('sudo で実行された時は、元の利用者で raa setup を実行する (シェルを通さない)', () => {
  assert.deepEqual(upgrade.setupCommand({ SUDO_USER: 'apple' }, 0),
    { command: 'sudo', args: ['-u', 'apple', '-H', 'raa', 'setup'], shell: false });
  assert.deepEqual(upgrade.setupCommand({ SUDO_USER: 'user.name-1_x' }, 0).args,
    ['-u', 'user.name-1_x', '-H', 'raa', 'setup']);
});

test('sudo でない時は、今までどおり raa setup を実行する', () => {
  const plain = { command: 'raa setup', args: [], shell: true };
  assert.deepEqual(upgrade.setupCommand({}, 501), plain);
  assert.deepEqual(upgrade.setupCommand({ SUDO_USER: 'apple' }, 501), plain);   // root ではない
  assert.deepEqual(upgrade.setupCommand({}, 0), plain);                         // 本当の root
  assert.deepEqual(upgrade.setupCommand({ SUDO_USER: 'root' }, 0), plain);
  assert.deepEqual(upgrade.setupCommand({}, -1), plain);                        // Windows (uid なし)
});

test('利用者名に記号が入っている時は、その名前を使わない', () => {
  for (const name of ['a b', 'a;rm -rf /', '$(id)', '-u', '../x', 'a\nb', '']) {
    assert.equal(upgrade.setupCommand({ SUDO_USER: name }, 0).command, 'raa setup', JSON.stringify(name));
  }
});
