---
name: claude-create-rules
description: Use when Claude Code の rule（rules/）や hook を作る・直す時、同じ誤りが続くのを仕組みで防ぐ時、守らせたい決まりを rule に書くか hook で止めるかを決める時。「ルールを作る」「hook を作る」「PreToolUse」「CLAUDE.md」が言及された時。
---

# Rule と hook の作り方

## 置き場所

| スコープ | パス | 読み込み | 用途 |
|----------|------|----------|------|
| プロジェクト | `{project}/.claude/rules/` | 毎セッション自動 | チームで共有する規約。リポジトリで管理する |
| グローバル | `~/.claude/rules/` | 毎セッション自動 | 自分の全プロジェクト共通の決まり |

- 両方が読み込まれ、片方がもう片方を上書きしない。食い違うとどちらに従うかは決まらないので、矛盾する指示を両方に置かない
- このリポジトリを `~/.claude` に入れている場合、自分だけの rule は `rules/personal-<名前>.md` に置く（`.gitignore` 済みで、`git pull` とぶつからない）

## 足す前に確かめる

新しい rule は、次の3つをすべて満たすものだけを足す。既存の rule を直す・明確にするのはいつでもよい。

- 慣れた人でも、書いていなければ間違える
- 2回以上起きた（同じセッションで2回でもよい）
- そのまま行動に移せるほど具体的に書ける

## Rule と CLAUDE.md の使い分け

特定のトピックに閉じた具体的な指示は rule、プロジェクト全体の概要・ビルド手順・全体の方針は CLAUDE.md に書く。rule は1トピック1ファイルにし、小文字とハイフンの名前（`api-design.md`）を付ける。

### 特定のファイルだけに効かせる

```markdown
---
paths:
  - "src/api/**/*.ts"
---

# API の決まり

- すべてのエンドポイントで入力を検証する
```

`paths` を付けると、そのファイルを扱うときだけ読み込まれる。付けなければ常に読み込まれる。

### 検証方法の節

各 rule の最後に `## 検証方法` を置き、守らせ方を書く。

- **recommend**: 文書だけ。モデルが守る
- **warn**: hook・CI が警告する
- **block**: hook・CI が止める

`hook` と書くのは、その `.sh` が `hooks/` に実在し、`settings.json` に登録されているときだけにする。機構が無いのに warn・block と書かない。

## hook にするかの判断

取り消せない誤り（未コミットの変更の破棄・秘密の流出・本番操作）で、機械的に検出できるものは hook にする。取り消せる誤りは、止めて得るものと、誤検知で正しい作業を止める損を比べて決める。誤検知の量が読めない検査は、いきなり block にせず warn で入れて様子を見る。

| 検出方法 | 例 | レベル |
|---------|------|-----------|
| 固定文字列・正規表現 | 禁止コマンド、禁止パターン | warn/block |
| ファイルの有無・拡張子・件数 | 変更ファイル数の上限 | block |
| 静的解析・lint | 命名、未使用の import | warn/block |
| 意味や文脈の判断が要る | 設計の妥当性 | recommend |

hook を作る手順:

1. 同じイベント・同じ走査対象を持つ既存の hook が `hooks/` にあれば、新しく作らずそこに足す
2. 無ければ新しいスクリプトを作る（依存は grep・sed・awk のような標準の道具にする）
3. `settings.json` の該当イベントに登録する（PreToolUse: 操作の前に止める / Stop: 応答の終わりに知らせる）
4. rule の `## 検証方法` に `hook (\`xxx.sh\`: イベント, 挙動)` と書く。hook だけを頼まれても、止める理由と例外を読める rule を作る
5. hook の冒頭コメントに、登録するイベント・matcher、何を検出してどう返すかを書く

### hook の書き方の決まり

- 原則は `exit 0` のまま JSON を標準出力に出す。PreToolUse で止めるときは `hookSpecificOutput.permissionDecision: "deny"` と `permissionDecisionReason`、Stop・PostToolUse で知らせるときは `hookSpecificOutput.additionalContext` を使う
- 理由の文には、どの決まりに、どの値が、どう違反したか、どう直すかを書く。受け取るのは Claude で、「違反があります」だけでは推測で直して再び止まる
- Stop hook は冒頭で `stop_hook_active` を見て、`true` なら即 `exit 0` する（無限ループの防止。`hooks/lib/stop-hook-common.sh` の `is_stop_hook_active`）
- 同じイベントに一致した hook は並列に走り、順番は決まらない。ある hook の判定で別の hook を止める設計にしない
- 前提の道具（gh・python・jq）が無ければ、何もせず `exit 0` で降りる
- 仕様の詳細は公式の文書（https://code.claude.com/docs/en/hooks ）で確かめる

### Windows（Git Bash）でも動かす

- ホームは `${HOME:-$USERPROFILE}`、呼び出しは `bash "<パス>"` の形にする（実行権限に頼らない）
- `jq` は使わず grep・sed・awk で JSON を扱う
- `python3` は Microsoft Store へ案内するだけのスタブのことがある。`python3 -c pass` が通るかを確かめ、だめなら `python` を試す
- hook に届く `file_path` は `C:\Users\...` の `\` 区切りで届く。`/` と `\` の両方を受ける判定にする（`hooks/lib/normalize-path.sh`）
- スクリプトは LF の改行で保存する（CRLF だと bash が読めない）

### テスト

hook を直したら `bash ~/.claude/hooks/tests/run-hook-tests.sh` を流す。新しい振る舞いには、先に失敗するテストを足す。

## 書き方

- 簡潔に、具体的に書く（「適切に整形する」でなく値を書く）。理由は自明でないときだけ1行で添える
- 決めた日・人・経緯は書かない。読み手の行動を変えないため

```markdown
# ❌ 経緯は行動を変えない
- E2E は最後のマージだけで判定する（11月に話し合って決めた）

# ✅ 決まりと、自明でない理由だけ
- E2E は最後のマージだけで判定する（途中の実行は後のマージに追い越されるだけで、最後の1回と同じことしか確かめない）
```

## チェックリスト

`checklist.md` を Read する。
