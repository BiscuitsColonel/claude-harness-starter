# Step 3: code smell の設定と CI

## 手元での検出（何もしなくても動く）

`~/.claude/hooks/code-smell-check.sh` は、Claude が変えた Java・Go・Python・JS/TS のファイルに、`~/.claude/hooks/code-smell/<言語>/` の規則をかける。プロジェクトに `.claude/hooks/code-smell/<言語>/` があれば、そちらを優先する。次のどれかに当たるときだけ、規則をプロジェクトへ写す（固定する）。

- 一部の規則を外したい・緩めたい（写したファイルから該当の規則を消す。外し方は `code-smell-check.sh` の冒頭のコメントにある）
- 下の CI で、PR にも同じ規則をかけたい（CI には `~/.claude` が無いため）

```bash
ROOT=$(git rev-parse --show-toplevel)
SRC="$HOME/.claude/hooks/code-smell"
mkdir -p "${ROOT}/.claude/hooks/code-smell"
# 使っている言語の行だけを流す。既にあるディレクトリは上書きせず、規則の差分を見て足す
cp -r "${SRC}/java"   "${ROOT}/.claude/hooks/code-smell/"
cp -r "${SRC}/go"     "${ROOT}/.claude/hooks/code-smell/"
cp -r "${SRC}/python" "${ROOT}/.claude/hooks/code-smell/"
cp -r "${SRC}/js"     "${ROOT}/.claude/hooks/code-smell/"
```

写した規則はそのプロジェクトのものになり、`~/.claude` を更新しても変わらない。新しい規則を取り込みたいときは、もう一度写して差分を見る。

## Flutter / Dart のプロジェクト

`dart analyze` は規則のファイルを引数で受け取れず、プロジェクトの `analysis_options.yaml` だけを読む。そのため Dart には `~/.claude` の既定が効かない。`pubspec.yaml` のあるディレクトリごとに、雛形の規則を `analysis_options.yaml` へ入れる（無ければ雛形を写し、あればマージする）。`pubspec.yaml` はリポジトリの直下とは限らないので、全体を探す。

```bash
ROOT=$(git rev-parse --show-toplevel)
cat "$HOME/.claude/skills/dev-repo-setup/templates/code-smell/dart/analysis_options.smell.yaml"
find "${ROOT}" -name pubspec.yaml -not -path '*/.*' -not -path '*/build/*' | while read -r f; do echo "入れる先: $(dirname "$f")/analysis_options.yaml"; done
```

`domain.md` の `## 検証方法` には「Dart の code smell / analysis_options.yaml と dart analyze / warn」と書く。

## CI: PR に code smell の指摘をコメントする（任意）

GitHub で PR を使うリポジトリだけ。PR で変えたファイルに、上で写した規則をかけ、結果を PR のコメント1件にまとめる（push のたびに同じコメントを書き直す）。見つけても CI は落ちないので、PR は止まらない。規則を写していない言語は検査されない。

```bash
ROOT=$(git rev-parse --show-toplevel)
TPL="$HOME/.claude/skills/dev-repo-setup/templates"
mkdir -p "${ROOT}/.github/scripts" "${ROOT}/.github/workflows"
cp "${TPL}/ci/run-code-smell-gate.sh" "${ROOT}/.github/scripts/"
cp "${TPL}/ci/code-smell-gate.yml"    "${ROOT}/.github/workflows/"
```

ワークフローの名前（`Code Smell Gate`）とジョブの名前（`gate`）は変えない。ブランチ保護でこのジョブを必須にしたあとで名前を変えると、必須のジョブが報告されなくなり、PR をマージできなくなる。

置いたら、PR を1本出してコメントが付くことを確かめる。確かめられなければ「未検証」と報告する。

## PR のテンプレート（任意）

PR を使うリポジトリでは、`.github/pull_request_template.md` が無ければ雛形を写す。リスク・戻し方・動作確認を毎回書く欄がある。

```bash
ROOT=$(git rev-parse --show-toplevel)
[ -e "${ROOT}/.github/pull_request_template.md" ] || { mkdir -p "${ROOT}/.github" && cp "$HOME/.claude/skills/dev-repo-setup/templates/pull_request_template.md" "${ROOT}/.github/"; }
```
