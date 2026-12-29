#!/bin/bash
# PreToolUse(Bash): 期待どおりに動かないと分かっているコマンドを止め、正しいコマンドを理由文で返す。
# 止める操作:
#   1. gh pr edit（フラグを問わない。Projects classic が有効なリポジトリでは、フラグ処理より前の GraphQL 取得で落ちるか本文を更新しないまま終わる）。
#      gh -R <repo> pr edit のようにグローバルフラグを pr の前に置く形も止める。
#   2. Windows（uname が MINGW/MSYS/CYGWIN）での TZ=<地域/都市> date（例 TZ=Asia/Tokyo date）。Git Bash の date は時刻帯のデータを持たず、黙って UTC を返す。
#      TZ=UTC・TZ=JST-9 のような POSIX 形式は止めない。Mac・Linux の date は TZ を解釈するので止めない。
#      テストでは CMD_GUARD_UNAME で uname の値を差し替える。
# コマンド名はコマンドの先頭か区切り（; & | ( 改行 $( `）の直後だけを見る。どこでも当てると git commit -m の本文中の一致にも反応する。
# 理由文は deny で返す（deny の permissionDecisionReason だけが Claude に届く）。perl が無い環境では何もしない（止めない側へ倒す）。
set -uo pipefail

INPUT=$(cat)
command -v perl >/dev/null 2>&1 || exit 0
perl -MJSON::PP -e1 >/dev/null 2>&1 || exit 0
CMD_GUARD_UNAME="${CMD_GUARD_UNAME:-$(uname -s 2>/dev/null)}"
export CMD_GUARD_UNAME

printf '%s' "$INPUT" | perl -MJSON::PP -e '
use strict; use warnings;
my $raw = do { local $/; <STDIN> };
my $in = eval { JSON::PP->new->utf8->decode($raw) } or exit 0;
($in->{tool_name} // "") eq "Bash" or exit 0;
my $cmd = ref $in->{tool_input} eq "HASH" ? ($in->{tool_input}{command} // "") : "";
my $start = qr/(?:\A|[;&|(\n`]|\$\()\s*/;
my $assign = qr/(?:\w+=\S*\s+)*/;
my $reason;
if ($cmd =~ /${start}${assign}gh\s+(?:(?:-R|--repo)(?:=|\s+)\S+\s+)*pr\s+edit\b/) {
  $reason = "gh pr edit は、Projects classic を有効にしているリポジトリで失敗するか、本文を更新しないまま終わります。"
    . "本文・タイトル・base は gh api --method PATCH repos/{owner}/{repo}/pulls/<番号> -F body=@<ファイル>（タイトルは -f title=<タイトル>、base は -f base=<ブランチ>）で更新し、"
    . "gh api repos/{owner}/{repo}/pulls/<番号> --jq .body で反映を確かめてください。"
    . "レビュアーは gh api --method POST repos/{owner}/{repo}/pulls/<番号>/requested_reviewers -f \"reviewers[]=<アカウント>\" で追加します。";
} elsif (($ENV{CMD_GUARD_UNAME} // "") =~ /^(?:MINGW|MSYS|CYGWIN)/
    && $cmd =~ /${start}(?:env\s+)?${assign}TZ=["\x27]?[A-Za-z]+\/[A-Za-z_+\/-]+["\x27]?\s+${assign}date\b/) {
  $reason = "Windows の Git Bash の date は時刻帯のデータを持たず、TZ=<地域/都市> date は黙って UTC を返します（日本時間なら9時間ずれる）。"
    . "日本時間は date -u -d \x27+9 hours\x27 +<書式>（例: date -u -d \x27+9 hours\x27 +%H:%M、日付は +%F）で作ってください。";
}
exit 0 unless defined $reason;
print JSON::PP->new->canonical->encode({hookSpecificOutput => {
  hookEventName => "PreToolUse", permissionDecision => "deny", permissionDecisionReason => $reason }}), "\n";
'
exit 0
