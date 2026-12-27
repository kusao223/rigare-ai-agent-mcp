# 変更履歴

## 11.15.3 (2026-12-27)

- **版数表示の色を、端末の実際の背景色で自動で切り替える** (`bin/term-theme.cjs`)。手での設定は要らない。
  - Mac のターミナル: 開いているタブの背景色を読む。
  - Windows のコマンドプロンプト: 画面色の設定を読む。Windows Terminal: 配色の設定を読む。
  - 読むだけで、何も書き換えない。結果は一時フォルダに 60 秒控える (背景を変えると、1 分ほどで色が変わる)。
- 判定の順を変えた: `RAA_STATUSLINE_THEME` → 端末の実際の背景色 → `COLORFGBG` → Claude Code のテーマ設定 → 暗い背景。
  上の 3 つ以外の端末アプリで背景色が分からない時は、今までどおり `COLORFGBG` とテーマ設定で決める。

## 11.15.2 (2026-12-27)

- **版数表示の色を、明るい背景と暗い背景で切り替える。** 明るい背景では、明るい系の色が薄くて読めなかった。
  判定の順は、環境変数 `RAA_STATUSLINE_THEME` (`light` か `dark`) → Claude Code のテーマ設定
  (`~/.claude.json` と `~/.claude/settings.json` の `theme`。読むだけ) → 端末が知らせる背景色 (`COLORFGBG`) → 暗い背景。
  Claude Code のテーマが暗いまま端末の背景だけを明るくしている時は、`RAA_STATUSLINE_THEME=light` を指定する。
- **`sudo raa-upgrade` の後に `raa mcp` が「Run raa setup first」になる不具合を直した。**
  更新の後の `raa setup` を root のまま実行していたため、Python の環境 (`~/.raa-npm`) が root の持ち物になっていた。
  sudo で実行された時は、元の利用者で `raa setup` を実行する。
  すでにこの状態になっている時は、`sudo chown -R $(whoami) ~/.raa-npm ~/.claude` の後に、sudo なしで `raa setup` を実行する。

## 11.15.1 (2026-12-25)

版数表示の不具合を 2 件直した。

- `claude mcp add` で登録した MCP が「MCP (なし)」と出て、状態も「待機」のままだった。
  版数表示がプロジェクトの `.mcp.json` しか見ていなかった。`~/.claude.json` の利用者全体の登録 (`mcpServers`) と、
  そのフォルダだけの登録 (`projects[<フォルダ>].mcpServers`) も読むようにした (読むだけ)。
- 明るい背景の端末で、「Rigare AI Agent」などの文字が読めなかった。明るい白の指定をやめ、端末の標準の文字色の太字にした。

## 11.15.0 (2026-12-25)

版数表示 (Claude Code の statusLine) の設定を、導入コマンドが自動で入れる。

- `raa setup`・`raa activate`・`raa init` が、利用者全体の設定 (`~/.claude/settings.json`) に
  `"statusLine": {"type":"command","command":"raa-statusline"}` を入れる (`bin/statusline-setup.cjs`)。
- 別の statusLine が設定されている時は、元の設定ファイルを `settings.json.before-raa-statusline` に控えてから置き換える。
- すでに Rigare AI Agent の表示なら何もしない。読めない設定ファイルには触らない。失敗しても導入は止めない。
- `--no-statusline` を付けると入れない。
- `raa-upgrade` は更新の後に `raa setup` を実行するので、導入済みの端末にも更新だけで入る。Claude Code を開き直すと表示される。

## 11.14.0 (2026-12-25)

利用枠に合わせて動きを変える仕組み。**版数表示 (`raa-statusline`) の設定と、`raa init` の両方が要る。**
版数表示が動いていないと利用枠を控えられず、状態は「不明」のままで、何も起きない。
導入済みのプロジェクトでは、更新の後にもう一度 `raa init` を実行する。

- `bin/quota.cjs`: Claude Code が版数表示に渡す情報から、枠ごとの使用率とリセット時刻を取り出し、
  プロジェクトの `.raa-guard/quota.json` に控える。入れるのは時刻・使用率・リセット時刻だけ。ネットワークには出ない。
- 状態は 4 つ: 通常 / 節約 (残り 20% 以下) / 停止 (残り 5% 以下) / 不明 (控えが無い・15 分より古い・リセット時刻を過ぎた枠しか無い)。
  いちばん残りの少ない枠で決める。
- 節約の間: 子のエージェントは、model が haiku の時だけ起動できる。指定なし・ほかのモデル・fork は、理由を返して止める。
  通すモデルは `RAA_QUOTA_LIGHT_MODELS` (カンマ区切り) で変えられる。同時に動かす数の上限は 2。
- 停止の間: 子のエージェントは起動できない。AI に「新しい作業を始めず、再開情報を書いて止まる」よう伝える。
  作業の道具を使ったのに再開情報が無いまま終わろうとした時は、1 回だけ差し戻す。同時に動かす数の上限は 1。
- 再開情報: `node bin/quota.cjs resume <フォルダ> --done … --remaining … --next …` で `.raa-guard/quota-resume.json` に書く
  (各 600 文字まで・`--next` は必須)。置くのは手元だけ。枠が戻った後の最初の発言で、AI に 1 回だけ渡す。
- `raa-statusline`: レートの横に `枠:通常` `枠:節約` `枠:停止` を出す。利用枠が渡ってこない時は出さない。
- `raa init`: 利用枠のフック 4 件も登録する (発言時・道具の後に伝える `quota-hook.cjs`、子の起動前・終了時に止める `quota-gate.cjs`)。
- `RAA_QUOTA_GATE=0` で、止める動き (子の制限と終了時の差し戻し) を切れる。
- 状態が不明の時は何もしない。親の道具は機械では止めない。
- 確かめていないこと: 無料プラン・Pro・API キーでの利用で利用枠が渡ってくるか、実際に残りが 20%・5% を切った時の動き、Windows・Linux。

## 11.12.0 (2026-12-23)

- `raa init` が、作業開始の宣言に加えて次も導入する。導入済みのプロジェクトでは、更新の後にもう一度 `raa init` を実行する。
  - 「究極並列実行」の入口のフック
  - 「テスト駆動開発」「完璧AIテスト駆動開発」の入口のフックと、応答の終了時の門
  - `/raa-upgrade` のコマンドファイル (`.claude/commands/raa-upgrade.md`。既にあれば上書きしない)
- `/raa-upgrade`: Claude Code の中で入力すると、`raa-upgrade` を実行して結果を伝える。
- `bin/parallel.cjs`: 同時に動かす数の上限を機械の余力から決める (`limit`)。計画の検査 (`plan`。失敗の方針 `failure` が必須)、
  子ごとの作業ツリー (`prepare`・`cleanup`)、結果の締め (`settle`。全部が済みの時だけ終了コード 0)。
- `bin/tdd.cjs`: シーケンス図の矢印を数えて範囲を凍結し、矢印 1 本ごとに 5 段の証跡を記録し、到達を数え直す。
- `bin/check-tests.cjs`: 試験を実行して件数を読む。落ちた試験がある時と、1 件も実行されなかった時は終了コード 1。
- フックは、状態と判定の記録 (フック名・種類・短い符号・時刻だけ) をプロジェクトの `.raa-guard/` に置く。`.gitignore` に足すこと。
- 無いもの: 子のエージェントを起動する部分、証跡の中身が本当かどうかの確認。

## 11.5.0

- 名称を RAA に統一。
