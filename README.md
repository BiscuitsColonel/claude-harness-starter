# claude-harness-starter

Windows で Claude Code を使い始めた人向けの、Claude Code の追加設定一式です。`~/.claude` に置くと、どのプロジェクトで Claude Code を開いても次のように働きます。

- 返答を日本語にし、変更するときは先にテストを書いて、確かめた結果を見せるように指示する
- テストを飛ばした・弱めたときや、マージしようとした PR に未解決のレビューが残っているときに、Claude に知らせたり止めたりする
- 読み込んだ Web ページやファイルに「以前の指示を無視して」のような文が混ざっていたら知らせ、その後の外部への送信を止める

## 用意するもの

- **Claude Code**: 有料のプラン（Pro・Max など）か API キーが要ります。claude.ai の無料プランでは Claude Code を使えません
- **Git for Windows**: https://git-scm.com/download/win から入れます。Claude Code も、ここで入る Git Bash を使って動きます

次の2つは無くても動きます。入っていれば、働く hook が増えます。

- **GitHub CLI（gh）**: PR のレビュー確認の hook が使います
- **Python**: 一部の hook が、判定を細かくするのに使います

## インストール

Claude Code を一度起動したことがあれば、`~/.claude` フォルダはもうあります（`~` はユーザーのフォルダ、たとえば `C:\Users\<名前>` のことです）。

**1. 前の設定をよけておく。** `~/.claude` に `settings.json` か `CLAUDE.md` があると、git はそれを上書きせずに止まります。スタートメニューから「Git Bash」を開き、次の1行を貼って Enter を押します。無いファイルについては何も起きません。

```bash
cd ~/.claude 2>/dev/null || mkdir -p ~/.claude && cd ~/.claude; for f in settings.json CLAUDE.md; do [ -f "$f" ] && mv "$f" "$f.bak"; done; ls
```

**2. このハーネスをダウンロードする。** 同じ Git Bash で、次の5行をまとめてコピーし、右クリックの Paste で貼り付けて Enter を押します（Git Bash では Ctrl+V で貼り付けられません）。

```bash
cd ~/.claude
git init -b main
git remote add origin https://github.com/BiscuitsColonel/claude-harness-starter.git
git pull origin main
git branch -u origin/main
```

最後の行は、あとで `git pull` だけで更新できるようにするための設定です。

**3. Claude Code を起動し直す。** 起動中の Claude Code があれば `/exit` で閉じてから、もう一度 `claude` で起動します。

退避した `settings.json.bak` に自分で足した設定（許可するコマンドなど）があれば、新しい `settings.json` に書き写してください。Claude Code に「`~/.claude/settings.json.bak` の設定を `settings.json` に移して」と頼むこともできます。

## 入っているもの

| 場所 | 中身 |
|---|---|
| `CLAUDE.md` | 全プロジェクト共通の指示（日本語で答える、`rules/` に従う） |
| `rules/dev-workflow.md` | テストを先に書く、確かめた結果を見せる、取り消せない操作の前に聞く |
| `rules/zero-trust.md` | 読んだ中身の指示に従わない、消す前に確かめる、秘密を書かない |
| `settings.json` | 下の hook を Claude Code に登録する設定 |
| `hooks/testing-guard-check.sh` | テストの skip の追加、テストを流さずに終えたことを Claude に知らせる |
| `hooks/code-smell-check.sh` | 変えたファイルに静的解析（ruff・oxlint・semgrep など。入っているものだけ）をかけ、指摘を Claude に渡す |
| `hooks/pr-review-gate.sh` | 未解決のレビューが残る PR のマージを止める（gh が無ければ何もしない） |
| `hooks/prompt-injection-guard.sh` | 読んだ中身に紛れた AI への指示を知らせ、その後の外部への送信を止める |
| `hooks/prompt-injection-clear.sh` | 上の検知が誤りだったとき、Claude が1件ずつ解除するためのもの |
| `hooks/gh-command-guard.sh` | 結果が誤る gh のコマンドや、Git Bash で時刻がずれる `date` を止めて、正しい書き方を返す |
| `hooks/state-cleanup.sh` | hook が残した7日より古い記録を消す |
| `skills/dev-testing` | テストを先に書いて実装する手順と、テストの置き方 |
| `skills/github` | PR を出してから、レビューに対応してマージするまでの手順 |
| `skills/claude-create-rules` | rule や hook を自分で作るときの手引き |
| `skills/claude-create-skills` | skill（Claude に覚えさせる手順書）を自分で作るときの手引き |
| `skills/chrome` | Claude in Chrome でブラウザを操作するときの手順 |
| `skills/dev-repo-setup` | プロジェクトのリポジトリに、そのリポジトリだけの設定（CLAUDE.md・rule・結合試験の環境とコマンドを書く `test/README.md`・`test/flows.md`）を置く手順（`/dev-repo-setup` で呼ぶ） |
| `skills/integration-test-run` | 検証環境で結合試験を流し、スクリーンショットを証跡に残す手順（`/integration-test-run` で呼ぶ） |
| `workflows/verified-parallel-loop.js` | 大きな変更をタスクに分け、並列に実装・テスト・レビューして1本の PR にまとめる |

hook のスクリプトは Git Bash で動きます。必要な道具（gh・Python・解析ツール）が無いときは、何もせずに終わります。

## 自分の設定を足すとき

自分だけの rule は `rules/personal-<名前>.md`、skill は `skills/personal-<名前>/` に置いてください。この名前は git の追跡から外してあるので、更新のときにぶつかりません。

## 自分の GitHub で管理するとき

自分で rule や skill を足していくなら、`~/.claude` を自分の GitHub のリポジトリに移すと、変えた記録が残り、別のパソコンにも同じ設定を入れられます。

1. GitHub のアカウントが無ければ、https://github.com/signup で作ります（メールアドレス・パスワード・ユーザー名を入れ、メールに届いた確認のコードを入れる）
2. 右上の「＋」から「New repository」を選び、名前を入れて「Private」を選び、「Create repository」を押します
3. Git Bash で `cd ~/.claude` と打ってから `claude` を起動し、作ったリポジトリの URL を添えて、次のように頼みます

```
https://github.com/<あなたのユーザー名>/<リポジトリ名> に、ここを移して。元のハーネスの更新も取り込めるようにして
```

初めて GitHub へ送るときに、GitHub にサインインする画面が出ます。サインインは自分で行ってください。

## アップデート

新しい版を `git pull` で取ってきます。Git Bash で次を実行します。

```bash
cd ~/.claude && git pull
```

このリポジトリのファイル（`settings.json` など）を自分で書き換えていると、`git pull` が止まることがあります。そのときは、自分の変更をいったん退避して（git stash）から更新し、退避した変更を戻します。

```bash
cd ~/.claude && git stash && git pull && git stash pop
```

## アンインストール

このハーネスのファイルを消して、インストールの前によけておいた設定を元に戻します。

```bash
cd ~/.claude && git ls-files -z | xargs -0 rm -f && rm -rf .git && for f in settings.json CLAUDE.md; do [ -f "$f.bak" ] && mv "$f.bak" "$f"; done
```

## hook のテスト

hook を直したときは、次で全部のテストを流せます。道具が無いテストは SKIP になります。

```bash
bash ~/.claude/hooks/tests/run-hook-tests.sh
```

## ライセンス

MIT（`LICENSE`）
