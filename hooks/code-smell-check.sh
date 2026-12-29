#!/bin/bash
# Stop hook（グローバル）: セッション内で編集されたファイルをネイティブ静的解析器にかけ、
# code smell を検出したら Claude へ指摘を渡して自己修正させる（助言型・warn レベル）。
#
# 全プロジェクト共通の一般ルールをグローバル既定として適用する。
# プロジェクトが .claude/hooks/code-smell/<lang>/ に独自設定を持つ場合はそちらを優先する。
#
# 設計:
# - 編集ファイルのみ対象（全体スキャンを避けレイテンシ抑制）
# - transcript は前回スキャンした行以降の新規分のみを対象にする（lib/incremental-scan.sh。指摘済みのファイルを無関係な後続ターンで再検出しないため）
# - 編集ファイルのうち、現在 git 上の変更が残っているものだけを対象にする（is_path_changed_in_git。元に戻した・コミット済みのものを除く）
# - 解析器が未インストール／設定が無い言語は無音スキップ（Stop を壊さない fail-safe）
# - stop_hook_active:true のときは即終了（無限ループ防止）
# - 検出時のみ {"hookSpecificOutput":{"hookEventName":"Stop","additionalContext":...}} を stdout に出して exit 0
#   （助言型なので decision:block は使わない。block は hook エラーとして表示される。additionalContext でもターンは続き、同じターンのうちに指摘へ対応する）
#
# 対象言語: Java / Go / Python / JS・TS（必要ツール: pmd(7.x) / golangci-lint(v2) / gosec / ruff / oxlint / semgrep。無い言語はスキップ）
# package.json: 依存バージョンの固定漏れ検出（必要ツール: npm-package-json-lint。engines.node は自前チェックのためツール不要）
# Dart はグローバル既定が効かない（dart analyze は --options 非対応で project の
# analysis_options.yaml を自動参照する）ため、プロジェクトの analysis_options.yaml へ設定する。
#
# 設定の優先順位（resolve_cfg）: プロジェクト .claude/hooks/code-smell/<lang>/ → グローバル既定 code-smell/<lang>/
#
# ルール追加方法:
#   Java   = code-smell/java/pmd-smell-ruleset.xml に PMD XPath ルールを追記
#            （PMD/XPathでは表現しにくい意味的パターン（テスト対象自体のモック化検出等）は
#            code-smell/java/semgrep-smell.yml に semgrep ルールを追記）
#   Go     = code-smell/go/.golangci.smell.yml の linters / forbidigo.forbid に追記
#            （セキュリティ系は golangci-lint 経由の gosec が一部ルール（例: G407）を
#            上流で強制除外しており使えないため gosec 単体を別途使用。ルールIDは
#            code-smell/go/gosec-smell.txt に1行1ID、またはカンマ区切りで追記
#            （改行区切りで追記しても壊れないよう INCLUDES 側で正規化している）
#   Python = code-smell/python/ruff-smell.toml の [lint] select に追記
#            （ruff で表せないもの（flake8-bandit(S) に無いセキュリティ系、コメントと
#            隣の呼び出しを組にする回避策の待ちの検出）は code-smell/python/semgrep-smell.yml に追記）
#   JS/TS  = code-smell/js/oxlint-smell.json の rules に ESLint ルール名を追記
#            （oxlint にはカスタムルール機構自体が無いため、セキュリティ系や回避策の待ちの
#            検出は code-smell/js/semgrep-smell.yml に semgrep ルールを追記）
#   package.json = code-smell/js/npmpackagejsonlintrc.json の rules に npm-package-json-lint ルール名を追記
#
# ルール除外・緩和方法（プロジェクトが特定ルールを無効化・緩和したい場合）:
#   1. 対象言語の設定ファイルを <CWD>/.claude/hooks/code-smell/<lang>/<同じファイル名> に
#      コピーする（CWD は Claude Code セッションの cwd。git のルートに正規化されないため、
#      モノレポ等で cwd がリポジトリルートと異なる場合はセッション実行時の cwd 側に置く。
#      resolve_cfg がこのプロジェクトローカル設定を優先するため、以後はコピー側が使われる。
#      除外対象によっては言語ごとに複数ファイル（例: Go の .golangci.smell.yml と
#      gosec-smell.txt）を同時にコピーする必要がある）
#   2. コピーしたファイルの中から、不要なルールを削除するか閾値を緩める
#      Java   = pmd-smell-ruleset.xml の該当 <rule>...</rule> ブロックを削除、
#               または reportLevel 等の <property> 閾値を緩める
#               （semgrep-smell.yml は該当 rule ブロックを削除）
#      Go     = .golangci.smell.yml の linters / forbidigo.forbid から該当項目を削除
#               （gosec 単体分は gosec-smell.txt から該当ルールIDを削除）
#      Python = ruff-smell.toml の [lint] select から該当コードを削除（または ignore に追加）
#               （semgrep-smell.yml は該当 rule ブロックを削除）
#      JS/TS  = oxlint-smell.json の rules から該当ルールを削除、または "off" に設定
#               （semgrep-smell.yml は該当 rule ブロックを削除）
#      package.json = npmpackagejsonlintrc.json の rules から該当ルールを削除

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
CWD=$(json_str cwd)
{ [ -z "$TRANSCRIPT_PATH" ] || [ ! -f "$TRANSCRIPT_PATH" ]; } && exit 0
[ -n "$CWD" ] || CWD=$(pwd)

SESSION_ID=$(json_str session_id)
# shellcheck source=lib/incremental-scan.sh
source "${HOME:-$USERPROFILE}/.claude/hooks/lib/incremental-scan.sh"
NEW_LINES_FILE=$(incremental_scan_extract_new_lines "$TRANSCRIPT_PATH" "$SESSION_ID" "code-smell-check")
trap 'rm -f "$NEW_LINES_FILE"' EXIT
TRANSCRIPT_PATH="$NEW_LINES_FILE"

# グローバル既定の設定ディレクトリ（このスクリプトと同階層の code-smell/）
RULE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/code-smell"

resolve_cfg() {
  local rel="$1"
  if [ -f "${CWD}/.claude/hooks/code-smell/${rel}" ]; then
    echo "${CWD}/.claude/hooks/code-smell/${rel}"
  elif [ -f "${RULE_DIR}/${rel}" ]; then
    echo "${RULE_DIR}/${rel}"
  fi
}

# transcript JSONL の新規分（前回このhookがスキャンした行以降）から編集ファイルを抽出（jq 不要の行スキャン）
# 構造: {"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"..."}}]}}
# assistant 行の tool_use（Edit/Write/MultiEdit）ごとに、その後方で最初に現れる file_path 値を取り出す。
# 本文テキストが同形式の文字列を含むと過剰抽出しうるが、後段の実在・CWD 配下チェックで実害を抑える。
# LC_ALL=C を付けるのは、UTF-8 のロケールでは Windows（MSYS）の gawk の [^"\\] が BMP の外の文字（絵文字）に一致せず、
# その文字を含む file_path を黙って取り出せないため。
EDITED_FILES=$(LC_ALL=C awk '
  /"type"[[:space:]]*:[[:space:]]*"assistant"/ {
    line = $0
    while (match(line, /"name"[[:space:]]*:[[:space:]]*"(Edit|Write|MultiEdit)"/)) {
      line = substr(line, RSTART + RLENGTH)
      if (!match(line, /"file_path"[[:space:]]*:[[:space:]]*"([^"\\]|\\.)*"/)) break
      fp = substr(line, RSTART, RLENGTH)
      line = substr(line, RSTART + RLENGTH)
      sub(/^"file_path"[[:space:]]*:[[:space:]]*"/, "", fp)
      sub(/"$/, "", fp)
      gsub(/\\"/, "\"", fp)
      gsub(/\\\\/, "\\\\", fp)
      print fp
    }
  }
' "$TRANSCRIPT_PATH" 2>/dev/null | sort -u)

[ -z "$EDITED_FILES" ] && exit 0

# 実在し、かつ CWD 配下、かつ git 管理下のファイルのみに絞り、言語別に振り分ける。resolve_cfg が CWD 基準なので CWD 配下を前提にし、
# CWD が scratchpad を指す瞬間に備えて対象ファイル自身の git 管理も判定する（is-under-root.sh）
# shellcheck source=lib/is-under-root.sh
source "${HOME:-$USERPROFILE}/.claude/hooks/lib/is-under-root.sh"
# この hook と同じ場所の lib から読む（worktree で直した版を、その worktree のテストが使うように）
# shellcheck source=lib/normalize-path.sh
source "${BASH_SOURCE[0]%/*}/lib/normalize-path.sh"
# CWD 配下かを文字列で見るので、CWD とファイルの両方を / 区切りにそろえる。Windows では C:\repo と C:\repo\x.py が届き、
# そのままでは "$CWD"/* に一致せず全ファイルが除外される
normalize_path_to CWD_NORM "$CWD"
declare -a JAVA_FILES=() GO_FILES=() PY_FILES=() JS_FILES=() PKG_FILES=() ALL_FILES=()
while IFS= read -r f; do
  [ -z "$f" ] && continue
  normalize_path_to f "$f"
  [ -f "$f" ] || continue
  case "$f" in
    "$CWD_NORM"/*) ;;
    *) continue ;;
  esac
  is_path_in_git_repo "$f" || continue
  # 元に戻した・コミット済みで git 上の変更が残っていないファイルは対象外にする
  is_path_changed_in_git "$f" || continue
  # 全言語共通チェック（UTF-8/LF規約等）向けに、拡張子を問わずここを通過した全ファイルを保持する
  ALL_FILES+=("$f")
  case "$f" in
    *.java)                    JAVA_FILES+=("$f") ;;
    *.go)                      GO_FILES+=("$f") ;;
    *.py)                      PY_FILES+=("$f") ;;
    *.js|*.jsx|*.ts|*.tsx|*.mts|*.cts|*.mjs|*.cjs) JS_FILES+=("$f") ;;
    */package.json)            PKG_FILES+=("$f") ;;
  esac
done <<< "$EDITED_FILES"

FINDINGS=""
append_finding() {
  local label="$1" out="$2"
  [ -z "$out" ] && return
  FINDINGS+="
### ${label}
${out}
"
}

# --- Java: PMD カスタム ruleset ---
if [ ${#JAVA_FILES[@]} -gt 0 ] && command -v pmd &>/dev/null; then
  CFG=$(resolve_cfg "java/pmd-smell-ruleset.xml")
  if [ -n "$CFG" ]; then
    OUT=$(pmd check -R "$CFG" -f text -d "${JAVA_FILES[@]}" 2>/dev/null)
    append_finding "Java (PMD)" "$OUT"
  fi
fi

# --- Java: NOPMD 抑制コメントの無断追加検出 ---
# PMD の NOPMD マーカーは対象行の全違反を抑制するため、PMD の XPath では NOPMD 自身を検出できない。PMD を経由せず grep で直接検出する（pmd 未インストールでも動作）。
# 既存の承認済み NOPMD を毎回検出しないよう、git diff の追加行（+ 行）に限定する。
if [ ${#JAVA_FILES[@]} -gt 0 ] && git -C "$CWD" rev-parse --is-inside-work-tree &>/dev/null; then
  NOPMD_OUT=""
  for f in "${JAVA_FILES[@]}"; do
    while IFS= read -r content; do
      [ -z "$content" ] && continue
      NOPMD_OUT+="${f}: ${content#+}
"
    done < <(git -C "$CWD" diff --unified=0 -- "$f" 2>/dev/null | grep -E '^\+[^+]' | grep -E '//[[:space:]]*NOPMD')
  done
  append_finding "Java (NOPMD 抑制コメントの無断追加)" "$NOPMD_OUT"
fi

# --- Java: semgrep（PMD/XPathでは表現しにくいルール用） ---
if [ ${#JAVA_FILES[@]} -gt 0 ] && command -v semgrep &>/dev/null; then
  CFG=$(resolve_cfg "java/semgrep-smell.yml")
  if [ -n "$CFG" ]; then
    OUT=$(semgrep --config "$CFG" --emacs --no-git-ignore --quiet "${JAVA_FILES[@]}" 2>/dev/null)
    append_finding "Java (semgrep)" "$OUT"
  fi
fi

# --- Go: golangci-lint ---
if [ ${#GO_FILES[@]} -gt 0 ] && command -v golangci-lint &>/dev/null; then
  CFG=$(resolve_cfg "go/.golangci.smell.yml")
  if [ -n "$CFG" ]; then
    OUT=$(cd "$CWD" && golangci-lint run --config "$CFG" "${GO_FILES[@]}" 2>/dev/null)
    # golangci-lint は検出0件でも "0 issues." を stdout に出すので、no-op 出力は空扱いにする
    [ "$OUT" = "0 issues." ] && OUT=""
    append_finding "Go (golangci-lint)" "$OUT"
  fi
fi

# --- Go: gosec（単体バイナリ） ---
# golangci-lint 経由の gosec は G407 等が上流で強制除外されるため単体バイナリを呼ぶ。gosec はパッケージ（ディレクトリ）単位でしか解析できないので、
# 編集ファイルのディレクトリ単位で実行し、出力を編集ファイルのパスで絞り込む。
if [ ${#GO_FILES[@]} -gt 0 ] && command -v gosec &>/dev/null; then
  CFG=$(resolve_cfg "go/gosec-smell.txt")
  if [ -n "$CFG" ]; then
    # 改行区切り・カンマ区切りのどちらで追記されても gosec -include の書式（カンマ区切り1行）に正規化する
    # （改行を素朴に除去すると "G407\nG408" が "G407G408" に連結され検出が全滅する）
    INCLUDES=$(tr '\n' ',' < "$CFG" | tr -d '[:space:]' | sed -E 's/,+/,/g; s/^,//; s/,$//')
    GOSEC_OUT=""
    while IFS= read -r d; do
      [ -z "$d" ] && continue
      RAW=$(cd "$CWD" && gosec -include="$INCLUDES" -quiet -color=false "$d" 2>/dev/null)
      [ -z "$RAW" ] && continue
      for f in "${GO_FILES[@]}"; do
        # 違反箇所がファイル最終行だと -A4 が1行超過して次条件（Autofix: 見出し）を巻き込むため、その行だけ除外する
        MATCH=$(printf '%s\n' "$RAW" | grep -F -A4 "[${f}:" | grep -v -E '^Autofix:[[:space:]]*$')
        [ -n "$MATCH" ] && GOSEC_OUT+="${MATCH}
"
      done
    done < <(for f in "${GO_FILES[@]}"; do dirname "$f"; done | sort -u)
    append_finding "Go (gosec)" "$GOSEC_OUT"
  fi
fi

# --- Python: ruff ---
if [ ${#PY_FILES[@]} -gt 0 ] && command -v ruff &>/dev/null; then
  CFG=$(resolve_cfg "python/ruff-smell.toml")
  if [ -n "$CFG" ]; then
    # cd が必要: ruff は per-file-ignores のパターンを CWD で前置して絶対化するため、CWD が対象の祖先でないとパスで絞った除外が黙って無効になる。
    OUT=$(cd "$CWD" && ruff check --config "$CFG" --quiet "${PY_FILES[@]}" 2>/dev/null)
    append_finding "Python (ruff)" "$OUT"
  fi
fi

# --- Python: semgrep（暗号関連と回避策の待ち。ruff/flake8-bandit では表せないため） ---
if [ ${#PY_FILES[@]} -gt 0 ] && command -v semgrep &>/dev/null; then
  CFG=$(resolve_cfg "python/semgrep-smell.yml")
  if [ -n "$CFG" ]; then
    OUT=$(semgrep --config "$CFG" --emacs --no-git-ignore --quiet "${PY_FILES[@]}" 2>/dev/null)
    append_finding "Python (semgrep)" "$OUT"
  fi
fi

# --- JS/TS: oxlint ---
if [ ${#JS_FILES[@]} -gt 0 ] && command -v oxlint &>/dev/null; then
  CFG=$(resolve_cfg "js/oxlint-smell.json")
  if [ -n "$CFG" ]; then
    OUT=$(oxlint --config "$CFG" "${JS_FILES[@]}" 2>/dev/null)
    append_finding "JS/TS (oxlint)" "$OUT"
  fi
fi

# --- JS/TS: semgrep（暗号関連と回避策の待ち。oxlint にはカスタムルール機構自体が無いため） ---
if [ ${#JS_FILES[@]} -gt 0 ] && command -v semgrep &>/dev/null; then
  CFG=$(resolve_cfg "js/semgrep-smell.yml")
  if [ -n "$CFG" ]; then
    OUT=$(semgrep --config "$CFG" --emacs --no-git-ignore --quiet "${JS_FILES[@]}" 2>/dev/null)
    append_finding "JS/TS (semgrep)" "$OUT"
  fi
fi

# --- package.json: npm-package-json-lint（依存バージョン固定） + engines.node 自前チェック ---
if [ ${#PKG_FILES[@]} -gt 0 ]; then
  if command -v npmPkgJsonLint &>/dev/null; then
    CFG=$(resolve_cfg "js/npmpackagejsonlintrc.json")
    if [ -n "$CFG" ]; then
      OUT=$(npmPkgJsonLint -c "$CFG" "${PKG_FILES[@]}" 2>/dev/null)
      append_finding "package.json (npm-package-json-lint)" "$OUT"
    fi
  fi
  ENGINE_OUT=""
  for f in "${PKG_FILES[@]}"; do
    # engines は複数行に整形されることが多く、grep は行単位マッチのため改行をスペース化してから抽出する
    FLAT=$(tr '\n' ' ' < "$f")
    ENGINES_BLOCK=$(printf '%s' "$FLAT" | grep -oE '"engines"[[:space:]]*:[[:space:]]*\{[^}]*\}')
    NODE_RANGE=$(printf '%s' "$ENGINES_BLOCK" | grep -oE '"node"[[:space:]]*:[[:space:]]*"[^"]*"' | sed -E 's/.*"([^"]*)"$/\1/')
    if [ -n "$NODE_RANGE" ] && ! <<<"$NODE_RANGE" grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$'; then
      ENGINE_OUT+="${f}: engines.node が絶対バージョンではありません（現在値: \"${NODE_RANGE}\"）
"
    fi
  done
  append_finding "package.json (engines.node)" "$ENGINE_OUT"
fi

# --- 全言語共通: UTF-8/LF規約 ---
# UTF-8検証は python を使う（macOS(BSD) の iconv は正当な UTF-8 でも exit 1 になり、BSD grep は不正バイトを検出できない）。
# コマンド名は python3 → python の順で解決し、Windows の Microsoft Store スタブは command -v で弁別できないため -c pass を実行して動作確認する。
# どちらも使えなければ UTF-8 検証を無音スキップする（fail-safe）。
# CR 検出は grep -U に依存せず awk を使う（GNU/BSD・Git Bash で扱いが異なる）。LC_ALL=C を付けるのは、
# 不正 UTF-8 を含むファイルで macOS awk が異常終了し CRLF 検出まで漏れるのを防ぐため。
ENCODING_OUT=""
# bash 4.4 未満（macOS の 3.2 等）は set -u 下の空配列展開が unbound variable になるため、要素数ガードで囲む
if [ ${#ALL_FILES[@]} -gt 0 ]; then
  PYTHON_BIN=""
  for cand in python3 python; do
    if command -v "$cand" &>/dev/null && "$cand" -c "pass" &>/dev/null; then
      PYTHON_BIN="$cand"
      break
    fi
  done
  for f in "${ALL_FILES[@]}"; do
    [ -z "$f" ] && continue
    if [ -n "$PYTHON_BIN" ] && \
       ! "$PYTHON_BIN" -c "import io, sys; io.open(sys.argv[1], encoding='utf-8').read()" "$f" >/dev/null 2>&1; then
      ENCODING_OUT+="${f}: UTF-8として不正なバイト列を含む
"
    fi
    # Git Bash の awk・grep はテキストモードで読み、\r を落とすので CRLF を見逃す。tr はバイトのまま数える
    if [ "$(LC_ALL=C tr -cd '\r' < "$f" 2>/dev/null | head -c 1 | wc -c)" -gt 0 ]; then
      ENCODING_OUT+="${f}: CRLF改行を含む（LFに統一する）
"
    fi
  done
fi
append_finding "全言語共通 (UTF-8/LF規約)" "$ENCODING_OUT"

# Dart はプロジェクトの analysis_options.yaml に設定する（グローバル既定では扱わない）。

[ -z "$(echo "$FINDINGS" | tr -d '[:space:]')" ] && exit 0

REASON="編集ファイルから code smell を検出しました（警告レベル。文脈上問題なければ無視可）:
${FINDINGS}
修正すべきか意図的かを判断して対応してください。対応は今回変更した行に限定し、既存警告（inherited）は直さず要否をユーザーに確認、同種多数は種類ごとにまとめて方針を提示してください。"

# shellcheck source=lib/json-escape.sh
source "${HOME:-$USERPROFILE}/.claude/hooks/lib/json-escape.sh"
ESC=$(json_escape_multiline "$REASON")
printf '{"hookSpecificOutput":{"hookEventName":"Stop","additionalContext":"%s"}}' "$ESC"
exit 0
