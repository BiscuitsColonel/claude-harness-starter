---
name: github
description: Use when GitHub で PR を出す・本文を直す・AI レビューやレビューの指摘に対応する・マージする時。「PR」「gh pr」「レビュー対応」「未解決のスレッド」が言及された時。
---

# GitHub の PR を出してからマージまで

PR の作成・レビュー対応・マージの手順は `pr-lifecycle.md` にある。gh コマンド（GitHub CLI）が入っていて `gh auth status` が通ることが前提。

## 原則

- PR の本文・タイトルは `gh pr edit` でなく `gh api --method PATCH repos/{owner}/{repo}/pulls/<番号> -F body=@<ファイル>` で直す（`gh pr edit` はリポジトリの設定によって失敗するか、本文を更新しないまま終わる。`hooks/gh-command-guard.sh` が止める）
- 未解決のレビュースレッドが残る PR はマージしない（`hooks/pr-review-gate.sh` が止める）。残したままマージするなら、件数と対象ファイルを示して利用者に確かめる
- `gh api graphql --paginate` の変数名は `$endCursor` にし、`pageInfo{ hasNextPage, endCursor }` を返す（別名だとエラーにならず1ページ目を取り続ける）
- クエリ文字列を含むエンドポイント（`repos/o/r/pulls?state=open`）はクォートする
