# shellcheck shell=bash
# 共通ライブラリ（source専用）: Hook stdin JSON から文字列値を取り出す json_str()（jq 不要）。
# 前提: 呼び出し元が先にグローバル変数 INPUT へ stdin 全体（INPUT=$(cat)）を代入する。json_str は $1 のキーの値を $INPUT から抽出する。
# エスケープされた引用符 (\") を含む値も途中で切らず、\" と \ を復元する（JSON 文字列はリテラル改行を含まないため行ベースで安全）。
# \n 等の制御文字はアンエスケープしない。

# 引数: $1 = キー名
json_str() {
  printf '%s' "$INPUT" \
    | grep -oE "\"$1\"[[:space:]]*:[[:space:]]*\"([^\"\\\\]|\\\\.)*\"" \
    | head -1 \
    | sed -E "s/^\"$1\"[[:space:]]*:[[:space:]]*\"//; s/\"$//; s/\\\\\"/\"/g; s/\\\\\\\\/\\\\/g"
}
