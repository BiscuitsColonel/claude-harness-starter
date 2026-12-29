# ユーザー呼び出しスキル（スラッシュコマンド）の作り方

`claude-create-skills` の SKILL.md のうち、ユーザーが `/skill-name` で呼び出すスキルに固有の差分だけをここに置く。配置スコープ・優先順位・作成前の準備は SKILL.md に、フロントマターの全フィールドは `frontmatter.md` にある。

## Skill・Rule・ユーザー呼び出しスキルの使い分け

| 観点 | 自動適用Skill | Rule | ユーザー呼び出しスキル |
|------|-------------|------|---------------------|
| **読込** | Claudeが必要時に自動 | 毎セッション自動 | ユーザーが `/` で明示呼び出し |
| **目的** | 知識・パターンの提供 | 制約・規約の強制 | ワークフローの実行 |
| **例** | `dev-testing`, `github` | `code-style.md`, `testing.md` | `/deploy`, `/fix-issue` |
| **トークン** | 必要時のみ消費 | 毎回消費 | 呼び出し時のみ消費 |

## レガシーの commands/

レガシーな `.claude/commands/{name}.md` も同じ仕組みで動く（「Custom commands have been merged into skills」）が、同名の `.claude/skills/{name}/SKILL.md` がある場合は**Skillが優先される**。`/` を入力するとプロジェクト・グローバル両方のスキルが表示される。

## 定番スキルの提案

**プロジェクトの `.claude/skills/` を確認し、以下の定番スキルが未作成であれば「〇〇スキルも作成しますか？」と提案する。**

提案する際はプロジェクトの技術スタックを事前に確認し、テンプレートの中身を具体化してから提示すること。

| スキル | 用途 | 副作用 |
|--------|------|--------|
| `/test` | テスト実行 | なし |
| `/run` | ローカル開発サーバー起動 | なし |
| `/deploy` | デプロイ | あり |
| `/review` | ドキュメント・Skills整合性レビュー | なし |

## ファイル構造

### 命名規約

- 小文字ハイフン区切り: `fix-issue/SKILL.md`, `run-tests/SKILL.md`
- ディレクトリ名 = スキル名: `deploy/SKILL.md` → `/deploy`

## フロントマター

```yaml
---
name: skill-name
description: コマンドの説明（/入力時の候補一覧に表示される）
argument-hint: "[issue-number] [priority]"
disable-model-invocation: true
---
```

各フィールドの意味は `frontmatter.md` の「SKILL.mdの構造」の表にある。

### disable-model-invocationの判断

```
副作用がある？（デプロイ、コミット、外部API呼び出し等）
  → Yes: disable-model-invocation: true（ユーザー明示呼び出しのみ）
  → No: 省略またはfalse（Claudeが必要時に自動呼び出し可）
```

## 引数の受け取り

### $ARGUMENTS（全引数）

```markdown
---
description: GitHub issueを修正する
argument-hint: "[issue-number]"
---

GitHub issue $ARGUMENTS をプロジェクトのコーディング規約に従って修正してください。
```

`/fix-issue 123` → `$ARGUMENTS` が `123` に展開される。

### $0, $1, $2（個別引数）

```markdown
---
description: コンポーネントをフレームワーク間で移行する
argument-hint: "[component-name] [from] [to]"
---

$0 コンポーネントを $1 から $2 に移行してください。
既存の振る舞いをすべて維持すること。
```

`/migrate-component SearchBar React Vue` → `$0`=SearchBar, `$1`=React, `$2`=Vue。

## アンチパターン

### 引数なしで汎用的すぎるスキル
`/do-stuff` のような何でもスキル → 具体的な目的に分割

### 巨大なスキルファイル
200行超のスキル → インデックス型に分割するか、自動適用Skillに知識を分離してスキルから参照（SKILL.md は目次にし、詳細は同じディレクトリの別ファイルに分けて SKILL.md から参照する）

## チェックリスト

### 内容

- [ ] descriptionが明確（一覧で見て何をするかわかる）
- [ ] 手順が具体的で曖昧さがない
- [ ] 完了条件が明示されている
- [ ] 副作用のあるスキルは `disable-model-invocation: true` を設定した

### デプロイ

- [ ] プロジェクトスコープ: プロジェクトリポジトリにコミット
- [ ] `/` で候補に表示されることを確認
- [ ] 実際に呼び出して動作確認

