#!/bin/bash
# SessionStart hook: hooks/.state/ 配下のセッション単位 state ファイルは削除の仕組みが無く蓄積するため、7日以上前のものを削除する。
set +e

# CLAUDE_STATE_DIR は自動テストが実ホームを汚さないための上書き専用（本番では未設定）
STATE_DIR="${CLAUDE_STATE_DIR:-${HOME:-$USERPROFILE}/.claude/hooks/.state}"

find "$STATE_DIR" -type f -mtime +7 -delete 2>/dev/null

exit 0
