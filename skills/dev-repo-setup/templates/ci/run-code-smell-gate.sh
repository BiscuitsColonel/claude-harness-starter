#!/bin/bash
# 決定論的 code smell 検出（CI では助言型・非ブロッキングに使う）。
# 変更ファイルにプロジェクト pin の ruleset（.claude/hooks/code-smell/<lang>/）を適用し、
# 検出があれば内容を標準出力へ出し exit 1 を返す。CI（code-smell-gate.yml）はこの出力を
# PR コメントへ転記するだけでジョブは正常終了させる。ローカル実行では exit code をそのまま使える。
# package.json は依存バージョンの固定漏れ（npm-package-json-lint）と engines.node の緩い指定（自前チェック）も検証する。
#
# 使い方: run-code-smell-gate.sh <BASE_REF>                                    # ローカル実行
#         run-code-smell-gate.sh --files-from <一覧ファイル> [--patch <差分>]   # CI
#   BASE_REF:     差分の基準（例: origin/main、PR の base SHA）。git diff で変更ファイルを求める。
#   --files-from: 1行1パスの変更ファイル一覧。CI では GitHub の PR files API から生成して渡す
#                 （git 履歴を必要としないため checkout を fetch-depth: 1 にできる）。
#   --patch:      PR の unified diff。追加行だけを対象にする検査（NOPMD の無断追加）で使う。
#                 CI は履歴を持たない（fetch-depth: 1）ため git diff が取れず、これを渡さないと
#                 その検査は行われない。ローカル実行では BASE_REF から git diff で求める。
#
# 解析器（pmd / golangci-lint / gosec / ruff / oxlint / semgrep / dart / shellcheck）は CI 側で導入済みであること。
# 変更ファイルがある言語で解析器が無い場合は検証不能として扱う。pmd・golangci-lint・ruff・
# oxlint・dart・shellcheck と Python/JS の semgrep はエラー終了し、Java の semgrep と gosec は
# 報告に留めて続行する（前方にあるため打ち切ると後続の全検査が消えるため）。
# いずれも CI では PR コメントで報告され、ジョブ自体は正常終了する。

set -uo pipefail

# 変更ファイルの取得元は2通り。CI は --files-from（GitHub の PR files API 由来の一覧）を使う。
# git 履歴を使わないため checkout は fetch-depth: 1 で足りる（fetch-depth: 0 は巨大リポジトリで
# runner のディスクを使い切る。巨大なリポジトリで `No space left on device` を実測）。
# ローカル実行では従来どおり BASE_REF から git diff で求める。
BASE_REF="origin/main"
FILES_FROM=""
PATCH_FILE=""
if [ "${1:-}" = "--files-from" ]; then
  FILES_FROM="${2:-}"
  [ -n "$FILES_FROM" ] || { echo "--files-from にファイルパスが必要です" >&2; exit 2; }
  [ -f "$FILES_FROM" ] || { echo "変更ファイル一覧が見つかりません: ${FILES_FROM}" >&2; exit 2; }
  if [ "${3:-}" = "--patch" ]; then
    PATCH_FILE="${4:-}"
    [ -n "$PATCH_FILE" ] || { echo "--patch にファイルパスが必要です" >&2; exit 2; }
    [ -f "$PATCH_FILE" ] || { echo "差分が見つかりません: ${PATCH_FILE}" >&2; exit 2; }
  fi
else
  BASE_REF="${1:-origin/main}"
fi

ROOT=$(git rev-parse --show-toplevel)
RULE_DIR="${ROOT}/.claude/hooks/code-smell"

# 変更ファイル一覧を一時ファイルへ集約する（取得元による分岐を while-read の外に出すため）。
CHANGED_LIST=$(mktemp)
GOSEC_ERR=$(mktemp)
trap 'rm -f "$CHANGED_LIST" "$GOSEC_ERR"' EXIT
if [ -n "$FILES_FROM" ]; then
  cat "$FILES_FROM" > "$CHANGED_LIST"
else
  # 削除は除外（--diff-filter=ACMR）。3ドットは共通祖先からの差分。
  git diff --name-only --diff-filter=ACMR "${BASE_REF}...HEAD" 2>/dev/null > "$CHANGED_LIST"
fi

# 変更ファイル（追加/変更/リネーム、削除は除外）。bash 3.2 互換のため while-read で取得。
declare -a JAVA=() GO=() PY=() JS=() DART=() PKG=() SH=() ALL=()
CHANGED_COUNT=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  CHANGED_COUNT=$((CHANGED_COUNT + 1))
  [ -f "${ROOT}/${f}" ] || continue
  ALL+=("${ROOT}/${f}")
  case "$f" in
    *.java) JAVA+=("${ROOT}/${f}") ;;
    *.go)   GO+=("${ROOT}/${f}") ;;
    *.py)   PY+=("${ROOT}/${f}") ;;
    *.js|*.jsx|*.ts|*.tsx|*.mts|*.cts|*.mjs|*.cjs) JS+=("${ROOT}/${f}") ;;
    *.dart) DART+=("${ROOT}/${f}") ;;
    package.json|*/package.json) PKG+=("${ROOT}/${f}") ;;
    *.sh)   SH+=("${ROOT}/${f}") ;;
  esac
done < "$CHANGED_LIST"
[ "$CHANGED_COUNT" -eq 0 ] && { echo "変更ファイルなし。ゲートをスキップします。"; exit 0; }

FAIL=0
# 本文が空のまま見出しだけ出ると「何が問題か分からないセクション」になる。
# 解析器が設定不正等で非ゼロを返し、stderr を捨てているために本文が空になる場合がある。
report() {
  echo ""; echo "===== $1 ====="
  if [ -n "$2" ]; then echo "$2"
  else echo "(出力がありません。解析器がエラーを返した可能性があります)"; fi
}

# 各解析器は「検出なし=exit 0 / 検出あり=非ゼロ」。exit code で判定する。

# --- Java: PMD（違反時 exit 4） ---
if [ ${#JAVA[@]} -gt 0 ] && [ -f "${RULE_DIR}/java/pmd-smell-ruleset.xml" ]; then
  if ! command -v pmd &>/dev/null; then
    echo "ERROR: .java の変更があるが pmd が未導入のため検証できません。"; exit 1
  fi
  OUT=$(pmd check -R "${RULE_DIR}/java/pmd-smell-ruleset.xml" -f text -d "${JAVA[@]}" 2>/dev/null); RC=$?
  if [ "$RC" -ne 0 ]; then report "Java (PMD)" "$OUT"; FAIL=1; fi
fi

# --- Java: NOPMD 抑制コメントの無断追加検出 ---
# NOPMD マーカーは対象行の全違反を抑制する仕様のため、PMD の XPath ルールでは NOPMD 自身を
# 検出できない（その行の警告が NOPMD で抑制され自己矛盾する）。PMD を経由せず grep で直接見る。
# 既存の（承認済みの）NOPMD まで毎回挙げても意味がないので、追加行だけを対象にする。
if [ ${#JAVA[@]} -gt 0 ]; then
  NOPMD_OUT=""
  if [ -n "$PATCH_FILE" ]; then
    # 区切りは ">>>FILE "（workflow 側が付ける）。unified diff の本文行は必ず
    # `+` `-` 空白 `@` `\` のいずれかで始まるのでこの文字列には到達しない。
    # `+++ b/<path>` を区切りにすると、行頭が `++ ` の正当な追加行（`++ counter;`）が
    # 区切りと誤認され、以降の検出が実在しないパスへ帰属する。
    # パスは substr で切り出す（$2 だと空白を含むパスが途中で切れる）。
    # 対象は .java だけに絞る。絞らないと NOPMD の運用を説明した Markdown まで拾う。
    NOPMD_OUT=$(awk -v root="${ROOT}/" '
      index($0, ">>>FILE ") == 1    { path = substr($0, 9);  next }
      index($0, ">>>OMITTED ") == 1 { path = "";             next }
      path ~ /\.java$/ && /^\+[^+]/ && /\/\/[[:space:]]*NOPMD/ {
        print root path ": " substr($0, 2)
      }
    ' "$PATCH_FILE")
    # 差分が大きい・バイナリのファイルは patch が返らない。「NOPMD が無い」と
    # 「NOPMD を見ていない」を区別できるよう、未検査の .java を明示する。
    OMITTED=$(awk '
      index($0, ">>>OMITTED ") == 1 {
        f = substr($0, 12); if (f ~ /\.java$/) print "  " f
      }' "$PATCH_FILE")
    if [ -n "$OMITTED" ]; then
      NOPMD_OUT+="差分が返らなかったため未検査:
${OMITTED}
"
    fi
    # workflow とスクリプトの世代がずれるとマーカーが一致せず、検出が黙って0件になる。
    if [ -s "$PATCH_FILE" ] && ! grep -qE '^>>>(FILE|OMITTED) ' "$PATCH_FILE"; then
      NOPMD_OUT+="差分の形式を解釈できませんでした（NOPMD は未検査）
"
    fi
  elif [ -z "$FILES_FROM" ] && git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    for f in "${JAVA[@]}"; do
      while IFS= read -r line; do
        [ -n "$line" ] || continue
        NOPMD_OUT+="${f}: ${line#+}
"
      done < <(git -C "$ROOT" diff --unified=0 "${BASE_REF}...HEAD" -- "$f" 2>/dev/null \
               | grep -E '^\+[^+]' | grep -E '//[[:space:]]*NOPMD')
    done
  fi
  if [ -n "$NOPMD_OUT" ]; then
    report "Java (NOPMD 抑制コメントの無断追加)" "$NOPMD_OUT"; FAIL=1
  fi
fi

# --- Java: semgrep（PMD/XPath では表現しにくいルール用） ---
# --error を付けない場合 semgrep は検出があっても exit 0 を返すため、RC ベースの判定には必須。
if [ ${#JAVA[@]} -gt 0 ] && [ -f "${RULE_DIR}/java/semgrep-smell.yml" ]; then
  # 既存ブロックは未導入を exit 1 で扱うが、このブロックはスクリプトの前方にあるため
  # 同じことをすると後続の全検査（Go・Python・JS・Dart・UTF-8/LF）が丸ごと消える。
  # semgrep の無いローカル実行で PMD 以降が全滅したため、報告に留めて続行する。
  if command -v semgrep &>/dev/null; then
    OUT=$(semgrep --config "${RULE_DIR}/java/semgrep-smell.yml" --error --emacs --no-git-ignore --quiet "${JAVA[@]}" 2>/dev/null); RC=$?
    if [ "$RC" -ne 0 ]; then report "Java (semgrep)" "$OUT"; FAIL=1; fi
  else
    report "Java (semgrep)" "semgrep が未導入のため検証できませんでした。"; FAIL=1
  fi
fi

# --- Go: golangci-lint ---
if [ ${#GO[@]} -gt 0 ] && [ -f "${RULE_DIR}/go/.golangci.smell.yml" ]; then
  if ! command -v golangci-lint &>/dev/null; then
    echo "ERROR: .go の変更があるが golangci-lint が未導入のため検証できません。"; exit 1
  fi
  OUT=$(cd "$ROOT" && golangci-lint run --config "${RULE_DIR}/go/.golangci.smell.yml" "${GO[@]}" 2>/dev/null); RC=$?
  if [ "$RC" -ne 0 ]; then report "Go (golangci-lint)" "$OUT"; FAIL=1; fi
fi

# --- Go: gosec（単体バイナリ） ---
# golangci-lint 経由の gosec は G407（固定IV/nonce検出）が上流で強制除外されておりユーザー側で
# 有効化できないため、単体バイナリを別途呼び出す。gosec はファイル単位ではなくパッケージ
# （ディレクトリ）単位でしか解析できないので、変更ファイルが属するディレクトリ単位で実行し、
# 出力を変更ファイルのパスで絞って無関係な既存ファイルの指摘を除外する。
if [ ${#GO[@]} -gt 0 ] && [ -f "${RULE_DIR}/go/gosec-smell.txt" ]; then
  # 未導入で打ち切らない理由は Java semgrep と同じ（後続の検査が丸ごと消えるため）。
  if ! command -v gosec &>/dev/null; then
    report "Go (gosec)" "gosec が未導入のため検証できませんでした。"; FAIL=1
  else
  # 改行区切り・カンマ区切りのどちらで追記されても gosec -include の書式（カンマ区切り1行）へ
  # 正規化する。改行を素朴に除去すると "G407\nG408" が "G407G408" に連結され、不正なルールID
  # として扱われて検出が全滅する。
  INCLUDES=$(tr '\n' ',' < "${RULE_DIR}/go/gosec-smell.txt" | tr -d '[:space:]' \
             | sed -E 's/,+/,/g; s/^,//; s/,$//')
  GOSEC_OUT=""
  # -include= が空だと「絞り込みなし」と解釈され、pin していない全ルールが走る。
  if [ -z "$INCLUDES" ]; then
    GOSEC_OUT="gosec-smell.txt にルールIDがありません（検査していません）
"
  fi
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    [ -n "$INCLUDES" ] || break
    # -quiet を付けると、型検査に失敗して解析できなかった場合も rc=0・出力0バイトになり、
    # 「きれい」と区別が付かなくなる（実測）。stderr を見て解析不能を検出する。
    RAW=$(cd "$ROOT" && gosec -include="$INCLUDES" -color=false "$d" 2>"$GOSEC_ERR")
    if grep -qE 'Error building the SSA representation|type errors|could not import' \
         "$GOSEC_ERR" 2>/dev/null; then
      GOSEC_OUT+="${d}: gosec がパッケージを解析できませんでした（依存解決に失敗した可能性）
"
    fi
    [ -n "$RAW" ] || continue
    for f in "${GO[@]}"; do
      # 違反箇所がファイル最終行だと後方コンテキストが2行しかなく -A4 が1行超過して
      # 次条件（Autofix: 見出し）を巻き込むため、その無意味な行だけ明示的に除外する
      MATCH=$(printf '%s\n' "$RAW" | grep -F -A4 "[${f}:" | grep -v -E '^Autofix:[[:space:]]*$')
      [ -n "$MATCH" ] && GOSEC_OUT+="${MATCH}
"
    done
  done < <(for f in "${GO[@]}"; do dirname "$f"; done | sort -u)
  if [ -n "$GOSEC_OUT" ]; then report "Go (gosec)" "$GOSEC_OUT"; FAIL=1; fi
  fi
fi

# --- Python: ruff ---
if [ ${#PY[@]} -gt 0 ] && [ -f "${RULE_DIR}/python/ruff-smell.toml" ]; then
  if ! command -v ruff &>/dev/null; then
    echo "ERROR: .py の変更があるが ruff が未導入のため検証できません。"; exit 1
  fi
  # cd が必要: ruff は per-file-ignores のパターンを CWD で前置して絶対化する。
  # CWD が対象ファイルの祖先でないと、パスで絞った除外が黙って無効になる
  # （config の位置は判定に関係しない）。golangci-lint / gosec と同じ形。
  OUT=$(cd "$ROOT" && ruff check --config "${RULE_DIR}/python/ruff-smell.toml" --quiet "${PY[@]}" 2>/dev/null); RC=$?
  if [ "$RC" -ne 0 ]; then report "Python (ruff)" "$OUT"; FAIL=1; fi
fi

# --- Python: semgrep ---
# --error を付けない場合 semgrep は検出があっても exit 0 を返すため、
# 他ツールと同じ RC ベースの判定にするには --error が必須。
if [ ${#PY[@]} -gt 0 ] && [ -f "${RULE_DIR}/python/semgrep-smell.yml" ]; then
  if ! command -v semgrep &>/dev/null; then
    echo "ERROR: .py の変更があるが semgrep が未導入のため検証できません。"; exit 1
  fi
  OUT=$(semgrep --config "${RULE_DIR}/python/semgrep-smell.yml" --error --emacs --no-git-ignore --quiet "${PY[@]}" 2>/dev/null); RC=$?
  if [ "$RC" -ne 0 ]; then report "Python (semgrep)" "$OUT"; FAIL=1; fi
fi

# --- JS/TS: oxlint ---
# oxlint-smell.json の各ルールは severity が warn のため、--deny-warnings を付けないと
# 警告を出力しても exit 0 のままになる。他ツールと同じ RC ベースの判定にするには
# --deny-warnings が必須（severity 自体は hook 側の advisory 用途と共用のため warn のまま据え置く）。
if [ ${#JS[@]} -gt 0 ] && [ -f "${RULE_DIR}/js/oxlint-smell.json" ]; then
  if ! command -v oxlint &>/dev/null; then
    echo "ERROR: .js/.ts の変更があるが oxlint が未導入のため検証できません。"; exit 1
  fi
  OUT=$(oxlint --config "${RULE_DIR}/js/oxlint-smell.json" --deny-warnings "${JS[@]}" 2>/dev/null); RC=$?
  if [ "$RC" -ne 0 ]; then report "JS/TS (oxlint)" "$OUT"; FAIL=1; fi
fi

# --- JS/TS: semgrep ---
# --error を付けない場合 semgrep は検出があっても exit 0 を返すため、
# 他ツールと同じ RC ベースの判定にするには --error が必須。
if [ ${#JS[@]} -gt 0 ] && [ -f "${RULE_DIR}/js/semgrep-smell.yml" ]; then
  if ! command -v semgrep &>/dev/null; then
    echo "ERROR: .js/.ts の変更があるが semgrep が未導入のため検証できません。"; exit 1
  fi
  OUT=$(semgrep --config "${RULE_DIR}/js/semgrep-smell.yml" --error --emacs --no-git-ignore --quiet "${JS[@]}" 2>/dev/null); RC=$?
  if [ "$RC" -ne 0 ]; then report "JS/TS (semgrep)" "$OUT"; FAIL=1; fi
fi

# --- シェル: shellcheck ---
# **閾値は warning 以上（-S warning）。** note レベルは意図的な書き方に当たる件数が多い
# （GraphQL クエリや jq 式をシングルクォートで囲むと SC2016、CD スクリプトの ls 利用で
# SC2012）。既存スクリプトを実測して note を含めると鳴り、warning 以上なら鳴らないことを
# 確認した閾値である。**この「鳴らない」は測ったリポジトリ固有の結果**で、他リポジトリでは
# 初回適用時に既存の指摘が出うる（実測: ~/.claude の hooks では warning 級が 11 件。
# 未使用変数 SC2034 が9件・SC2088・SC2010）。gate は助言型なのでマージは止まらないが、
# 導入時に一度ローカルで回して既存分を把握しておくとよい。
#
# 構文エラー（SC1009/SC1072/SC1073）は error レベルなのでこの閾値で拾える。シングルクォート
# 文字列の中へシングルクォートを直接書いて以降がクォートの外へ出る、コメント行の先頭が
# `# shellcheck` で始まってディレクティブとして解釈される、といった形が該当する。
# **どちらも実際に踏んだ。** hook・CI スクリプトが増えるリポジトリでは手で回す運用に頼れない。
if [ ${#SH[@]} -gt 0 ]; then
  if ! command -v shellcheck &>/dev/null; then
    echo "ERROR: .sh の変更があるが shellcheck が未導入のため検証できません。"; exit 1
  fi
  # **-x（source 先を追う）は付けない。** 実測で検出が1件も変わらず、代わりに
  # 「変更していない source 先の指摘が、無関係な PR で出る」副作用が付く。
  # source 先も .sh なので、それ自体が変更されたときに直接検査される。
  #
  # 実測（2026-09-09）: source を持たないリポジトリでは -x は無効。lib/ を source する
  # リポジトリ（~/.claude の hooks・lib 6本）では -x の有無で合計 11 件のまま変わらず、
  # SC2154（source 由来の未定義変数）も両方 0 件だった。SC1091 は info レベルなので
  # -S warning では最初から出ない
  OUT=$(shellcheck -S warning -f gcc "${SH[@]}" 2>&1); RC=$?
  if [ "$RC" -ne 0 ]; then report "シェル (shellcheck)" "$OUT"; FAIL=1; fi
fi

# --- package.json: npm-package-json-lint（依存バージョン固定） + engines.node 自前チェック ---
if [ ${#PKG[@]} -gt 0 ]; then
  if [ -f "${RULE_DIR}/js/npmpackagejsonlintrc.json" ]; then
    if ! command -v npmPkgJsonLint &>/dev/null; then
      echo "ERROR: package.json の変更があるが npm-package-json-lint が未導入のため検証できません。"; exit 1
    fi
    OUT=$(npmPkgJsonLint -c "${RULE_DIR}/js/npmpackagejsonlintrc.json" "${PKG[@]}" 2>/dev/null); RC=$?
    if [ "$RC" -ne 0 ]; then report "package.json (npm-package-json-lint)" "$OUT"; FAIL=1; fi
  fi
  ENGINE_OUT=""
  for f in "${PKG[@]}"; do
    # engines は複数行に整形されることが多く、grep は行単位マッチのため改行をスペース化してから抽出する
    FLAT=$(tr '\n' ' ' < "$f")
    ENGINES_BLOCK=$(printf '%s' "$FLAT" | grep -oE '"engines"[[:space:]]*:[[:space:]]*\{[^}]*\}')
    NODE_RANGE=$(printf '%s' "$ENGINES_BLOCK" | grep -oE '"node"[[:space:]]*:[[:space:]]*"[^"]*"' | sed -E 's/.*"([^"]*)"$/\1/')
    if [ -n "$NODE_RANGE" ] && ! <<<"$NODE_RANGE" grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$'; then
      ENGINE_OUT+="${f}: engines.node が絶対バージョンではありません（現在値: \"${NODE_RANGE}\"）
"
    fi
  done
  if [ -n "$ENGINE_OUT" ]; then report "package.json (engines.node)" "$ENGINE_OUT"; FAIL=1; fi
fi

# --- Dart/Flutter: dart analyze（プロジェクトの analysis_options.yaml を参照） ---
# Dart はグローバル ruleset ではなく各 Flutter プロジェクト直下の analysis_options.yaml を使う（Step 2.6 で設定）。
# analysis_options.yaml はリポジトリルートではなくサブディレクトリに配置される場合があるため、
# analysis_options.yaml があるディレクトリ単位でグルーピングして dart analyze を実行する。
# プラグイン+example app のようにネストする場合があるため、深いディレクトリから先に処理し、
# 各ファイルは最も具体的な（最も深い）プロジェクトにのみ割り当てて重複解析を避ける。
# smell lint は info レベルのため --fatal-infos で CI を落とす。
if [ ${#DART[@]} -gt 0 ]; then
  if ! command -v dart &>/dev/null; then
    echo "ERROR: .dart の変更があるが dart が未導入のため検証できません。"; exit 1
  fi
  REMAINING_DART=("${DART[@]}")
  while IFS= read -r OPTS_FILE; do
    [ ${#REMAINING_DART[@]} -eq 0 ] && break
    PROJ_DIR=$(dirname "$OPTS_FILE")
    PROJ_DART=()
    NEXT_REMAINING=()
    for f in "${REMAINING_DART[@]}"; do
      case "$f" in
        "${PROJ_DIR}"/*) PROJ_DART+=("$f") ;;
        *) NEXT_REMAINING+=("$f") ;;
      esac
    done
    if [ ${#NEXT_REMAINING[@]} -gt 0 ]; then
      REMAINING_DART=("${NEXT_REMAINING[@]}")
    else
      REMAINING_DART=()
    fi
    [ ${#PROJ_DART[@]} -eq 0 ] && continue
    OUT=$(cd "$PROJ_DIR" && dart analyze --fatal-infos "${PROJ_DART[@]}" 2>/dev/null \
          | grep -E '^[[:space:]]*(info|warning|error) - ')
    REL_DIR="${PROJ_DIR#"$ROOT"}"
    REL_DIR="${REL_DIR#/}"
    [ -z "$REL_DIR" ] && REL_DIR="."
    if [ -n "$OUT" ]; then report "Dart (dart analyze: ${REL_DIR})" "$OUT"; FAIL=1; fi
  done < <(find "$ROOT" -name analysis_options.yaml -not -path '*/.*' -not -path '*/build/*' | awk '{ print length, $0 }' | sort -rn | cut -d' ' -f2-)
fi

# --- 全言語共通: UTF-8/LF 規約 ---
# UTF-8 検証は python を使う。iconv は BSD 実装だと正当な UTF-8 入力でも
# "Inappropriate ioctl for device" で常に exit 1 になり全ファイル誤検知する。
# CR 検出は grep -U に頼らず awk で行う（-U のテキスト/バイナリ扱いが GNU/BSD で異なるため）。
# LC_ALL=C を付けるのは、不正 UTF-8 を含むファイルで awk が異常終了し、同じファイルの
# CRLF 検出まで漏れることを防ぐため（C ロケールなら生バイトのまま走査できる）。
if [ ${#ALL[@]} -gt 0 ]; then
  ENCODING_OUT=""
  PYTHON_BIN=""
  for cand in python3 python; do
    if command -v "$cand" &>/dev/null && "$cand" -c "pass" &>/dev/null; then
      PYTHON_BIN="$cand"; break
    fi
  done
  if [ -n "$PYTHON_BIN" ]; then
    # 1プロセスにまとめる。ファイルごとに python と awk を起動すると実測 39ms/ファイルで、
    # PR files API の上限 3000 ファイルではプロセス起動だけで2分かかる。
    # ファイル名は stdin から渡す（引数だと大量ファイルで ARG_MAX を超える）。
    # NUL を含むものはバイナリとみなして飛ばす。sparse-checkout が除くのは *.png だけで、
    # .gif/.jpg/.ico/.jar/.pdf 等は展開されるため、除外しないと確定違反として報告される。
    ENCODING_OUT=$(printf '%s\n' "${ALL[@]}" | "$PYTHON_BIN" -c '
import sys
for line in sys.stdin:
    p = line.rstrip("\n")
    if not p:
        continue
    try:
        b = open(p, "rb").read()
    except OSError:
        continue
    if b"\x00" in b[:8192]:
        continue
    try:
        b.decode("utf-8")
    except UnicodeDecodeError:
        print(p + ": UTF-8 として不正なバイト列を含む")
    if b"\r" in b:
        print(p + ": CRLF 改行を含む（LF に統一する）")
')
  else
    ENCODING_OUT="python が無いため UTF-8/LF 規約を検証できませんでした。"
  fi
  if [ -n "$ENCODING_OUT" ]; then
    report "全言語共通 (UTF-8/LF 規約)" "$ENCODING_OUT"; FAIL=1
  fi
fi

if [ "$FAIL" -eq 1 ]; then
  echo ""
  echo "code smell: 確定違反を検出しました。上記を修正してください。"
  exit 1
fi
echo "code smell: 問題なし。"
exit 0
