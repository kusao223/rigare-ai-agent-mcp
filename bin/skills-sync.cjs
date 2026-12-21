#!/usr/bin/env node
'use strict';
/**
 * raa skills — サーバーが持つスキルの索引を取り寄せ、
 * 端末には「名前・説明・呼び出し方」だけのスタブを置く。
 *
 * 手順の本文と合否の判定条件はサーバーから出てこない。
 * 実行のたびに、その段の作業指示だけが返る。
 * (権限分離 追加改造指示書 §03「中核コードは顧客に配布しない」)
 *
 *   raa skills            索引を表示する
 *   raa skills --write    .claude/skills/ にスタブを書き出す
 *   raa skills --write --global   ~/.claude/skills へ書き出す (全フォルダで使える)
 *   raa skills --dir X    書き出し先を変える
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// 既にある SKILL.md が「RAA が書いたスタブ」かを見分ける目印。
// 他製品 (CCAGI 等) の同名スキルを黙って潰さないために使う。
const STUB_MARK = 'Rigare AI Agent の MCP サーバーを通じて実行されます';

const SERVER_NOTE = [
  'このスキルは Rigare AI Agent の MCP サーバーを通じて実行されます。',
  '',
  '**実行方法**: MCP ツール `raa_skill_execute` を使用',
  '',
  '```',
  'raa_skill_execute(name: "__NAME__")',
  '```',
  '',
  '返ってくるのは `run_id` と **最初の段の作業指示だけ** です。',
  'その段を実測したら `raa_skill_report(run_id, result)` に結果を提出してください。',
  'サーバーが合否を判定し、通れば次の段を返します。',
  '',
  '**重要**: このスキルを独自に代替実装してはいけません。必ず上記 MCP ツールを呼び出してください。',
  '手順の全文と合否の基準はサーバー側にあり、端末には配布されません。',
].join('\n');

function stub(skill) {
  const fm = [
    '---',
    `name: ${skill.name}`,
    `description: ${String(skill.description || '').replace(/\n/g, ' ')}`,
    'user-invocable: true',
    '---',
  ].join('\n');
  return fm + '\n' + SERVER_NOTE.replace('__NAME__', skill.name) + '\n';
}

// --write / --global / --dir X は書き出し先を決める Node 側の指定であり、
// サーバーの skills コマンドは知らない。渡すと引数エラーになるので取り除く。
function cliOnly(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--write' || a === '--global') continue;
    if (a === '--dir') { i++; continue; }
    out.push(a);
  }
  return out;
}

function viaPython(args, python) {
  const { spawnSync } = require('node:child_process');
  const here = path.join(__dirname, '..', 'client', 'raa_client.py');
  const py = python || process.env.RAA_PYTHON || 'python3';
  const r = spawnSync(py, [here, 'skills', ...args], { encoding: 'utf8' });
  if (r.status !== 0) {
    process.stderr.write(r.stderr || 'raa skills failed\n');
    process.exit(r.status || 1);
  }
  return r.stdout;
}

function main(argv, python) {
  argv = argv || process.argv.slice(2);
  const out = viaPython(cliOnly(argv), python);
  let data;
  try { data = JSON.parse(out); } catch { process.stdout.write(out); return; }
  // サーバーは MCP の形で返す: {content:[{type:'text',text:'<JSON 文字列>'}]}
  // 索引そのものはその text の中にある。包みを剥がしてから読む。
  if (data && Array.isArray(data.content)) {
    const t = data.content.find(c => c && c.type === 'text' && typeof c.text === 'string');
    if (t) { try { data = JSON.parse(t.text); } catch { process.stdout.write(t.text); return; } }
  }

  const skills = data.skills || [];
  if (!argv.includes('--write')) {
    const plan = data.plan ? `契約プラン: ${data.plan}` : '契約プラン: 未確認';
    process.stdout.write(`${plan}  /  スキル ${skills.length} 件\n\n`);
    for (const s of skills) {
      const mark = s.available ? '●' : '○';
      process.stdout.write(`  ${mark} ${s.name.padEnd(28)} ${s.steps} 段  ${s.description}\n`);
    }
    process.stdout.write('\n  ● 利用可能 / ○ 上位プランが必要\n');
    return;
  }

  // 書き出し先の決め方:
  //   --dir X   そこへ書く
  //   --global  利用者全体 (~/.claude/skills) — どのフォルダでも /スキル名 で呼べる
  //   既定      いま居るプロジェクトの .claude/skills
  const i = argv.indexOf('--dir');
  const base = i >= 0 && argv[i + 1] ? argv[i + 1]
    : argv.includes('--global') ? path.join(os.homedir(), '.claude', 'skills')
    : path.join(process.cwd(), '.claude', 'skills');
  let wrote = 0;
  const kept = [];
  for (const s of skills) {
    const dir = path.join(base, s.name);
    const file = path.join(dir, 'SKILL.md');
    // 既にある SKILL.md が RAA のスタブでなければ触らない。
    // 同名のスキルを別の製品が持っていることがあり (CCAGI SDK 等)、
    // それを黙って上書きすると利用者の既存環境が壊れる。
    if (fs.existsSync(file)) {
      let cur = '';
      try { cur = fs.readFileSync(file, 'utf8'); } catch {}
      if (!cur.includes(STUB_MARK)) { kept.push(s.name); continue; }
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, stub(s), 'utf8');
    wrote++;
  }
  process.stdout.write(`${wrote} 件のスタブを書き出しました: ${base}\n`);
  process.stdout.write('手順の本文と判定条件は含まれていません (サーバー側に保持)。\n');
  if (kept.length) {
    process.stdout.write(`\n同名の既存スキルがあるため ${kept.length} 件は書き換えていません:\n`);
    process.stdout.write('  ' + kept.join(', ') + '\n');
    process.stdout.write('置き換える場合は、その SKILL.md を先に退避してから再実行してください。\n');
  }
}

if (require.main === module) main();
module.exports = main;
module.exports.stub = stub;
