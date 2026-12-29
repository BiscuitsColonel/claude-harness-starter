# shellcheck shell=bash
# 共通ライブラリ（source専用）: Stop hook 群が共有する判定・抽出処理。呼び出し元は事前にグローバル変数 INPUT へ stdin を代入しておく。
# - is_stop_hook_active: stdin JSON の stop_hook_active:true を検出する（無限ループ防止）。`is_stop_hook_active && exit 0` の形で使う。
# - extract_last_assistant_line: transcript JSONL 中、最後の assistant 行（"type":"assistant" を含む行）をそのまま返す。

is_stop_hook_active() {
  printf '%s' "$INPUT" | grep -qE '"stop_hook_active"[[:space:]]*:[[:space:]]*true'
}

# 引数: $1 = transcript_path
extract_last_assistant_line() {
  awk '
    /"type"[[:space:]]*:[[:space:]]*"assistant"/ { last = $0 }
    END { print last }
  ' "$1" 2>/dev/null
}
