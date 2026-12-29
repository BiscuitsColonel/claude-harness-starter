# Step 4: 結合試験の準備（`test/README.md` と `test/flows.md`）

`/integration-test-run` は、検証環境（ステージングなど）に E2E・API シナリオを流し、Claude in Chrome で画面を業務の順に操作して、スクリーンショットを証跡に残す skill である。どの環境の、どの URL に、どのアカウントで、どのコマンドを流すかはプロジェクトごとに違うので、その値をこのステップでリポジトリに書いておく。書いてあれば、`/integration-test-run` は流す前に利用者へ聞き直さずに済む。

| ファイル | 中身 | 雛形 |
|---|---|---|
| `test/README.md` | 環境の URL、アカウントの置き場所、全件を流すコマンド、テストデータの決まり、証跡の置き場 | `~/.claude/skills/dev-repo-setup/templates/test/README.md` |
| `test/flows.md` | 業務ごとに、どの順に、どの役割で、どの画面を操作して撮るか | `~/.claude/skills/integration-test-run/flows.md` |

画面か、外部に公開する API を持つプロジェクトにだけ置く。ライブラリ・バッチだけのリポジトリでは、このステップを飛ばし、`CLAUDE.md` の「検証環境と結合試験」の行を消す。

## 置く

```bash
ROOT=$(git rev-parse --show-toplevel)
mkdir -p "${ROOT}/test"
for pair in "$HOME/.claude/skills/dev-repo-setup/templates/test/README.md:README.md" \
            "$HOME/.claude/skills/integration-test-run/flows.md:flows.md"; do
  src="${pair%:*}"; dest="${ROOT}/test/${pair##*:}"
  if [ -e "$dest" ]; then
    # 既にあれば上書きしない。見出しを並べて、足りない節だけを足す
    echo "== ${dest}"; grep '^#' "$src"; echo '--- 既存 ---'; grep '^#' "$dest"
  else
    cp "$src" "$dest"
  fi
done
```

`test/` を別の用途（単体テストのソースなど）で使っていて混ざるなら、置き場を `docs/integration-test/` などに変え、`CLAUDE.md` の「正しい情報の在処」にそのパスを書く。`/integration-test-run` は `CLAUDE.md` からたどれる。

## `{…}` を埋める

リポジトリから読める値は読んで埋め、読めないものだけを AskUserQuestion でまとめて聞く。推測で埋めない。

| 埋めるもの | 読む場所 |
|---|---|
| E2E のコマンドと向け先の指定 | `package.json` の scripts、`playwright.config.*`、E2E の README |
| API シナリオのコマンド | Postman のコレクション（`*.postman_collection.json`）、`Makefile`、CI の定義 |
| 環境の URL・入っている版の確かめ方 | README、デプロイの定義（`.github/workflows/`）。無ければ聞く |
| アカウントの置き場所・認証コードの届く先 | 聞く（値そのものは書かず、置き場所だけを書く） |
| 業務の順と業務ごとの手順（`flows.md`） | 仕様書・画面の一覧。まだ無ければ表を空のまま置き、試験の前に埋める |

API だけのプロジェクトでは、`flows.md` の「1周の順」の表を、業務と API シナリオの対応と流す順に書き換え、画面の手順の節を消す。E2E も API シナリオもまだ無いなら、`test/README.md` の「流すもの」の表を空のまま置き、画面の通しだけで始められると利用者に伝える。

## 確かめる

- `grep -n '{' test/README.md test/flows.md` で、埋め残した `{…}` を数えて報告する
- パスワード・API キー・トークンらしい値が書かれていないことを確かめる（このファイルはコミットされる）
- 利用者には、試験を流すときは `/integration-test-run` を呼ぶこと、値が変わったらこの2ファイルを直すことを伝える
