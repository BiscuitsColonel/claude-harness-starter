# shellcheck shell=bash
# 共通ライブラリ（source専用）: hook の出力を JSON 文字列値として埋め込むためのエスケープ（jq 非依存）。
# - json_escape: 単一行向け。\ と " のみエスケープする（prompt-injection-guard.sh）。
# - json_escape_multiline: 複数行向け。制御文字除去（タブ・改行は保持）→ タブは空白化 → \ と " をエスケープ →
#   改行を \n の2文字へ変換（code-smell-check.sh・testing-guard-check.sh）。
# 単一行入力なら両者は同じ出力。呼び出し元の値の性質に合わせた使い分けを保つ。

# 引数: $1 = エスケープ対象の文字列（単一行想定）
json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

# 引数: $1 = エスケープ対象の文字列（複数行を含みうる）
json_escape_multiline() {
  printf '%s' "$1" \
    | tr -d '\000-\010\013-\037' \
    | tr '\011' ' ' \
    | sed 's/\\/\\\\/g; s/"/\\"/g' \
    | awk '{ if (NR > 1) printf "\\n"; printf "%s", $0 }'
}
