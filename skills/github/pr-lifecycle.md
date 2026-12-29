# PR を出してからマージまで

## PR の本文を書く・直す

- 本文を送る前に、記述と差分を突き合わせる。`gh pr view <番号> --json files` と `git diff <base>...HEAD --stat` で実際に変わったファイルを取り、本文の「変更内容」と食い違っていないか（消した変更が残っている、やると書いた変更が差分に無い）を確かめる
- 依存の追加・更新と設定の変更は、差分で読み飛ばされやすいので、何をなぜ変えたかを本文に1行ずつ書く
- 本文には、結論、利用者に判断してほしい点、検証の結果（流したコマンド・件数・終了コード・確かめていない範囲）を書く
- 更新したら `gh api repos/{owner}/{repo}/pulls/<番号> --jq .body` で反映を確かめる

## issue とのリンク

- PR 本文の `Closes #<番号>`（`fixes`・`resolves` なども同じ）は、マージした時点でその issue を閉じる。その PR 1本で issue の完了条件がすべて満たされるときだけ使う
- それ以外（下書き・途中の成果・親の issue）は `Refs #<番号>` のように、閉じない参照だけを書く

## AI レビューを起こして結果まで見る

PR を作った時点を完了としない。AI レビュー（`claude-review` など）は数分遅れて結果を出す。

- 起こし方はリポジトリごとに違う。`.github/workflows/` のレビューのワークフローの `on:` を読み、PR を開いた時点で走るのか、レビュアー指定や `@claude` で始まるコメントで走るのかを確かめる。ワークフローが無ければ、その旨を報告する
- `gh pr checks <番号>` が `no checks reported` なら起動していない。走ったら終わるまで待つ（`gh pr checks <番号> --watch`）
- サマリだけでなく、行ごとのコメントも読む

  ```bash
  gh api repos/{owner}/{repo}/pulls/<番号>/comments --jq '.[] | "\(.path):\(.line) \(.body)"'
  ```

- レビューのジョブ自体が失敗しているときは理由まで見る。レート制限や認証エラーで「レビューされていない」のと「指摘が無い」のは別である
- 指摘を直したあと、確認のために再レビューを起こさない。直した根拠はテストと CI の結果で示す

## 指摘に対応する

- 指摘は直すか、対応不要と判断した根拠を返信してから、スレッドを解決済みにする。返信せずに解決しない
- 自動修正のコミットが push されていたら、差分を読んでから受け入れる（`git log <自分の最後のコミット>..origin/<ブランチ> -p`）
- 解決済みにする前に、修正が指摘の全体を覆っているかを確かめる。1つの指摘が複数の部分（同じ問題が複数箇所にある、原因と再発防止）を含むことがある
- 未解決のスレッドは次で読める

  ```bash
  gh api graphql -f query='query($o:String!,$r:String!,$p:Int!){repository(owner:$o,name:$r){pullRequest(number:$p){reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved path comments(first:5){nodes{body author{login}}}}}}}}' -F o=<owner> -F r=<repo> -F p=<番号> --jq '.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved==false)'
  ```

## マージする前に

- マージは取り消せない。リポジトリによってはデプロイを兼ねる。利用者の了承を得てから行う
- 差分だけでなく、CI の出力と bot のコメントを読む。CI が success でも、破壊的な操作を報告していることがある
- push の直後にマージするときは、`gh pr view <番号> --json mergeStateStatus` が `UNKNOWN` でないことを確かめる（GitHub が最後の push を取り込む前に squash すると、最後のコミットが落ちる）
- マージしたあと、`git fetch` してから `git show origin/<base>:<パス>` で変更が入ったことを確かめる
