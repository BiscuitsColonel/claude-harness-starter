# テスト自動化

## テストファイル配置規約（スタック別）

| スタック | 判定条件 | 配置・命名規則 |
|---------|---------|--------------|
| Spring Boot | `pom.xml`/`build.gradle` に spring-boot 依存あり | `src/test/java/` にミラー配置、`{ClassName}Test.java`。Service: `@ExtendWith(MockitoExtension.class)` + `@Mock`/`@InjectMocks`、Controller: `@WebMvcTest` + `MockMvc`、Repository: `@DataJpaTest`、統合テスト: `@SpringBootTest`。Spring Boot 4 ではスライスのテストが技術ごとの test starter に分かれ、`@WebMvcTest` には `spring-boot-starter-webmvc-test`（パッケージは `org.springframework.boot.webmvc.test.autoconfigure`）、`@DataJpaTest` には `spring-boot-starter-data-jpa-test` が要る |
| 素の Java | `pom.xml`/`build.gradle`、spring-boot 依存なし | `src/test/java/` にミラー配置、JUnit 5 + Mockito |
| Go | `go.mod` が存在 | 同パッケージに `{file}_test.go`、`testing` パッケージ、`TestXxx` 命名 |
| Python | `pytest.ini`/`pyproject.toml`/`setup.py`、または `.py` ファイル | `tests/` または同階層に `test_{module}.py`、pytest スタイル |
| JS/TS | `package.json` が存在 | `devDependencies` から vitest/jest/mocha を判別、`__tests__/` または `{file}.test.ts`/`{file}.spec.ts` |

スタックが不明な場合は推測で追加せず `AskUserQuestion` で確認する。

## フレームワーク設計パターン

| パターン | 用途 | 特徴 |
|----------|------|------|
| Page Object Model / ReusableOperator | UI抽象化 | セレクタ指定・入力・クリックのような低レベル操作を、「ログインする」のような利用者の操作単位（イベント）から分ける。シナリオはイベントだけで書き、UI が変わったら操作の定義だけを直す。PageObject は操作を画面・コンポーネント単位のクラスにまとめた形 |
| テストケース連鎖 | E2E の前処理の共有 | 先行テストの終了状態から後続を始め、共通の前処理を1回だけ実行する。先行が失敗したら後続は Skipped にする。テスト間に副作用が残ると結果を誤るので、副作用の局所化とテストデータの分離を前提にする |
