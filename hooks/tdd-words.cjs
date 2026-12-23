'use strict';
/*
  テスト駆動の強制で使う語の一覧と判定。入口のフックと終了時の門は、どちらもここから読む (別々に持たない)。
    intent(発言)  → 'arm' (起動) / 'release' (解除) / 'none'
    claims(応答)  → 肯定の宣言として拾った語の一覧 (否定形・引用・コードの中は拾わない)
  見ているのは語そのものではなく主張: 「完璧には達していません」は未達の正しい報告なので拾わない。
*/

// 起動の語。「テスト駆動開発」「完璧AIテスト駆動開発」は同じ仕組みを起動する。前に付く強調 (くり返し・語尾の違い) も 1 つの語として読む。
const TRIGGER = /(?:(?:完璧|究極|最強|徹底|完全)(?:的)?(?:な|の)?)*(?:AI)?テスト駆動開発/g;
// 説明・質問・否定・条件の中で触れただけの文
const NOT = /とは|って何|と言|という|しない|せず|禁止|不要|使わない|場合|したら|教えて|説明|ですか/;
const RELEASE = /解除|やめ|終了/;

// 肯定の宣言の語
const CLAIMS = [
  /完璧|完ぺき|パーフェクト/g,
  /合格/g,
  /問題(?:は|が|も)?(?:なし|無し|ない|無い|ありません|ございません)/g,
  /全項目クリア|オールクリア|(?:すべて|全て|全部)クリア/g,
  /完全に(?:動作|解決|修正|確認)/g,
  /バグ(?:は|が)?(?:0|ゼロ)件?/g,
  /根治/g,
  /判定:/g,
  /(?<![A-Za-z])PASS(?![A-Za-z])/g,
  /(?<![A-Za-z])GREEN(?![A-Za-z])/g,
  /100%(?:を|に)?(?:達成|完了|網羅)/g,
];
// 語の直後 (読点まで・14 字以内) にこれがあれば、宣言ではなく否定
const NEGATION = /ません|ない|なかった|おらず|未達/;
const TAIL = 14;

const squash = (s) => String(s).normalize('NFKC').replace(/\s+/g, '');
const sentences = (s) => String(s).split(/[。！!？?\n]+/);

function intent(prompt) {
  const text = String(prompt || '');
  if (text.startsWith('<')) return 'none';
  let arm = false, release = false;
  for (const raw of sentences(text)) {
    const s = squash(raw);
    TRIGGER.lastIndex = 0;
    if (!TRIGGER.test(s) || NOT.test(s)) continue;
    if (RELEASE.test(s)) release = true; else arm = true;
  }
  return release ? 'release' : arm ? 'arm' : 'none';
}

function claims(text) {
  const plain = String(text || '').normalize('NFKC')
    .replace(/```[\s\S]*?```/g, '\n').replace(/`[^`\n]*`/g, '')       // コードの中
    .replace(/「[^」]*」/g, '').replace(/『[^』]*』/g, '')              // かぎ括弧の中 (語を引いているだけ)
    .replace(/不合格/g, '未達');
  const found = [];
  for (const raw of sentences(plain)) {
    const s = squash(raw).replace(TRIGGER, '');                       // 起動の語の中の「完璧」は宣言ではない
    for (const re of CLAIMS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(s))) {
        const tail = s.slice(m.index + m[0].length).split(/[、,]/)[0].slice(0, TAIL);
        if (!NEGATION.test(tail) && !found.includes(m[0])) found.push(m[0]);
      }
    }
  }
  return found;
}

module.exports = { intent, claims };
