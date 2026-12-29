# Step 2: `.claude/rules/` を作り、決まりと確かめ方を対にする

rule の書き方は `~/.claude/skills/claude-create-rules/SKILL.md` を Read して従う。

## `domain.md`

Step 1 で聞いた「守る決まり」を、`.claude/rules/domain.md` に書く。決まりごとに、それを何で確かめているか（どのテスト・どの CI のジョブ）を表で持つ。表があると、決まりを変えたときに直すテストが分かり、テストの無い決まりも見える。

```markdown
# {プロジェクト名} の決まり

{決まりの本文。DO / DON'T と理由}

## 決まりとテストの対応

| 機能 | 満たすこと | 確かめているもの（テスト・CI のジョブ） |
|---|---|---|
| {機能名} | {満たすべき条件} | {テストのファイル名か、CI のジョブ名。無ければ「なし」} |

## 検証方法

| 確認項目 | 手段 | 強制レベル |
|---|---|---|
| {決まりの名前} | {テスト / lint / hook / CI / 人のレビュー} | {recommend / warn / block} |
```

## どの rule にも `## 検証方法` を置く

書いただけの決まりは守られなくなる。どの rule にも `## 検証方法` を置き、何で確かめるかと、守られなかったときに何が起きるか（強制レベル）を書く。

| 強制レベル | 意味 | 用意するもの |
|---|---|---|
| recommend | 文書に書くだけ。人と Claude が守る | なし |
| warn | 違反を見つけて知らせる。止めない | hook の警告、PR へのコメントだけの CI |
| block | 違反を見つけて止める | テストやビルドが落ちる、hook が exit 2 で止める、必須にした CI のジョブ |

warn・block と書く項目は、知らせる・止める仕組みをこのステップで実際に作る。仕組みが無いのに warn・block と書くと、文書が嘘になる。作らない項目は recommend にする。

- 違反するとテストやビルドが落ちる決まり（型・コンパイル・テスト）は、そのテストやビルドを根拠に block と書いてよい
- Step 3 の code smell の PR コメント（`code-smell-gate.yml`）は、見つけても PR を止めない。これを根拠に block と書かない
- 止める hook を新しく作るなら、`claude-create-rules` skill の手順で作り、`.claude/hooks/` に置いて `.claude/settings.json` に登録する
- 設計の判断のように機械で確かめられないものは recommend にする

決まりを足したり変えたりしたら、同じ変更で `## 検証方法` の表も直す。

## `testing.md`（テストを持つリポジトリ）

テストの書き方の雛形を置く。前提を作る UPDATE の件数を確かめる、変更が既存のテストの検出力を奪う、並列で走らせるならテスト用 DB を分ける、金額・状態遷移はプロパティベーステストで固める、の節がある。frontmatter の `paths:` で、テストのファイルを触ったときだけ読み込まれる。

```bash
SRC="$HOME/.claude/skills/dev-repo-setup/templates/rules"
ROOT=$(git rev-parse --show-toplevel)
mkdir -p "${ROOT}/.claude/rules"
if [ -e "${ROOT}/.claude/rules/testing.md" ]; then
  # 既にあれば上書きしない。見出しを並べて、足りない節だけを足す
  grep '^## ' "${SRC}/testing.md"; echo '--- 既存 ---'; grep '^## ' "${ROOT}/.claude/rules/testing.md"
else
  cp "${SRC}/testing.md" "${ROOT}/.claude/rules/"
fi
```

置いたら冒頭の表にある `{…}`（テストを走らせるコマンドなど）を、そのリポジトリの値で埋める。DB を使わないリポジトリでは、DB の節（UPDATE の件数・テスト用 DB）を消す。
