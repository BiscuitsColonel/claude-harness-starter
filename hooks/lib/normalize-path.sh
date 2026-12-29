# shellcheck shell=bash
# 共通ライブラリ（source専用）: パスを文字列で比べられる形にそろえる。
#
# Windows（Git Bash・MSYS・Cygwin）では、同じ場所が出どころによって別の文字列になる。
#   - hook の stdin JSON の file_path・cwd・transcript_path: C:\Users\…（JSON のまま抜き出すと C:\\Users\\…）
#   - git rev-parse --show-toplevel: C:/Users/…
#   - Git Bash の pwd・$HOME: /c/Users/…、mktemp の /tmp/… は C:/Users/…/AppData/Local/Temp/… の別名
# 文字列のまま比べると一致せず、判定が黙って空振りする。比べる両側をこの関数に通して C:/Users/… の形にそろえる。
#
# Windows 以外（macOS・Linux）では何も変えずに返す。/c/… は普通のディレクトリ名でありうるし、\ はファイル名に使える文字だから。
# 判定には uname ではなく bash が起動時に設定する OSTYPE を使う（外部コマンドを起動しない）。
case "${OSTYPE:-}" in
  msys*|cygwin*|win*) _NORMALIZE_PATH_WINDOWS=1 ;;
  *) _NORMALIZE_PATH_WINDOWS=0 ;;
esac

# 引数: $1 結果を入れる変数名（_np_ で始まる名前は使えない）, $2 パス
# サブシェルを作らずに結果を返す（Windows の fork は1回十数ミリ秒かかり、ファイルごとに呼ぶループで効く）。
# cygpath を起動するのは /tmp のような、ドライブ文字の形（/c/…）でない / 始まりのパスだけ。cygpath が無ければそのまま返す。
normalize_path_to() {
  local _np_p="$2" _np_lower=abcdefghijklmnopqrstuvwxyz _np_upper=ABCDEFGHIJKLMNOPQRSTUVWXYZ _np_d _np_pre _np_unc=""
  # 置換のパターンと置き換え先は変数で渡す。bash 3.2 はリテラルで書いた \\ を解釈し損ね（\\ が \/ になる）、置き換え先をクォートするとその引用符まで結果に残る
  local _np_bs='\' _np_sl=/ _np_dsl=//
  if [ "$_NORMALIZE_PATH_WINDOWS" -eq 1 ] && [ -n "$_np_p" ]; then
    # \ を / にし、続いた / を1つにまとめる（JSON エスケープのままの \\ も1つの区切りになる）。先頭の // は UNC パスなので残す
    _np_p="${_np_p//"$_np_bs"/$_np_sl}"
    case "$_np_p" in //*) _np_unc=/; _np_p="${_np_p#/}" ;; esac
    while :; do
      case "$_np_p" in *//*) _np_p="${_np_p//$_np_dsl/$_np_sl}" ;; *) break ;; esac
    done
    _np_p="${_np_unc}${_np_p}"
    if [ -z "$_np_unc" ]; then
      case "$_np_p" in
        /[A-Za-z]|/[A-Za-z]/*)
          # /c/Users → C:/Users
          _np_p="${_np_p:1:1}:/${_np_p:3}"
          ;;
        /*)
          # /tmp・/usr のような MSYS のマウントは cygpath でしか解けない
          if command -v cygpath >/dev/null 2>&1; then
            _np_d=$(cygpath -m "$_np_p" 2>/dev/null) && [ -n "$_np_d" ] && _np_p="$_np_d"
          fi
          ;;
      esac
      # ドライブ文字を大文字にそろえる（git と cygpath は C:、手入力は c: のことがある）。${var^^} は bash 4 以降なので文字の位置で引く。
      # [a-z] と書かないのは、ロケールによっては大文字にも一致し、ドライブ文字が消えるため
      case "$_np_p" in
        [abcdefghijklmnopqrstuvwxyz]:*)
          _np_d="${_np_p:0:1}"
          _np_pre="${_np_lower%%"$_np_d"*}"
          _np_p="${_np_upper:${#_np_pre}:1}${_np_p:1}"
          ;;
      esac
    fi
    # 末尾の / を落とす（C:/ と / はそのまま）
    case "$_np_p" in
      [A-Za-z]:/|/) ;;
      */) _np_p="${_np_p%/}" ;;
    esac
  fi
  printf -v "$1" '%s' "$_np_p"
}

# 引数: $1 パス。そろえた形を stdout に出す（改行は付けない）
normalize_path() {
  local _np_out
  normalize_path_to _np_out "$1"
  printf '%s' "$_np_out"
}
