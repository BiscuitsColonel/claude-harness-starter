#!/bin/bash
# code-smell/<lang>/semgrep-smell.yml の待ちの回避策ルール（no-justified-timed-wait-*）を
# フィクスチャで回す。フィクスチャは fixtures/<lang>/semgrep-smell.<拡張子> で、
# 待ちの呼び出しの直前の行に「ruleid: <id>」（検出する）か「ok: <id>」（検出しない）を書く。
# 実行: bash hooks/code-smell/fixtures/run-semgrep-tests.sh
# 終了コード: 0 = 全件成功、1 = 失敗あり、2 = semgrep が無く検証できない
#
# フィクスチャを各言語のディレクトリではなくここに置くのは、code-smell/<lang>/ を
# プロジェクトの .claude/hooks/code-smell/ へ写したときに、フィクスチャが
# プロジェクト側の lint や型検査の対象にならないようにするため。

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
RULE_DIR="$(cd "$HERE/.." && pwd -P)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

command -v semgrep >/dev/null 2>&1 || { echo "semgrep が無いため検証できません" >&2; exit 2; }

FAIL=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; FAIL=1; }

# 検証用のプロダクトのリポジトリを模した場所。semgrep はルールの paths を実行位置のリポジトリ基準の
# 相対パスで照合し、実行位置のリポジトリの外にある対象では除外が効かない（実測）。hook も CI も
# プロダクトのリポジトリの中で実行するので、ここでも git リポジトリの中から実行して同じ条件にする。
git -C "$WORK" init -q

# check_lang <lang> <フィクスチャ名> <テストとみなされるパス...>
check_lang() {
  local lang="$1" fixture="$HERE/$1/$2" ruleset="$RULE_DIR/$1/semgrep-smell.yml"
  local name; name=$(basename "$fixture")
  shift 2
  local expected
  expected=$(grep -c 'ruleid: no-justified-timed-wait' "$fixture")
  if [ "$expected" -eq 0 ]; then fail "${lang}: フィクスチャに ruleid の注記が無い"; return; fi

  # 1) 注記どおりの行で検出し、ok の行で検出しないこと
  if semgrep --test --config "$ruleset" "$fixture" >"$WORK/test.out" 2>&1; then
    pass "${lang}: semgrep --test（注記どおりに検出・非検出）"
  else
    fail "${lang}: semgrep --test"; tail -8 "$WORK/test.out"
  fi

  # 2) hook と同じ引数（対象を絶対パスで明示）で、プロダクトのコードの位置に置いたものは
  #    ruleid の件数だけ検出し、3) テストとみなすパスに置いたものは検出しないこと。
  #    --test はルールの paths を見ないため、除外の効き方はここで測る。semgrep の起動は重いので1回にまとめる。
  local prod="$WORK/$lang/src/app/$name" rel out rc count
  local -a targets=("$prod")
  for rel in "$@"; do targets+=("$WORK/$lang/$rel"); done
  for rel in "${targets[@]}"; do mkdir -p "$(dirname "$rel")"; cp "$fixture" "$rel"; done
  # 設定の誤りで semgrep が終了コード 2 以上を返したときに「0件」と取り違えないよう、終了コードと stderr も見る。
  out=$(cd "$WORK" && semgrep --config "$ruleset" --emacs --no-git-ignore --quiet "${targets[@]}" 2>"$WORK/err"); rc=$?
  if [ "$rc" -gt 1 ] || [ -s "$WORK/err" ]; then
    fail "${lang}: semgrep の実行に失敗（rc=${rc}）"; head -3 "$WORK/err"; return
  fi
  count=$(printf '%s\n' "$out" | grep -F "${prod}:" | grep -c 'no-justified-timed-wait' || true)
  if [ "$count" -eq "$expected" ]; then
    pass "${lang}: プロダクトのコードの位置で ${expected} 件検出"
  else
    fail "${lang}: プロダクトのコードの位置で ${count} 件（期待 ${expected} 件）"
  fi
  for rel in "$@"; do
    count=$(printf '%s\n' "$out" | grep -F "$WORK/$lang/${rel}:" | grep -c 'no-justified-timed-wait' || true)
    if [ "$count" -eq 0 ]; then
      pass "${lang}: テストのパス ${rel} では検出しない"
    else
      fail "${lang}: テストのパス ${rel} で ${count} 件検出した"
    fi
  done
}

check_lang java semgrep-smell.java \
  src/main/java/app/OrderServiceTest.java \
  src/main/java/app/OrderServiceIT.java \
  src/test/java/app/OrderService.java
check_lang js semgrep-smell.ts \
  src/app/order.test.ts \
  src/app/order.spec.ts \
  src/app/__tests__/order.ts \
  tests/order.ts \
  e2e/order.ts
check_lang python semgrep-smell.py \
  app/test_order.py \
  app/order_test.py \
  tests/order.py

if [ "$FAIL" -ne 0 ]; then echo "失敗あり"; exit 1; fi
echo "全件成功"
