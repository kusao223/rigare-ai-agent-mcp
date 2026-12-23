'use strict';
// 子の作業場のフックの試験: 子の中からの破壊操作と、作業場の外への書き込みを止めること。
// 止める種類ごとに、止まる場合と通る場合を対で確かめる。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const TEL = require('../hooks/telemetry.cjs');
const HOOK = path.resolve(__dirname, '../hooks/child-guard.cjs');

function space(t) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'raa-cg-')));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const me = path.join(parent, '.raa-guard', 'parallel', 'r1', 'x'), other = path.join(parent, '.raa-guard', 'parallel', 'r1', 'y');
  fs.mkdirSync(me, { recursive: true }); fs.mkdirSync(other, { recursive: true });
  return { parent, me, other };
}
function call(dir, input, raw) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: dir };
  const p = spawnSync(process.execPath, [HOOK], { input: raw === undefined ? JSON.stringify({ cwd: dir, ...input }) : raw, encoding: 'utf8', env, cwd: dir });
  assert.equal(p.status, 0, p.stderr);
  const out = JSON.parse(p.stdout), h = out.hookSpecificOutput;
  return h ? { denied: h.permissionDecision === 'deny', reason: h.permissionDecisionReason, event: h.hookEventName } : { denied: false };
}
const bash = (dir, command) => call(dir, { tool_name: 'Bash', tool_input: { command } });
const records = (parent) => { try { return fs.readFileSync(TEL.file(parent), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
const last = (parent) => { const r = records(parent).at(-1); return `${r.hook}:${r.kind}/${r.code}`; };

test('git の破壊操作と、基点を動かす操作を止める', (t) => {
  const s = space(t);
  for (const c of ['git reset --hard HEAD~1', 'git clean -fd', 'git push origin main', 'git worktree remove x', 'git checkout main', 'git switch -c a',
    'git rebase main', 'git pull', 'git stash drop', 'git stash clear', 'git branch -D x', 'git branch -d x', 'git update-ref -d refs/heads/x', 'git gc',
    'npm test && git push']) {
    const r = bash(s.me, c);
    assert.equal(r.denied, true, c);
    assert.equal(last(s.parent), 'child-guard:block/destructive_git', c);
  }
  const one = bash(s.me, 'git push');
  assert.equal(one.event, 'PreToolUse');
  assert.match(one.reason, /[ぁ-ん]/);                       // 理由は日本語で返る
});

test('対: ふつうの作業は止めない', (t) => {
  const s = space(t);
  for (const c of ['git status', 'git add -A', 'git commit -m "x"', 'git diff', 'git stash', 'git log --oneline', 'git reset --soft HEAD', 'git branch new',
    'npm test', 'ls -la', 'rm -rf build', 'echo reset --hard', 'echo a..b', 'echo a~b', 'cat ./a.txt', `cat ${s.me}/a.txt`, `ls ${s.me}`]) {
    assert.equal(bash(s.me, c).denied, false, c);
    assert.equal(last(s.parent), 'child-guard:pass/ok', c);
  }
});

test('作業場の外へ出る操作と、管理者権限の操作を止める', (t) => {
  const s = space(t);
  for (const c of ['git -C /tmp status', 'git --git-dir=/x/.git status', 'git --work-tree=/x status', 'cat ../../secret.txt', 'rm -rf ..', 'rm -rf ~/x', 'ls ~',
    'ls $HOME', `rm -rf ${s.parent}/src`, `cat ${s.other}/a.txt`, `ls ${s.parent}`, `cat ${s.me}-evil/a.txt`]) {
    assert.equal(bash(s.me, c).denied, true, c);
    assert.equal(last(s.parent), 'child-guard:block/escape', c);
  }
  assert.equal(bash(s.me, 'sudo rm x').denied, true);
  assert.equal(last(s.parent), 'child-guard:block/privileged');
});

test('書き込みの道具: 自分の作業場の外への書き込みを止め、中への書き込みは通す', (t) => {
  const s = space(t);
  const write = (tool, key, p) => call(s.me, { tool_name: tool, tool_input: { [key]: p } });
  for (const [tool, key] of [['Edit', 'file_path'], ['Write', 'file_path'], ['MultiEdit', 'file_path'], ['NotebookEdit', 'notebook_path']]) {
    for (const p of [path.join(s.parent, 'a.txt'), path.join(s.other, 'a.txt'), '../y/a.txt', '/tmp/x.txt', s.me + '-evil/a.txt']) {
      assert.equal(write(tool, key, p).denied, true, `${tool} ${p}`);
      assert.equal(last(s.parent), 'child-guard:block/outside_write');
    }
    for (const p of [path.join(s.me, 'a.txt'), 'sub/a.txt', './a.txt']) assert.equal(write(tool, key, p).denied, false, `${tool} ${p}`);
  }
  assert.equal(call(s.me, { tool_name: 'Read', tool_input: { file_path: path.join(s.parent, 'a.txt') } }).denied, false);   // 読むだけの道具は止めない
});

test('入力を読めない時は止める', (t) => {
  const s = space(t);
  assert.equal(call(s.me, null, '{壊れている').denied, true);
  assert.equal(last(s.parent), 'child-guard:block/stdin');
});

test('子の作業場の外では、何も止めず、記録もしない', (t) => {
  const s = space(t);
  for (const c of ['git push', 'git reset --hard', 'sudo ls', 'rm -rf ~/x']) assert.equal(bash(s.parent, c).denied, false, c);
  assert.equal(call(s.parent, { tool_name: 'Write', tool_input: { file_path: '/tmp/x.txt' } }).denied, false);
  assert.equal(call(s.parent, null, '{壊れている').denied, false);
  assert.deepEqual(records(s.parent), []);
});
