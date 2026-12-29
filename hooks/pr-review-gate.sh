#!/bin/bash
# PR の未解決レビュースレッドを、マージの直前で止める（PreToolUse）／セッション終了時に知らせる（Stop）。
#
# AI レビュー（claude-review など）や人のレビューは指摘を inline コメントで残す。未解決のスレッドは「まだ対応が必要な指摘」だが、
# GitHub のマージボタンは未解決スレッドを見ないため、読まれないままマージされうる。
# 対象は bot の指摘に限らず未解決スレッドすべて（「未解決なら未対応」という規約は作成者を区別しない）。
#
# 2つのイベントを1本にまとめるのは、照会・リポジトリ/PR の解決・降り方・パスの検証が共通で、別ファイルだと同じ GraphQL を2箇所で持つため。振る舞いは hook_event_name で分ける。
#     PreToolUse … マージ系コマンドを deny する。止める
#     Stop      … additionalContext で知らせるだけ。止めない
#
# permissionDecision に "ask" ではなく "deny" を使う理由: "ask" の理由文はユーザーに表示される保証が無く、通常のマージ確認ダイアログと区別が付かない。
# "deny" は理由文が Claude へ渡る。hook からユーザーへ選択肢を出す手段は無いため、理由文で Claude に AskUserQuestion を実行させる。
#
# 未解決スレッドの本文を理由文へ運ばない: 本文は外部由来で、確認ダイアログの文面に混ぜるとそれ自体が注入面になる。
# 運ぶのは件数と、安全な文字集合へ落としたパスだけにして、本文は Claude が GraphQL で直接読む形にする。
set -uo pipefail

INPUT=$(cat)

# shellcheck source=lib/json-str.sh
source "${HOME:-$USERPROFILE}/.claude/hooks/lib/json-str.sh"

EVENT=$(json_str hook_event_name)
SESSION_ID=$(json_str session_id)

# session_id はパスに入れるので文字集合を検証する（パストラバーサル対策）
case "${SESSION_ID}" in
  ''|*[!A-Za-z0-9-]*) SESSION_ID="" ;;
esac

STATE_DIR="${CLAUDE_STATE_DIR:-${HOME:-$USERPROFILE}/.claude/hooks/.state}"

# gh が無い環境ではこの hook の出番が無い（マージ系コマンド自体も動かない）ので、対象外として静かに降りる
command -v gh >/dev/null 2>&1 || exit 0

# python は判定に使う。Windows の python3 は Microsoft Store へ案内するだけのスタブのことがあるので、実際に動くかを確かめて選ぶ。
# 動く python が無ければ判定できないので、何もせずに降りる（止めない）
PY=""
for _cand in python3 python; do
  if command -v "${_cand}" >/dev/null 2>&1 && "${_cand}" -c 'pass' >/dev/null 2>&1; then
    PY="${_cand}"
    break
  fi
done
[ -n "${PY}" ] || exit 0

CWD=$(json_str cwd)
[ -n "${CWD}" ] || CWD="${PWD}"

# -c safe.directory='*' を付ける。所有者違いだと git は dubious ownership で拒否し、2>/dev/null と組み合わさって「リポジトリではなかった」と区別が付かないまま降りる
# 配列で持つ。文字列にしてクォートなしで展開すると、空白を含む cwd が別の引数に割れ、* がカレントのファイル名に展開される
GIT=(git -c 'safe.directory=*' -C "${CWD}")
"${GIT[@]}" rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0

# ------------------------------------------------------------------------------
# 未解決スレッドの照会
# ------------------------------------------------------------------------------
# 標準出力に "<件数>\t<パス1> <パス2> ..." を出す。照会できなかった場合は空を出して 1 を返す（0件と区別する）。
# 100件で切れて全体を見られなかった場合も 1 を返す（fail-closed）。ページングはせず、「未解決があるのに0件寄りに出る」誤りを許すより確認できなかったとして止める。
query_unresolved() { # <owner> <repo> <PR番号>
  _owner="$1"; _repo="$2"; _pr="$3"
  # GraphQL の $owner / $repo / $pr はクエリ側の変数で、シェルに展開させてはいけない（-F で渡す値と二重になる）
  # shellcheck disable=SC2016
  _json=$(gh api graphql -f query='
query($owner:String!,$repo:String!,$pr:Int!){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$pr){
      reviewThreads(first:100){
        pageInfo{ hasNextPage }
        nodes{ isResolved path } } } }
}' -F owner="${_owner}" -F repo="${_repo}" -F pr="${_pr}" 2>/dev/null) || return 1
  [ -n "${_json}" ] || return 1

  # isResolved:false のノードだけを数え、path を拾う
  printf '%s' "${_json}" | "${PY}" -c '
import json, re, sys
try:
    d = json.load(sys.stdin)["data"]["repository"]["pullRequest"]
except Exception:
    sys.exit(1)
if not d:
    sys.exit(1)
threads = d["reviewThreads"]
# 100件で切れているなら全体を見られていない。0件寄りに出すより止める
if threads.get("pageInfo", {}).get("hasNextPage"):
    sys.exit(1)
nodes = threads["nodes"]
open_ = [n for n in nodes if not n.get("isResolved")]
# パスは理由文へ運ぶので、安全な文字集合へ落としてから出す。
# 本文は運ばない（外部由来の文字列を確認ダイアログの文面に混ぜない）
paths = []
for n in open_:
    p = n.get("path") or "(パス不明)"
    p = re.sub(r"[^A-Za-z0-9._/-]", "", p)[:80]
    if p and p not in paths:
        paths.append(p)
print("%d\t%s" % (len(open_), " ".join(paths[:3])))
' 2>/dev/null || return 1
}

# owner/repo の既定はカレントの remote URL から取る。パス文字列の比較は使わない。
# **コマンド側が別リポジトリを指している場合はそちらが優先される**（下の PreToolUse を参照）
REMOTE_URL=$("${GIT[@]}" remote get-url origin 2>/dev/null) || exit 0
REPO=$(printf '%s' "${REMOTE_URL}" | sed -e 's,\.git$,,' -e 's,.*[/:],,')
OWNER=$(printf '%s' "${REMOTE_URL}" | sed -e 's,\.git$,,' -e 's,.*[/:]\([^/]*\)/[^/]*$,\1,')
[ -n "${REPO}" ] && [ -n "${OWNER}" ] || exit 0

# ------------------------------------------------------------------------------
# PreToolUse: マージ系コマンドを止める
# ------------------------------------------------------------------------------
if [ "${EVENT}" = "PreToolUse" ]; then
  TOOL=$(json_str tool_name)
  [ "${TOOL}" = "Bash" ] || exit 0

  CMD=$(json_str command)
  [ -n "${CMD}" ] || exit 0
  # json_str は JSON の \n を改行へ戻さず、複数行のコマンドは「\」「n」の2文字のまま届く。改行へ戻してから判定しないと、
  # 改行の後ろのマージがコマンド位置（行頭）に見えず、複数行で書いたマージが素通りする。
  # 文字列の中の \n も改行になるが、判定が広がる（止めすぎる）側にしか効かない
  CMD="${CMD//\\n/$'\n'}"

  # マージ系コマンドの判定。gh pr merge だけを見ると `gh api --method PUT repos/o/r/pulls/N/merge` が素通りする。
  #
  # フラグと値の区切りは空白だけではない（pflag なので `--method=PUT`・`-X=PUT`・`-XPUT` も受け付ける）。
  #
  # `gh` はコマンド位置にあるものだけを見る。コマンド文字列のどこかに現れたら反応する作りだと、マージコマンドに言及しているだけの入力（コミットメッセージ等）で止まる。
  # コマンド位置とみなすのは、行頭、シェルの区切り（; & | ( ）の直後、および予約語（then / do / else / elif）の直後の3つ。grep は行単位で照合するので ^ が改行の直後を兼ねる。
  #
  # 予約語を入れないと `if true; then gh pr merge 42; fi` や `for i in 1 2; do gh pr merge 42; done` が素通りする（`;` から `gh` までの間に `then` が挟まり `[[:space:]]*` では飛び越えられない）。
  # 予約語自身もコマンド位置にあることを要求する。予約語の前を `(^|[[:space:]])` とすると散文中の予約語まで拾って誤検知する。語尾がたまたま一致する語（`pseudo` の `do` 等）も同時に外れる。
  #
  # `\b` は使わない（GNU 拡張で grep の実装差に当たる）。POSIX ERE の範囲だけなので BSD / GNU / busybox のいずれでも同じに動く
  CMD_POS='(^|[;&|(]|([;&|(][[:space:]]*|^[[:space:]]*)(then|do|else|elif)[[:space:]])[[:space:]]*'
  IS_MERGE=0
  if <<<"${CMD}" grep -qE "${CMD_POS}gh[[:space:]]+pr[[:space:]]+merge"; then
    IS_MERGE=1
  elif <<<"${CMD}" grep -qE "${CMD_POS}gh[[:space:]]+api" \
    && <<<"${CMD}" grep -qE '/pulls/[0-9]+/merge' \
    && <<<"${CMD}" grep -qE '(--method[[:space:]=]+PUT|-X[[:space:]=]*PUT)'; then
    IS_MERGE=1
  fi
  [ "${IS_MERGE}" -eq 1 ] || exit 0

  # 対象リポジトリはコマンド側の指定を優先する。カレントの origin だけで判定すると、`--repo other/other` を付けたマージや `repos/other/other/pulls/42/merge` への PUT が
  # 無関係なリポジトリのスレッド件数（多くは0件）で判定され、deny を回避できてしまう。
  #
  # 次の2つもカレントとは別のリポジトリを指す（読まないと番号が同じ別リポジトリの PR を照会して誤って止め続ける）。
  #   - シェル変数で渡したリポジトリ（`R=o/r` を代入してから `-R "$R"` で渡す形）。同じコマンドの中の、その位置より前の代入から解決する（後の再代入は見ない。シェルの評価順）
  #   - マージより前の `cd <dir>`（改行で区切った複数行のコマンドを含む）。そのディレクトリの origin を使う
  # リポジトリを指定しているのに解決できないときは、カレントへ戻らずに止める（fail-closed。戻ると別リポジトリの件数で判定し、素通りも誤った停止も起きる）
  _target=$(printf '%s' "${CMD}" | "${PY}" -c '
import os, re, sys
cmd = sys.stdin.read()
# マージそのものの位置。-R・cd・代入は、この位置より前のものだけを見る（シェルが評価する順に合わせる）
merge = re.search(r"gh\s+pr\s+merge|gh\s+api\b[^\n;&|]*/pulls/[^\s/]+/merge|gh\s+api\b[^\n;&|]*(?:--method|-X)[\s=]*PUT", cmd)
upto = cmd[:merge.start()] if merge else cmd
def assignments(text):
    # 区切り（行頭・改行・空白・; & | (）の直後の NAME=value。後に出たものが勝つ（シェルと同じ）
    out = {}
    for m in re.finditer(r"(?:^|[;&|(\s])([A-Za-z_][A-Za-z0-9_]*)=(\"[^\"]*\"|\x27[^\x27]*\x27|[^\s;&|)]+)", text, re.M):
        out[m.group(1)] = m.group(2).strip("\"\x27")
    return out
def expand(v, at):
    vars_ = assignments(cmd[:at])
    v = v.strip("\"\x27")
    v = re.sub(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)",
               lambda m: vars_.get(m.group(1) or m.group(2), "\0"), v)
    if v.startswith("~"):
        v = os.environ.get("HOME", "") + v[1:]
    return None if "\0" in v or "$" in v else v
OWNER_REPO = re.compile(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$")
tail = cmd[merge.start():] if merge else ""
base = merge.start() if merge else 0
m = re.search(r"(?:--repo|-R)(?:\s+|=)(\"[^\"]*\"|\x27[^\x27]*\x27|[^\s;&|)]+)", tail)
if m:
    v = re.sub(r"^(?:https?://)?github\.com/", "", expand(m.group(1), base + m.start()) or "")
    print("repo\t" + v if OWNER_REPO.match(v) else "unresolved\t")
    sys.exit(0)
m = re.search(r"repos/([^\s/]+)/([^\s/]+)/pulls/[^\s/]+/merge", tail)
if m:
    v = expand(m.group(1) + "/" + m.group(2), base + m.start())
    print("repo\t" + v if v and OWNER_REPO.match(v) else "unresolved\t")
    sys.exit(0)
# 改行も区切りとして扱う（セミコロンを使わない複数行のコマンドの cd を取りこぼさない）
cds = list(re.finditer(r"(?:^|[;&|(\n])\s*cd\s+(\"[^\"]*\"|\x27[^\x27]*\x27|[^\s;&|)]+)", upto, re.M))
if cds:
    d = expand(cds[-1].group(1), cds[-1].start())
    print("dir\t" + d if d else "unresolved\t")
' 2>/dev/null)
  TARGET_OWNER="${OWNER}"
  TARGET_REPO="${REPO}"
  _tab=$(printf '\t')
  _kind="${_target%%"${_tab}"*}"
  _value="${_target#*"${_tab}"}"
  _unresolved=0
  case "${_kind}" in
    repo)
      TARGET_OWNER="${_value%%/*}"
      TARGET_REPO="${_value##*/}"
      ;;
    dir)
      case "${_value}" in
        /*) _dir="${_value}" ;;
        *)  _dir="${CWD}/${_value}" ;;
      esac
      _url=$(git -c safe.directory='*' -C "${_dir}" remote get-url origin 2>/dev/null)
      if [ -n "${_url}" ]; then
        TARGET_REPO=$(printf '%s' "${_url}" | sed -e 's,\.git$,,' -e 's,.*[/:],,')
        TARGET_OWNER=$(printf '%s' "${_url}" | sed -e 's,\.git$,,' -e 's,.*[/:]\([^/]*\)/[^/]*$,\1,')
      else
        _unresolved=1
      fi
      ;;
    unresolved) _unresolved=1 ;;
  esac
  if [ "${_unresolved}" -eq 1 ]; then
    printf '{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "%s"}}' \
      "[hook: pr-review-gate] マージするリポジトリをコマンドから特定できませんでした（-R・--repo・URL の値がこのコマンドの中で解決できないシェル変数か、cd 先が origin を持たない）。セッションのリポジトリで代わりに判定すると、番号が同じ別の PR の未解決で止めたり素通りさせたりするため、止めました。-R にリテラルで owner/repo を書いて、同じマージをやり直してください。"
    exit 0
  fi

  # PR 番号は、コマンドに明示されていればそれを使う。無ければ現在のブランチから引く
  PR_NUM=$(printf '%s' "${CMD}" \
    | grep -oE '(/pull/|/pulls/|merge[[:space:]]+)([0-9]+)' \
    | grep -oE '[0-9]+' | head -1)
  if [ -z "${PR_NUM}" ]; then
    PR_NUM=$(gh pr view --repo "${TARGET_OWNER}/${TARGET_REPO}" --json number --jq '.number' 2>/dev/null)
  fi
  # 番号が分からなければマージコマンド自体も対象を決められない。素通りさせる
  case "${PR_NUM}" in
    ''|*[!0-9]*) exit 0 ;;
  esac

  RES=$(query_unresolved "${TARGET_OWNER}" "${TARGET_REPO}" "${PR_NUM}")
  QRC=$?

  REASON_TMPL='[hook: pr-review-gate] @SITUATION@\n\nこの PR には未解決のレビュースレッドが残っています。**未解決は「まだ対応が必要な指摘」を意味します**（修正した指摘だけを解決済みにする規約のため）。PR レビューは required check ではなく、GitHub のマージボタンも未解決スレッドを見ないため、この hook で止めました。\n\nまず指摘の本文を読んでください。この hook は本文を運びません（外部由来の文字列を確認ダイアログへ混ぜないため）。次のコマンドで直接読めます:\n\ngh api graphql -f query=@SQ@@Q@@SQ@ -F owner=@OWNER@ -F repo=@REPO@ -F pr=@PR@ --jq @SQ@.data.repository.pullRequest.reviewThreads.nodes[]|select(.isResolved==false)@SQ@\n\n読んだうえで、次のどちらかを行ってください。\n\n1. 指摘に対応する — 修正し、スレッドへ「何をどう直したか」を返信して解決済みにする。対応不要と判断したものは、その理由を返信してから解決する。**返信せずに解決しないでください**（スレッドを開いた人には指摘だけが無言で残ります）\n2. このまま進める判断をユーザーへ仰ぐ — AskUserQuestion で、未解決の件数と対象ファイルを示し、指摘を残したままマージしてよいかを聞く。**あなたの判断で押し切らないでください。** マージは不可逆で、リポジトリによってはデプロイを兼ねます\n\nユーザーが「そのままマージする」と答えた場合のみ、同じコマンドをやり直してください。その場合この hook は再度止めます（判定はコマンドごとに行うため）。2回目の停止はユーザーの明示承認が既にある合図として扱い、そのまま進めてかまいません。'
  # 理由文はシングルクォートで囲んだ文字列なので、中にシングルクォートを直接書くと構文エラーになる。@SQ@ 経由で埋める
  SQ="'"
  # 理由文へ埋める実際のクエリ（読んだ側がそのまま貼れるよう実行可能な形で出す）。ダブルクォートを含めない（理由文は JSON 文字列なのでエスケープが増える）。
  #
  # `pageInfo{hasNextPage}` を含める。query_unresolved が同じ条件で fail-closed に倒しているのに読み取り側だけ切り取りを無警告にすると、
  # 「続きがあるのに0件相当で読み進める」失敗を読み取り手順の側で再現してしまう。
  Q_LITERAL='query($owner:String!,$repo:String!,$pr:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$pr){reviewThreads(first:100){pageInfo{hasNextPage}nodes{isResolved isOutdated path comments(first:5){nodes{body author{login}}}}}}}}'

  if [ "${QRC}" -ne 0 ] || [ -z "${RES}" ]; then
    # 照会できなかった。0件へ倒さない。未解決があるのに素通りするほうが害が大きい
    SITUATION="${TARGET_OWNER}/${TARGET_REPO} の PR #${PR_NUM} の未解決レビュースレッドを照会できませんでした（gh の認証切れ・ネットワーク断・API エラー、またはスレッドが100件を超えて全体を見られなかったかのいずれか）。確認できないことを「指摘なし」として扱わないため、いったん止めました。"
    printf '{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "%s"}}' \
      "[hook: pr-review-gate] ${SITUATION}\\n\\n照会が通らない原因を確かめてから進めてください（gh auth status で認証を確認する）。原因が解消できない場合は、AskUserQuestion で「未解決レビューの確認ができない状態でマージしてよいか」をユーザーへ聞いてください。あなたの判断で押し切らないでください。"
    exit 0
  fi

  COUNT=$(printf '%s' "${RES}" | cut -f1)
  PATHS=$(printf '%s' "${RES}" | cut -f2)
  case "${COUNT}" in
    ''|*[!0-9]*) exit 0 ;;
  esac
  [ "${COUNT}" -gt 0 ] || exit 0

  SITUATION="${TARGET_OWNER}/${TARGET_REPO} の PR #${PR_NUM} に未解決のレビュースレッドが ${COUNT} 件あります"
  if [ -n "${PATHS}" ]; then
    SITUATION="${SITUATION}（対象: ${PATHS}）"
  fi
  SITUATION="${SITUATION}。マージを止めました。"

  REASON_FILLED=${REASON_TMPL//@SITUATION@/${SITUATION}}
  REASON_FILLED=${REASON_FILLED//@Q@/${Q_LITERAL}}
  REASON_FILLED=${REASON_FILLED//@SQ@/${SQ}}
  REASON_FILLED=${REASON_FILLED//@OWNER@/${TARGET_OWNER}}
  REASON_FILLED=${REASON_FILLED//@REPO@/${TARGET_REPO}}
  REASON_FILLED=${REASON_FILLED//@PR@/${PR_NUM}}
  printf '{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "%s"}}' \
    "${REASON_FILLED}"
  exit 0
fi

# ------------------------------------------------------------------------------
# Stop: 未解決の存在を知らせるだけ（止めない）
# ------------------------------------------------------------------------------
if [ "${EVENT}" = "Stop" ]; then
  # 定型のループ防止。続行した先の Stop には stop_hook_active が付く
  case "${INPUT}" in
    *'"stop_hook_active"'*'true'*) exit 0 ;;
  esac

  # 統合先ブランチにいるときは PR が無い。毎ターン gh を叩かないための安い門
  BRANCH=$("${GIT[@]}" rev-parse --abbrev-ref HEAD 2>/dev/null) || exit 0
  case "${BRANCH}" in
    main|master|develop|HEAD) exit 0 ;;
  esac

  [ -n "${SESSION_ID}" ] || exit 0
  mkdir -p "${STATE_DIR}" 2>/dev/null || exit 0
  MARK="${STATE_DIR}/pr-review-gate-${SESSION_ID}"

  # 頻度を抑える（Stop は毎ターン発火し、毎回 gh を叩くと待ちが増える）。epoch の差で見るのは date -r / -d の実装差を避けるため
  NOW=$(date -u +%s 2>/dev/null) || exit 0
  THROTTLE="${PR_REVIEW_GATE_THROTTLE_SEC:-600}"
  LAST_AT=0
  LAST_COUNT=-1
  if [ -f "${MARK}" ]; then
    LAST_AT=$(sed -n '1p' "${MARK}" 2>/dev/null)
    LAST_COUNT=$(sed -n '2p' "${MARK}" 2>/dev/null)
    case "${LAST_AT}" in ''|*[!0-9]*) LAST_AT=0 ;; esac
    case "${LAST_COUNT}" in ''|-*|*[!0-9]*) LAST_COUNT=-1 ;; esac
    [ $(( NOW - LAST_AT )) -ge "${THROTTLE}" ] || exit 0
  fi

  PR_NUM=$(gh pr view --repo "${OWNER}/${REPO}" --json number --jq '.number' 2>/dev/null)
  case "${PR_NUM}" in
    ''|*[!0-9]*) exit 0 ;;
  esac

  RES=$(query_unresolved "${OWNER}" "${REPO}" "${PR_NUM}") || exit 0
  [ -n "${RES}" ] || exit 0
  COUNT=$(printf '%s' "${RES}" | cut -f1)
  PATHS=$(printf '%s' "${RES}" | cut -f2)
  case "${COUNT}" in
    ''|*[!0-9]*) exit 0 ;;
  esac

  printf '%s\n%s\n' "${NOW}" "${COUNT}" > "${MARK}" 2>/dev/null

  # 0件、または前回知らせたときから件数が変わっていなければ黙る（同じ件数を毎回積むとコンテキストを食う）
  [ "${COUNT}" -gt 0 ] || exit 0
  [ "${COUNT}" != "${LAST_COUNT}" ] || exit 0

  CTX="[NOTICE - hook: pr-review-gate] PR #${PR_NUM} に未解決のレビュースレッドが ${COUNT} 件あります"
  if [ -n "${PATHS}" ]; then
    CTX="${CTX}（対象: ${PATHS}）"
  fi
  CTX="${CTX}。[AI指示] 元のリクエストへの回答を先に済ませたうえで、この件をユーザーに伝えてください。未解決は「まだ対応が必要な指摘」を意味します。対応するなら、スレッドの本文を gh api graphql の reviewThreads で読み、修正して返信してから解決済みにしてください。ユーザーが不要と答えたらそれ以上promptしないでください。"

  printf '{"hookSpecificOutput": {"hookEventName": "Stop", "additionalContext": "%s"}}' "${CTX}"
  exit 0
fi

exit 0
