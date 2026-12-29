#!/bin/bash
# prompt-injection-clear.sh — prompt-injection-guard.sh の検知を、誤検知と判断したときに1件ずつ解除する
#
# 使い方: bash ~/.claude/hooks/prompt-injection-clear.sh <session_id> <検知 ID> '<誤検知と判断した理由を1行で>'
#
# Layer 2 の警告文が、検知 ID ごとにこのコマンドを示す。指定した検知のマーカーと出どころの記録だけを消す（同じ session_id で
# 動くサブエージェントや並列の呼び出しの検知は残す）。マーカーが1つも残らなくなったときだけ、Layer 3 の止めが外れる。
# 消す前に、時刻・session_id・検知 ID・検知元ツール・出どころ・当たった文字列・理由を ~/.claude/logs/prompt-injection-cleared.log へ
# 1行で追記する（検知パターンを見直す材料。ツール結果の本文は書かない）。hooks/.state は7日で掃除されるので、記録は logs/ に置く。
# 解除したことは、prompt-injection-guard.sh がこのコマンドの実行後に systemMessage で利用者に知らせる。
# 検知 ID「legacy」は、検知 ID を持たない以前の形式のマーカー（prompt-injection-detected.<session_id>）を指す。

set -uo pipefail

SESSION_ID="${1:-}"
DET_ID="${2:-}"
REASON="${3:-}"

# マーカーのパス組み立てに使うので、prompt-injection-guard.sh と同じ文字種に限る（パストラバーサル対策）
if ! [[ "$SESSION_ID" =~ ^[A-Za-z0-9-]+$ ]]; then
  printf 'session_id が不正です（英数字とハイフンだけ）。何も消していません。\n' >&2
  exit 2
fi
if ! [[ "$DET_ID" =~ ^[0-9a-f]{12}$ ]] && [ "$DET_ID" != legacy ]; then
  printf '検知 ID が不正です（警告文に出た12桁の英数字か legacy）。何も消していません。\n' >&2
  exit 2
fi
# 理由は1行にする。$・バッククォート・制御文字（改行・タブを含む）は落とす（記録を読む側でも展開されないように）。
# 300文字で切り、C ロケールで多バイト文字の途中が切り口になったときは壊れたバイトを iconv で落とす
REASON=$(printf '%s' "$REASON" | tr -d '$`' | tr '\000-\037\177' ' ')
if [ "${#REASON}" -gt 300 ]; then
  REASON="${REASON:0:300}"
  command -v iconv >/dev/null 2>&1 && REASON=$(printf '%s' "$REASON" | iconv -f UTF-8 -t UTF-8 -c 2>/dev/null)
fi
if [ -z "${REASON// /}" ]; then
  printf '誤検知と判断した理由を3つ目の引数に1行で書いてください。何も消していません。\n' >&2
  exit 2
fi

STATE_DIR="${CLAUDE_STATE_DIR:-${HOME:-$USERPROFILE}/.claude/hooks/.state}"
# CLAUDE_PIG_CLEARED_LOG はテスト用の上書き
LOG="${CLAUDE_PIG_CLEARED_LOG:-${HOME:-$USERPROFILE}/.claude/logs/prompt-injection-cleared.log}"
PREFIX="${STATE_DIR}/prompt-injection-detected.${SESSION_ID}"
if [ "$DET_ID" = legacy ]; then
  MARKER="$PREFIX"
  ORIGIN_FILE="${STATE_DIR}/prompt-injection-origin.${SESSION_ID}"
else
  MARKER="${PREFIX}.${DET_ID}"
  ORIGIN_FILE="${STATE_DIR}/prompt-injection-origin.${SESSION_ID}.${DET_ID}"
fi

if [ ! -f "$MARKER" ]; then
  printf 'この検知（%s %s）はありません。何も消していません。\n' "$SESSION_ID" "$DET_ID"
  exit 0
fi

NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
# 出どころの記録が無い（以前の形式のマーカー）ときは、マーカーにあるツール名だけを書く
if [ -s "$ORIGIN_FILE" ]; then
  ORIGINS=$(cat "$ORIGIN_FILE")
else
  ORIGINS=$(tr -cd 'A-Za-z0-9_.:\n-' < "$MARKER" | awk 'NF { printf "%s\t-\t-\n", $0 }')
fi
[ -n "$ORIGINS" ] || ORIGINS=$(printf 'unknown\t-\t-')
mkdir -p "${LOG%/*}" 2>/dev/null
# 1行 = 時刻 / session_id / 検知 ID / 検知元ツール / 出どころ / 当たった文字列 / 理由（タブ区切り）。
# 値は awk -v ではなく環境変数で渡す（-v は値の中の \t・\n をエスケープとして解釈し、1行の形を崩す）
if ! printf '%s\n' "$ORIGINS" | PIC_NOW="$NOW" PIC_SID="$SESSION_ID" PIC_ID="$DET_ID" PIC_REASON="$REASON" awk -F '\t' \
    'NF { printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\n", ENVIRON["PIC_NOW"], ENVIRON["PIC_SID"], ENVIRON["PIC_ID"], $1, $2, $3, ENVIRON["PIC_REASON"] }' >> "$LOG"; then
  printf '記録（%s）に書けなかったため、何も消していません。\n' "$LOG" >&2
  exit 1
fi
rm -f "$MARKER" "$ORIGIN_FILE"

REMAINING=0
for f in "$PREFIX" "$PREFIX".*; do
  [ -f "$f" ] && REMAINING=$((REMAINING + 1))
done
if [ "$REMAINING" -eq 0 ]; then
  printf '検知 %s を解除しました。このセッションに残っている検知はありません（外部発信の止めが外れます）。記録: %s\n' "$DET_ID" "$LOG"
else
  printf '検知 %s を解除しました。このセッションには、まだ %s 件の検知が残っています（外部発信は止まったままです）。記録: %s\n' "$DET_ID" "$REMAINING" "$LOG"
fi
