# shellcheck shell=bash
# 共通ライブラリ（source専用）: Stop hook の transcript 増分スキャン。
# session_id ごとに前回スキャンした行数を state に記録し、新規追加行だけを対象にする（全体を毎回見ると過去の検出が毎ターン再検出される）。
# transcript の JSONL スキーマは非保証の内部形式なので、ターン境界は解析せず行数で差分を追う。

# CLAUDE_STATE_DIR は自動テストが実ホームを汚さないための上書き専用（本番では未設定）
INCREMENTAL_SCAN_STATE_DIR="${CLAUDE_STATE_DIR:-${HOME:-$USERPROFILE}/.claude/hooks/.state}"

# 新規行のみを書き出した一時ファイルのパスを標準出力に返す。呼び出し元が使用後に rm する（元の transcript_path には影響しない）。
# 引数: $1 transcript_path, $2 session_id, $3 hook_name
incremental_scan_extract_new_lines() {
  local transcript_path="$1"
  local session_id="$2"
  local hook_name="$3"

  local new_lines_file
  new_lines_file=$(mktemp)

  if [ -z "$session_id" ]; then
    # session_id が取得できない異常系は offset 管理をせず全体をそのままコピーする
    cat "$transcript_path" > "$new_lines_file" 2>/dev/null
    printf '%s' "$new_lines_file"
    return
  fi

  mkdir -p "$INCREMENTAL_SCAN_STATE_DIR" 2>/dev/null

  local offset_file="${INCREMENTAL_SCAN_STATE_DIR}/${hook_name}.${session_id}.offset"
  local total_lines
  total_lines=$(wc -l < "$transcript_path" 2>/dev/null | tr -d '[:space:]')
  [ -z "$total_lines" ] && total_lines=0

  local offset=0
  if [ -f "$offset_file" ]; then
    offset=$(cat "$offset_file" 2>/dev/null | tr -d '[:space:]')
    case "$offset" in
      ''|*[!0-9]*) offset=0 ;;
    esac
    # staleness guard: 保存済み offset が現在の行数を超えていたら（圧縮・再開等）0 にリセットして再スキャンする
    [ "$offset" -gt "$total_lines" ] && offset=0
  fi

  if [ "$total_lines" -gt "$offset" ]; then
    tail -n "+$((offset + 1))" "$transcript_path" > "$new_lines_file" 2>/dev/null
  fi

  printf '%s' "$total_lines" > "$offset_file"
  printf '%s' "$new_lines_file"
}
