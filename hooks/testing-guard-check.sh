#!/bin/bash
# Stop hook（グローバル）: 「テストの skip/Disabled の無承認追加」「ソースコード変更時にテストファイルの変更が伴っていないこと」を機械的に検出する（助言型・warnレベル）。
#
# 検出1（skip/Disabled）: テストファイル（*Test.java, *_test.go, test_*.py/*_test.py, *.test.ts/*.spec.ts 等）への Edit/Write で、
# skip/Disabled 相当のマーカーが新規に追加された場合のみ検出する（Edit の場合、old_string に同じマーカーが既にあれば既存の維持として対象外）。
# 同じ判定で、固定時間の待ち（Thread.sleep・waitForTimeout 等）と再実行の設定（@RetryingTest・jest.retryTimes 等）の新規追加も拾う。
# 未対応: アサーション緩和・削除、テストケース数の減少検出（行単位の差分比較が要る）。
#
# 検出2（テスト未追随）: Java/Kt/Go/Py/TS/TSX/JS/JSX/Dart のソースファイルへの Edit/Write があった一方、
# 同セッション内でテストファイルへの Edit/Write が一度も無い場合に検出する。「テストファイルに触れたか」のみを見る簡易チェックで、
# テストの中身・カバレッジは検出対象外。
#
# 検出5（テスト未実行・0件）: git 管理下のソース（テストを含む）を最後に変更したあと、テストを走らせる Bash コマンドが無い場合と、
# 走らせたテストの結果に0件の決まり文句（no tests ran・No tests found 等）がある場合に検出する。走らせたかはランナー名で見るので、
# 一覧に無い独自のコマンドで走らせたプロジェクトでは誤検知する。
#
# 検出4（hook のテスト未追随）: hooks/ 配下のシェルスクリプトへの Edit/Write があった一方、同セッション内でシェル側テスト
# （run-hook-tests.sh・*_test.sh・test_*.sh・*.bats・hooks/tests/ 配下）への Edit/Write が一度も無い場合に検出する。検出2 は .sh を対象にしない。
#
# 検出3（リマインダー）: 検出2と同じ判定基準で、アサーション緩和・削除／テストケース削除／ハードコード戻り値／エラー握りつぶしの禁止、
# テスト失敗への対応義務を注意喚起する。何も検出していなくても出る文なので、セッションに1回だけ出す（session_id があるとき。同じ文が毎ターン並ぶとほかの検出まで読み流される）。
#
# - stop_hook_active:true のときは即終了（無限ループ防止）
# - transcript は前回このhookがスキャンした行以降の新規分のみを対象にする（lib/incremental-scan.sh）

set -uo pipefail

# INPUT は lib/json-str.sh の json_str() が直接参照する（別ファイルからの参照は静的解析から見えず、SC2034 は誤検知）。
#
# 注: この説明の行頭を「# shellcheck が…」と書くと shellcheck 自身が
# ディレクティブとして解釈して SC1072/SC1073 で落ちる
# shellcheck disable=SC2034
INPUT=$(cat)

# shellcheck source=lib/json-str.sh
source "${HOME:-$USERPROFILE}/.claude/hooks/lib/json-str.sh"
# shellcheck source=lib/stop-hook-common.sh
source "${HOME:-$USERPROFILE}/.claude/hooks/lib/stop-hook-common.sh"

is_stop_hook_active && exit 0

TRANSCRIPT_PATH=$(json_str transcript_path)
{ [ -z "$TRANSCRIPT_PATH" ] || [ ! -f "$TRANSCRIPT_PATH" ]; } && exit 0

SESSION_ID=$(json_str session_id)
# shellcheck source=lib/incremental-scan.sh
source "${HOME:-$USERPROFILE}/.claude/hooks/lib/incremental-scan.sh"
NEW_LINES_FILE=$(incremental_scan_extract_new_lines "$TRANSCRIPT_PATH" "$SESSION_ID" "testing-guard-check")
trap 'rm -f "$NEW_LINES_FILE"' EXIT
TRANSCRIPT_PATH="$NEW_LINES_FILE"

# transcript を読む awk・grep には LC_ALL=C を付ける。UTF-8 のロケールでは、Windows（MSYS）の gawk・grep の [^"\\] が
# BMP の外の文字（絵文字）に一致せず、その文字を含む command・new_string の抽出が黙って失敗する（実測）。
# PreToolUse hook に拒否された Edit/Write や失敗した Edit も transcript には tool_use として残るが、ファイルを書き換えていないため「ソースを変更した」として数えない。結果が is_error のものは id で除外する
DENIED_IDS_FILE=$(mktemp)
trap 'rm -f "$NEW_LINES_FILE" "$DENIED_IDS_FILE"' EXIT
# tool_use_id は is_error の前後どちらにも現れるため、両方の並びを拾う
{
  LC_ALL=C grep -o '"is_error"[[:space:]]*:[[:space:]]*true[^}]*"tool_use_id"[[:space:]]*:[[:space:]]*"[^"]*"' "$TRANSCRIPT_PATH" 2>/dev/null \
    | sed -E 's/.*"tool_use_id"[[:space:]]*:[[:space:]]*"([^"]*)".*/\1/'
  LC_ALL=C grep -o '"tool_use_id"[[:space:]]*:[[:space:]]*"[^"]*"[^}]*"is_error"[[:space:]]*:[[:space:]]*true' "$TRANSCRIPT_PATH" 2>/dev/null \
    | sed -E 's/.*"tool_use_id"[[:space:]]*:[[:space:]]*"([^"]*)".*/\1/'
  # 番兵。この一時ファイルが空だと awk の NR==FNR が transcript の1行目を
  # 「denied の1件目」として食い、その行の Edit/Write が丸ごと無視される
  printf '__no_denied_tool_use__\n'
} | sort -u > "$DENIED_IDS_FILE"

# `xit\(` には左側の境界が要る。境界なしだと `sys.e`**`xit(`** に当たり、`sys.exit(` を含む Python テストが全件誤検知になる。
# 許すのは「文字列の先頭」「JSON の改行エスケープ `\n` の直後」「識別子を構成しない文字の直後」の3つ。
# transcript は JSON エスケープ済みで行頭は `\n` の直後に現れ、`[^A-Za-z0-9_.]` だけでは `n` に阻まれて本物の `xit(` を取り逃す。
SKIP_PATTERN='@Disabled|@Ignore|\.skip\(|(^|\\n|[^A-Za-z0-9_.])xit\(|xdescribe\(|@pytest\.mark\.skip'
WAIT_PATTERN='Thread\.sleep\(|TimeUnit\.[A-Z]+\.sleep\(|time\.sleep\(|time\.Sleep\(|waitForTimeout\(|@RetryingTest|@pytest\.mark\.flaky|jest\.retryTimes\('
# test_*.py の左側の境界には \ も入れる。検出1は transcript の file_path をそのまま当てるので、Windows では C:\\repo\\test_x.py の形になる
TEST_FILE_PATTERN='Test\.java|Test\.kt|_test\.go|(^|[/\\])test_[A-Za-z0-9_]*\.py|[A-Za-z0-9_]*_test\.py|\.test\.ts|\.spec\.ts|\.test\.js|\.spec\.js|\.test\.tsx|\.spec\.tsx|_test\.dart'
# awk -v はエスケープシーケンス（\. や \( 等）を文字列リテラルとして解釈し消費してしまうため、
# awk に渡す前にバックスラッシュを二重化して正規表現の意味を保つ
SKIP_PATTERN_AWK=$(printf '%s' "$SKIP_PATTERN" | sed 's/\\/\\\\/g')
WAIT_PATTERN_AWK=$(printf '%s' "$WAIT_PATTERN" | sed 's/\\/\\\\/g')
TEST_FILE_PATTERN_AWK=$(printf '%s' "$TEST_FILE_PATTERN" | sed 's/\\/\\\\/g')

# 1行に1件、先頭の S（skip）か W（待ち・再実行）で種類を示す
MARKER_HITS=$(LC_ALL=C awk -v skip_pat="$SKIP_PATTERN_AWK" -v wait_pat="$WAIT_PATTERN_AWK" -v file_pat="$TEST_FILE_PATTERN_AWK" '
  NR == FNR { denied[$0] = 1; next }
  /"type"[[:space:]]*:[[:space:]]*"assistant"/ {
    line = $0
    while (match(line, /"name"[[:space:]]*:[[:space:]]*"(Edit|Write)"/)) {
      tool = substr(line, RSTART, RLENGTH)
      head = substr(line, 1, RSTART - 1)
      rest = substr(line, RSTART + RLENGTH)
      # 直前の "id":"toolu_..." がこの tool_use の id（name の手前に現れる）
      tid = ""
      if (match(head, /"id"[[:space:]]*:[[:space:]]*"[^"]*"[^"]*$/)) {
        tid = substr(head, RSTART, RLENGTH)
        sub(/^"id"[[:space:]]*:[[:space:]]*"/, "", tid)
        sub(/".*$/, "", tid)
      }
      if (tid != "" && (tid in denied)) { line = rest; continue }
      fp = ""
      if (match(rest, /"file_path"[[:space:]]*:[[:space:]]*"([^"\\]|\\.)*"/)) {
        fp = substr(rest, RSTART, RLENGTH)
      }
      if (fp ~ file_pat) {
        new_val = ""
        old_val = ""
        if (match(rest, /"(new_string|content)"[[:space:]]*:[[:space:]]*"([^"\\]|\\.)*"/)) {
          new_val = substr(rest, RSTART, RLENGTH)
        }
        if (tool ~ /"Edit"/ && match(rest, /"old_string"[[:space:]]*:[[:space:]]*"([^"\\]|\\.)*"/)) {
          old_val = substr(rest, RSTART, RLENGTH)
        }
        if (new_val ~ skip_pat && !(tool ~ /"Edit"/ && old_val ~ skip_pat)) print "S " fp
        if (new_val ~ wait_pat && !(tool ~ /"Edit"/ && old_val ~ wait_pat)) print "W " fp
      }
      line = rest
    }
  }
' "$DENIED_IDS_FILE" "$TRANSCRIPT_PATH" 2>/dev/null)
HITS=$(printf '%s\n' "$MARKER_HITS" | grep '^S ')
WAIT_HITS=$(printf '%s\n' "$MARKER_HITS" | grep '^W ')

# --- 検出2: ソースファイル変更にテストファイルの変更が伴っていないか ---
CODE_FILE_PATTERN='\.(java|kt|go|py|ts|tsx|js|jsx|dart)$'

# --- 検出4: hook スクリプトの変更にシェル側テストの変更が伴っていないか ---
# 検出2 の CODE_FILE_PATTERN に .sh を足す形は採らない。deploy スクリプト・作業用ワンライナー等、テストを持たないのが普通の .sh まで
# 毎セッション警告対象になり過剰発火する。hook は「壊れても静かに沈黙する」種類のコードなので、hooks/ 配下に限って別枠で見る。
HOOK_FILE_PATTERN='(^|/)hooks/([^/]+/)?[^/]*\.sh$'
SHELL_TEST_PATTERN='run-hook-tests\.sh$|_test\.sh$|(^|/)test_[A-Za-z0-9_-]*\.sh$|\.bats$|(^|/)hooks/tests/'

ALL_EDIT_PATHS_RAW=$(LC_ALL=C awk '
  NR == FNR { denied[$0] = 1; next }
  /"type"[[:space:]]*:[[:space:]]*"assistant"/ {
    line = $0
    while (match(line, /"name"[[:space:]]*:[[:space:]]*"(Edit|Write|MultiEdit)"/)) {
      head = substr(line, 1, RSTART - 1)
      rest = substr(line, RSTART + RLENGTH)
      tid = ""
      if (match(head, /"id"[[:space:]]*:[[:space:]]*"[^"]*"[^"]*$/)) {
        tid = substr(head, RSTART, RLENGTH)
        sub(/^"id"[[:space:]]*:[[:space:]]*"/, "", tid)
        sub(/".*$/, "", tid)
      }
      if (tid != "" && (tid in denied)) { line = rest; continue }
      if (match(rest, /"file_path"[[:space:]]*:[[:space:]]*"([^"\\]|\\.)*"/)) {
        fp = substr(rest, RSTART, RLENGTH)
        sub(/^"file_path"[[:space:]]*:[[:space:]]*"/, "", fp)
        sub(/"$/, "", fp)
        print fp
      }
      line = rest
    }
  }
' "$DENIED_IDS_FILE" "$TRANSCRIPT_PATH" 2>/dev/null)

# scratchpad等リポジトリ外の一時ファイル編集を「ソース変更」に含めないよう、
# git管理下のファイルのみに絞り込む（code-smell-check.sh と同じ考え方）
# shellcheck source=lib/is-under-root.sh
source "${HOME:-$USERPROFILE}/.claude/hooks/lib/is-under-root.sh"
# この hook と同じ場所の lib から読む（worktree で直した版を、その worktree のテストが使うように）
# shellcheck source=lib/normalize-path.sh
source "${BASH_SOURCE[0]%/*}/lib/normalize-path.sh"
ALL_EDIT_PATHS=""
while IFS= read -r fp; do
  [ -z "$fp" ] && continue
  # Windows の file_path は C:\\repo\\hooks\\x.sh（JSON エスケープのまま）で届く。/ 区切りにそろえないと、
  # 下の HOOK_FILE_PATTERN・SHELL_TEST_PATTERN・TEST_FILE_PATTERN の (^|/) に一致しない
  normalize_path_to fp "$fp"
  is_path_in_git_repo "$fp" && ALL_EDIT_PATHS="${ALL_EDIT_PATHS}${fp}
"
done <<< "$ALL_EDIT_PATHS_RAW"

TEST_SYNC_HIT=""
CODE_EDITED=""
if [ -n "$ALL_EDIT_PATHS" ] && <<<"$ALL_EDIT_PATHS" grep -qE "$CODE_FILE_PATTERN"; then
  CODE_EDITED=1
  if <<<"$ALL_EDIT_PATHS" grep -E "$CODE_FILE_PATTERN" | grep -vE "$TEST_FILE_PATTERN" >/dev/null; then
    if ! <<<"$ALL_EDIT_PATHS" grep -qE "$TEST_FILE_PATTERN"; then
      TEST_SYNC_HIT=1
    fi
  fi
fi

# /compact で最初の注意が文脈から落ちても出し直さない（印は session_id 単位。state の置き場は lib/incremental-scan.sh と同じ）。
if [ -n "$CODE_EDITED" ] && [[ "$SESSION_ID" =~ ^[A-Za-z0-9-]+$ ]]; then
  REMINDER_MARKER="${INCREMENTAL_SCAN_STATE_DIR}/testing-guard-check.${SESSION_ID}.reminder-shown"
  if [ -f "$REMINDER_MARKER" ]; then
    CODE_EDITED=""
  else
    mkdir -p "$INCREMENTAL_SCAN_STATE_DIR" 2>/dev/null
    : > "$REMINDER_MARKER" 2>/dev/null
  fi
fi

HOOK_SYNC_HIT=""
if [ -n "$ALL_EDIT_PATHS" ] && <<<"$ALL_EDIT_PATHS" grep -qE "$HOOK_FILE_PATTERN"; then
  if ! <<<"$ALL_EDIT_PATHS" grep -qE "$SHELL_TEST_PATTERN"; then
    HOOK_SYNC_HIT=1
  fi
fi

# --- 検出5: ソースを最後に変更したあとにテストを走らせたか・0件で終わっていないか ---
# テストを走らせるコマンドの見分けは、よく使うランナーの名前で行う（プロジェクトごとの設定は持たない）。
# 終了コードが0でない実行も is_error になるが、テストは走っているので数える。数えないのは拒否・中断（内容が "Exit code" で始まらないもの）だけ。
TEST_RUN_PATTERN='gradlew[^"]*[ :](test|build|check)([^A-Za-z0-9_-]|$)|(^|[^A-Za-z0-9_-])(mvnw?|gradle) [^"]*(test|verify|build|check)([^A-Za-z0-9_-]|$)|(npm|pnpm|yarn|bun)( run)? test|(^|[^A-Za-z0-9_-])(pytest|vitest|jest|bats|rspec|phpunit)([^A-Za-z0-9_-]|$)|python[0-9.]* (-I )?-m (pytest|unittest)|python[0-9.]* [^"]*(test_[A-Za-z0-9_]*|[A-Za-z0-9_]*_test)\.py|playwright test|(^|[^A-Za-z0-9_-])node --test|(^|[^A-Za-z0-9_-])(go|cargo|flutter|dart|dotnet|deno) test|(^|[^A-Za-z0-9_-])make (test|check)|bash [^"]*(test|tests)[A-Za-z0-9_.-]*\.sh'
TEST_RUN_PATTERN_AWK=$(printf '%s' "$TEST_RUN_PATTERN" | sed 's/\\/\\\\/g')
EXIT_CODE_IDS_FILE=$(mktemp)
trap 'rm -f "$NEW_LINES_FILE" "$DENIED_IDS_FILE" "$EXIT_CODE_IDS_FILE"' EXIT
{
  LC_ALL=C grep -oE '"content"[[:space:]]*:[[:space:]]*"Exit code [0-9]+([^"\\]|\\.)*"[[:space:]]*,[[:space:]]*"is_error"[[:space:]]*:[[:space:]]*true[[:space:]]*,[[:space:]]*"tool_use_id"[[:space:]]*:[[:space:]]*"[^"]*"' "$TRANSCRIPT_PATH" 2>/dev/null \
    | sed -E 's/.*"tool_use_id"[[:space:]]*:[[:space:]]*"([^"]*)".*/\1/'
  LC_ALL=C grep -oE '"tool_use_id"[[:space:]]*:[[:space:]]*"[^"]*"[[:space:]]*,[[:space:]]*"type"[[:space:]]*:[[:space:]]*"tool_result"[[:space:]]*,[[:space:]]*"content"[[:space:]]*:[[:space:]]*"Exit code [0-9]' "$TRANSCRIPT_PATH" 2>/dev/null \
    | sed -E 's/^"tool_use_id"[[:space:]]*:[[:space:]]*"([^"]*)".*/\1/'
  printf '__no_exit_code_tool_use__\n'
} | sort -u > "$EXIT_CODE_IDS_FILE"

# 1行に1件、変更（E <パス>）とテストの実行（T <tool_use_id>）を transcript の順に並べる
EDIT_RUN_EVENTS=$(LC_ALL=C awk -v run_pat="$TEST_RUN_PATTERN_AWK" '
  FILENAME == ARGV[1] { denied[$0] = 1; next }
  FILENAME == ARGV[2] { exited[$0] = 1; next }
  /"type"[[:space:]]*:[[:space:]]*"assistant"/ {
    line = $0
    while (match(line, /"name"[[:space:]]*:[[:space:]]*"(Edit|Write|MultiEdit|Bash)"/)) {
      tool = substr(line, RSTART, RLENGTH)
      head = substr(line, 1, RSTART - 1)
      rest = substr(line, RSTART + RLENGTH)
      tid = ""
      if (match(head, /"id"[[:space:]]*:[[:space:]]*"[^"]*"[^"]*$/)) {
        tid = substr(head, RSTART, RLENGTH)
        sub(/^"id"[[:space:]]*:[[:space:]]*"/, "", tid)
        sub(/".*$/, "", tid)
      }
      if (tool ~ /"Bash"/) {
        if (tid != "" && (tid in denied) && !(tid in exited)) { line = rest; continue }
        if (match(rest, /"command"[[:space:]]*:[[:space:]]*"([^"\\]|\\.)*"/)) {
          cmd = substr(rest, RSTART, RLENGTH)
          if (cmd ~ run_pat) print "T " tid
        }
      } else {
        if (tid != "" && (tid in denied)) { line = rest; continue }
        if (match(rest, /"file_path"[[:space:]]*:[[:space:]]*"([^"\\]|\\.)*"/)) {
          fp = substr(rest, RSTART, RLENGTH)
          sub(/^"file_path"[[:space:]]*:[[:space:]]*"/, "", fp)
          sub(/"$/, "", fp)
          print "E " fp
        }
      }
      line = rest
    }
  }
' "$DENIED_IDS_FILE" "$EXIT_CODE_IDS_FILE" "$TRANSCRIPT_PATH" 2>/dev/null)

TEST_RUN_HIT=""
ZERO_RUN_HIT=""
LAST_CODE_EDIT=0
LAST_TEST_RUN=0
RUN_IDS=""
EVENT_NO=0
while IFS= read -r ev; do
  [ -z "$ev" ] && continue
  EVENT_NO=$((EVENT_NO + 1))
  case "$ev" in
    "E "*)
      fp="${ev#E }"
      <<<"$fp" grep -qE "$CODE_FILE_PATTERN" && is_path_in_git_repo "$fp" && LAST_CODE_EDIT=$EVENT_NO
      ;;
    "T "*)
      LAST_TEST_RUN=$EVENT_NO
      RUN_IDS="${RUN_IDS}${ev#T }
"
      ;;
  esac
done <<< "$EDIT_RUN_EVENTS"
[ "$LAST_CODE_EDIT" -gt "$LAST_TEST_RUN" ] && TEST_RUN_HIT=1

# 走らせたテストの結果に「0件だった」の決まり文句があるか（pytest・jest・vitest。Gradle の UP-TO-DATE は出力の形を実測していないので見ない）
ZERO_RUN_PATTERN='no tests ran|collected 0 items|No tests found|No test files found'
while IFS= read -r rid; do
  [ -z "$rid" ] && continue
  case "$rid" in *[!A-Za-z0-9_-]*) continue ;; esac
  if LC_ALL=C grep -qE "\"content\"[[:space:]]*:[[:space:]]*\"([^\"\\\\]|\\\\.)*(${ZERO_RUN_PATTERN})([^\"\\\\]|\\\\.)*\"[^{}]*\"tool_use_id\"[[:space:]]*:[[:space:]]*\"${rid}\"|\"tool_use_id\"[[:space:]]*:[[:space:]]*\"${rid}\"[[:space:]]*,[[:space:]]*\"type\"[[:space:]]*:[[:space:]]*\"tool_result\"[[:space:]]*,[[:space:]]*\"content\"[[:space:]]*:[[:space:]]*\"([^\"\\\\]|\\\\.)*(${ZERO_RUN_PATTERN})" "$TRANSCRIPT_PATH" 2>/dev/null; then
    ZERO_RUN_HIT=1
    break
  fi
done <<< "$RUN_IDS"

{ [ -z "$HITS" ] && [ -z "$WAIT_HITS" ] && [ -z "$TEST_SYNC_HIT" ] && [ -z "$CODE_EDITED" ] && [ -z "$HOOK_SYNC_HIT" ] && [ -z "$TEST_RUN_HIT" ] && [ -z "$ZERO_RUN_HIT" ]; } && exit 0

REASON=""
if [ -n "$HITS" ]; then
  REASON="${REASON}テストファイルに skip/Disabled 相当のマーカーが新規追加されています。無効化はユーザー承認を得てから行ってください。
"
fi
if [ -n "$WAIT_HITS" ]; then
  REASON="${REASON}テストファイルに固定時間の待ち（sleep・waitForTimeout）か再実行の設定が新規追加されています。不安定なテストをこれで通さず、画面・データの状態を待つ形にするか原因を直してください。タイムアウトそのものを確かめるなど待ちが要るなら、その理由を完了報告に書いてください（dev-testing スキルの test-layers.md「テスト層の役割分担」）。
"
fi
if [ -n "$TEST_SYNC_HIT" ]; then
  REASON="${REASON}ソースコードが変更されましたが、テストファイルの変更がありません。振る舞いを変えたならテストを足し、足さないなら理由を完了報告に書いてください（詳細: dev-testing スキル）。
"
fi
if [ -n "$HOOK_SYNC_HIT" ]; then
  REASON="${REASON}hook スクリプトが変更されましたが、シェル側テストの変更がありません。そのリポジトリ自身の検証手段（hooks/tests/ 等）に追随させてください。検証手段が無い場合は、その事実を完了報告に明記してください。
"
fi
if [ -n "$TEST_RUN_HIT" ]; then
  REASON="${REASON}ソースを最後に変更したあと、テストを走らせたコマンドがありません。完了と報告する前に、変更した範囲のテストを走らせ、走った件数と結果を示してください。走らせられない（環境が無い・時間がかかりすぎる）なら、その理由と、未検証であることを報告に書いてください。
"
fi
if [ -n "$ZERO_RUN_HIT" ]; then
  REASON="${REASON}テストのコマンドが0件の実行で終わっています（no tests ran・No tests found など）。0件の緑は何も確かめていません。対象の指定（パス・-k・フィルタ）を見直し、想定した件数が走ったことを確かめてください。
"
fi
if [ -n "$CODE_EDITED" ]; then
  REASON="${REASON}テスト変更時の注意: 承認なしのアサーション緩和・テスト削除・ハードコード等での無意味化は禁止。テスト失敗は無視せず調査・修正または報告してください。
"
fi
REASON="${REASON}（警告レベル。文脈上問題なければ無視可）"

# JSON 文字列としてエスケープして出力（jq 不要。code-smell-check.sh と同じパイプライン）:
# shellcheck source=lib/json-escape.sh
source "${HOME:-$USERPROFILE}/.claude/hooks/lib/json-escape.sh"
ESC=$(json_escape_multiline "$REASON")
printf '{"hookSpecificOutput":{"hookEventName":"Stop","additionalContext":"%s"}}' "$ESC"
exit 0
