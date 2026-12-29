# Step 1: プロジェクトの `CLAUDE.md` を作る

まずリポジトリから読める候補を集める。

```bash
ROOT=$(git rev-parse --show-toplevel)

# 使っている言語・ツール
ls "${ROOT}"/package.json "${ROOT}"/pom.xml "${ROOT}"/build.gradle* "${ROOT}"/go.mod "${ROOT}"/pyproject.toml "${ROOT}"/pubspec.yaml 2>/dev/null

# 目的の候補（README の冒頭と GitHub のリポジトリの説明）
head -10 "${ROOT}/README.md" 2>/dev/null
gh repo view --json description,name --jq '"\(.name): \(.description)"' 2>/dev/null

# 正しい情報の在処の候補（仕様・API の定義・DB のスキーマ）
[ -d "${ROOT}/docs" ] && echo "候補: docs/"
find "${ROOT}" -maxdepth 3 \( -name "openapi*.yaml" -o -name "openapi*.yml" -o -name "swagger.yaml" -o -name "*.graphql" -o -name "*.proto" \) -not -path '*/node_modules/*' 2>/dev/null | head -5
find "${ROOT}" -maxdepth 3 -type d \( -name migration -o -name migrations \) -not -path '*/node_modules/*' 2>/dev/null | head -5
```

集めた候補を見せて、AskUserQuestion で4問までにまとめて確かめる。ゼロから聞かず、候補が合っているかを聞く。

- 目的: 候補の文で合っているか。候補が無いときだけ一から聞く
- 正しい情報の在処: 候補のほかに、判断の根拠にするファイルがあるか
- 守る決まり: コードからは分からない、このプロジェクトの決まり（例: 金額は整数の円で持つ、削除は論理削除だけ）
- 壊れたときに高くつく箇所: 戻せないデータ、送ったら取り消せない処理、漏れたら困る個人情報など。4問に収まらなければ、決まりの問いとまとめる

`${ROOT}/CLAUDE.md` か `${ROOT}/.claude/CLAUDE.md` が既にあれば、下の雛形の節のうち、同じ主旨の節が無いものだけを足す。どちらも無ければ `${ROOT}/CLAUDE.md` を次の雛形で作る。答えが得られなかった節は `{…}` のまま残し、終わりの報告に書く。

```markdown
# {プロジェクト名}

## 目的
{このプロジェクトが何のためにあるかを1文で}

## 正しい情報の在処
判断の根拠にするのは次のファイルだけにする。生成物やキャッシュは根拠にしない。

- 仕様: {例: docs/spec/}
- DB のスキーマ: {例: db/migrations/}
- API の定義: {例: openapi.yaml}
- 検証環境と結合試験: `test/README.md`（環境の URL・アカウントの置き場所・流すコマンド）、`test/flows.md`（業務ごとの画面操作の順）

## 守る決まり
詳しくは `.claude/rules/` にある。

- {このプロジェクトの決まりを箇条書きで}

## 確認を要する操作
次に触れる変更は、着手する前に利用者に確かめる。

- {例: ログイン・権限、DB のスキーマの変更、API の形の変更、本番環境の操作、決済のような外部サービスとの連携}

## 壊れたときに高くつく箇所
壊れたら誰に何が起きるか。ここに挙げた箇所に触れる変更は、テストと確認を厚くする。

- {例: 請求の確定処理（送った請求は取り消せない）、会員の住所と電話番号（漏れると個人情報の事故になる）}

想定しない脅威も書く。書かないと、社員しか使わない画面にまで入力の検査を重ねてしまう。

- {例: 管理画面は運営者だけが VPN の内側から使うので、外部からの悪意ある入力は想定しない}

## ブランチの使い方
{例: main から feature/* を切り、PR で main へ入れる。リポジトリの実際のブランチと履歴に合わせる}

## 技術と動かし方
- 言語: {検出した値}
- フレームワーク: {検出した値}
- テスト: {例: `npm test`}
- 動かして確かめる: {手元で起動するコマンドと、画面か API を1つ通す手順。例: `npm run dev` → http://localhost:3000 を開く}。コミットの前に、テストに加えてこれで変更を動かす
```

`test/README.md`・`test/flows.md` を置かないリポジトリ（Step 4 を飛ばしたとき）では、「検証環境と結合試験」の行を消す。
