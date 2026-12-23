#!/usr/bin/env node
'use strict';
/*
  試験を実行し、「実際に何件が実行されて、何件が通ったか」を読んで確かめる。
    node check-tests.cjs <試験のファイル…>
  通る時だけ終了コード 0。次の時は 1:
    - 落ちた試験がある (failed)
    - 1 件も実行されなかった (no_tests)。検証が 0 件のものは、通ったことにしない
    - ファイルが無い (missing_file)・ファイルの指定が無い (no_files)
*/
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function run(files) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return { ok: false, error: 'no_files' };
  for (const f of list) if (!fs.existsSync(f)) return { ok: false, error: 'missing_file', file: f };
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;                    // 試験の中から呼ばれた時も、ふつうの出力の形で受け取る
  const p = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...list], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
  const out = p.stdout || '';
  const num = (name) => { const m = new RegExp(`^ℹ ${name} (\\d+)\\s*$`, 'm').exec(out); return m ? Number(m[1]) : 0; };   // 読めない件数は 0 件として扱う
  // 試験が 1 件も無いファイルを、Node は「ファイルそのものが 1 件通った」と数える。その行は試験ではないので件数から除く。
  const wanted = new Set(list.map(f => path.resolve(f)));
  const hollow = out.split('\n').filter(l => { const m = /^✔ (.+) \(\d+(?:\.\d+)?ms\)\s*$/.exec(l); return m && wanted.has(path.resolve(m[1])); }).length;
  const counts = { tests: num('tests') - hollow, pass: num('pass') - hollow, fail: num('fail'), skipped: num('skipped') };
  if (counts.fail > 0 || (p.status !== 0 && counts.tests > 0)) return { ok: false, error: 'failed', ...counts };
  if (counts.tests === 0 || counts.pass === 0) return { ok: false, error: 'no_tests', ...counts };
  return { ok: true, ...counts };
}

module.exports = { run };
if (require.main === module) {
  const r = run(process.argv.slice(2));
  process.stdout.write(JSON.stringify(r) + '\n');
  process.exit(r.ok ? 0 : 1);
}
