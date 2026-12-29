# shellcheck shell=bash
# 共通ライブラリ（source専用）: パスが git リポジトリ（toplevel）の管理下にあるかを判定する。
# Stop hook 入力の cwd や基準 ROOT は使わない。cwd は Bash の cd でセッション中に変わり、非git の scratchpad を指す瞬間に判定が壊れるため、
# 判定対象 file_path 自身の dirname から git rev-parse を呼ぶ。

# 引数: $1 path（絶対パス）
# 戻り値: 0 = git 管理下, 非0 = 管理外・判定不能（git rev-parse 自体の失敗コードは128等のまま返るが、呼び出し側は 0/非0 だけで判定する）
is_path_in_git_repo() {
  local path="$1"
  [ -z "$path" ] && return 1
  local dir
  dir=$(dirname "$path")
  [ -d "$dir" ] || return 1
  git -C "$dir" rev-parse --show-toplevel >/dev/null 2>&1
}

# 引数: $1 path（絶対パス）
# 戻り値: 0 = path に git 上の変更（unstaged/staged/untracked）がある, 非0 = 変更なし・判定不能
# transcript 由来の「触ったファイル一覧」には元に戻した・コミット済みのものも残るので、今も変更が残るものだけに絞る。dirname から git status を呼び CWD に依存しない。
is_path_changed_in_git() {
  local path="$1"
  [ -z "$path" ] && return 1
  local dir
  dir=$(dirname "$path")
  [ -d "$dir" ] || return 1
  local status
  status=$(git -C "$dir" status --porcelain -- "$path" 2>/dev/null)
  [ -n "$status" ]
}
