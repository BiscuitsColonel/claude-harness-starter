---
name: dev-repo-setup
description: Use when プロジェクトのリポジトリに、そのリポジトリ専用の Claude Code の設定（CLAUDE.md・.claude/rules/・code smell の規則・結合試験用の test/README.md と test/flows.md）を置く時。「リポジトリの初期設定」「プロジェクトの CLAUDE.md を作る」「/dev-repo-setup」が言及された時。結合試験を流すのは `integration-test-run` を使う。
---

# リポジトリ専用の設定を置く

`~/.claude` の設定は、どのプロジェクトでも同じように働く。この skill は、それとは別に、1つのプロジェクトだけの設定をそのリポジトリの中に置く。何のためのプロジェクトか、守る決まり、確かめ方、検証環境の URL やアカウントの置き場所である。置いたファイルはリポジトリと一緒にコミットされるので、同じリポジトリを clone した人の Claude Code も同じ前提で動く。

新しいリポジトリで Claude Code を使い始めるとき、または既存のリポジトリにまだ `CLAUDE.md` が無いときに、そのリポジトリで Claude Code を開いて `/dev-repo-setup` と打つ。もう一度呼ぶと、足りないものだけを足す。

| 置くもの | 中身 | 読むもの |
|---|---|---|
| `CLAUDE.md` | 目的、正しい情報の在処、確認を要する操作、壊れたときに高くつく箇所、動かし方 | Claude Code（毎回読む） |
| `.claude/rules/domain.md` | そのプロジェクトの決まりと、それを何で確かめるか | Claude Code（毎回読む） |
| `.claude/rules/testing.md` | テストの書き方（テストを持つ場合） | テストのファイルを触ったときの Claude Code |
| `.claude/hooks/code-smell/<言語>/` | code smell の規則を固定したもの（外したい規則があるか CI を使う場合） | `~/.claude/hooks/code-smell-check.sh`・CI |
| `test/README.md`・`test/flows.md` | 検証環境の URL、アカウントの置き場所、流すコマンド、業務ごとの画面操作の順 | `/integration-test-run` |
| `.github/workflows/code-smell-gate.yml` ほか | PR に code smell の指摘をコメントする CI、PR のテンプレート（任意） | GitHub Actions |
| `.gitignore`・`.gitattributes` | Claude Code の作業でできるファイルを無視する、改行を LF にそろえる | git |

`/dev-repo-setup` は、`/integration-test-run` が使う値（環境・アカウント・コマンド・業務の順）をリポジトリに書いておく役目も持つ。結合試験を流すのは `/integration-test-run` の仕事で、この skill は流さない。

## 守ること

- 既にあるファイルは上書きしない。雛形と既存の見出しを並べ、同じ主旨の節が無いものだけを足す
- 利用者にしか分からないこと（目的・決まり・アカウントの置き場所）は AskUserQuestion でまとめて聞き、推測で埋めない。答えが無い箇所は `{…}` のまま残し、残したことを報告する
- パスワード・API キー・トークンをファイルに書かない。書くのは置き場所だけにする
- コミットは、置いたファイルの一覧と中身の要点を見せて、利用者の了承を得てからする

## Step 0: 今の状態を見て、やることを選ぶ

```bash
ROOT=$(git rev-parse --show-toplevel)
echo "リポジトリ: ${ROOT}"
ls "${ROOT}/CLAUDE.md" "${ROOT}/.claude/CLAUDE.md" "${ROOT}/.claude/rules/" "${ROOT}/.claude/hooks/code-smell/" "${ROOT}/test/README.md" "${ROOT}/test/flows.md" "${ROOT}/.gitignore" 2>/dev/null
# 画面か API の手がかり（あれば Step 4 の対象）
find "${ROOT}" \( -name '*.html' -o -name '*.tsx' -o -name '*.vue' -o -name '*Controller.java' -o -name '*Controller.kt' -o -name 'openapi*.y*ml' -o -name 'openapi*.json' -o -name '*.postman_collection.json' \) \
  -not -path '*/.*' -not -path '*/node_modules/*' -not -path '*/build/*' 2>/dev/null | head -5
# テストの手がかり（あれば testing.md の対象）
find "${ROOT}" \( -name '*Test.java' -o -name '*.test.*' -o -name '*.spec.*' -o -name '*_test.go' -o -name 'test_*.py' -o -name '*_test.dart' \) \
  -not -path '*/.*' -not -path '*/node_modules/*' -not -path '*/build/*' 2>/dev/null | head -5
# Flutter / Dart か
find "${ROOT}" -name pubspec.yaml -not -path '*/.*' -not -path '*/build/*' 2>/dev/null | head -3
```

見つかったものと見つからなかったものを短く伝え、下の Step のうち、まだ済んでいないものを AskUserQuestion（`multiSelect: true`）で選んでもらう。当てはまらない Step（画面も API も無いなら Step 4、テストが無いなら `testing.md`）は、理由を添えて選択肢から外す。

## Step 1: `CLAUDE.md`

`references/claude-md.md` を Read して従う。リポジトリから目的・使っている言語・仕様の在処の候補を集め、候補が合っているかを聞いてから、雛形で作る。

## Step 2: `.claude/rules/` と確かめ方

`references/rules.md` を Read して従う。Step 1 で聞いた決まりを `domain.md` に書き、どの rule にも `## 検証方法`（何で確かめるか、止めるか知らせるだけか）を置く。テストを持つなら `testing.md` の雛形も置く。

## Step 3: code smell の規則と CI

`references/code-smell-ci.md` を Read して従う。手元の検出は `~/.claude` の hook が既に行うので、ここで行うのは、規則を外したいときと PR の CI を置くときの規則の固定、Dart の設定、PR のテンプレートである。

## Step 4: 結合試験の準備

画面か、外部に公開する API を持つプロジェクトでは、`references/integration-test.md` を Read して、`test/README.md` と `test/flows.md` を置いて埋める。ここに書いた値を `/integration-test-run` が読む。

## Step 5: `.gitignore` と `.gitattributes`

どのリポジトリでも行う。`.gitignore` には、エージェントの作業ツリー（`.claude/worktrees/`）・個人の設定（`.claude/settings.local.json`）・ブラウザ操作の画面写しを入れる。入れないと `git status` に出続け、誤ってコミットされうる。`.gitattributes` は、Windows で取り出したシェルスクリプトが CRLF になって動かなくなるのを防ぐ。

```bash
ROOT=$(git rev-parse --show-toplevel)
TPL="$HOME/.claude/skills/dev-repo-setup/templates"
if [ ! -f "${ROOT}/.gitignore" ]; then
  cp "${TPL}/.gitignore" "${ROOT}/.gitignore"
else
  missing=$(grep -v '^#' "${TPL}/.gitignore" | grep -v '^[[:space:]]*$' | while IFS= read -r line; do
    tr -d '\r' < "${ROOT}/.gitignore" | grep -qxF "$line" || printf '%s\n' "$line"
  done)
  [ -n "$missing" ] && printf '\n# Claude Code の作業でできるもの\n%s\n' "$missing" >> "${ROOT}/.gitignore"
fi
[ -f "${ROOT}/.gitattributes" ] || cp "${TPL}/.gitattributes" "${ROOT}/.gitattributes"
```

既に `.gitattributes` があれば上書きせず、`eol=lf` の指定が無ければ足すかを利用者に聞く。

## Step 6: よく使う操作の skill（任意）

テストを流す・手元で起動する・ビルドするコマンドを、`/test`・`/run`・`/build` のような skill にしておくと、毎回コマンドを説明せずに済む。作るなら `~/.claude/skills/claude-create-skills/user-invoked.md` を Read して、そのリポジトリの `.claude/skills/<名前>/SKILL.md` に置く。デプロイのように取り消せない操作の skill には `disable-model-invocation: true` を付け、利用者が呼んだときだけ動くようにする。

## 終わったら

- 置いたファイル・足した節・飛ばした Step（理由つき）を一覧にして報告する
- `grep -rn '{' CLAUDE.md .claude/rules/ test/README.md test/flows.md` で埋め残しを数え、何が決まれば埋まるかを書く
- `git status` で、自分が置いたファイルだけが増えていることを確かめる
- 利用者の了承を得てから、置いたファイルをパスを指定してコミットする
