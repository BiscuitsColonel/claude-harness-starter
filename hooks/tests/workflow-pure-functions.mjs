// workflows/verified-parallel-loop.js の純関数（機械判定ロジック）の分岐テスト。
// 関数定義を実ファイルから抽出し、一時モジュールとして import して評価するため、
// スクリプト本体と乖離しない（抽出したソースの文字列評価はしない）。
//
// 対象:
//   isWorkspaceReady   — タスク専用の作業領域が使える状態かの判定。緩めると共有ツリーで
//                        並列作業が始まり、検証結果もレビュー対象もタスクに帰属しなくなる
//   hasCodeChange      — 実行可能なコードを含む変更かの判定。「検証対象外」の自己申告の検算に使う
//   deriveVerifyResult — 検証結果の pass/fail 機械判定。楽観は疑い、悲観は尊重する
//   validateIssue      — 対応判定4分類ごとの必須情報が揃っているかの検査
//   classifyEvaluation — 承認可否・実装者が動ける項目の有無の分類
//   deriveVerdict      — 承認 / 差し戻し / エスカレーション / 再分解の最終判定。ここを誤ると
//                        未レビューの成果を無言で承認する
//   isIntegrationDone  — 統合とPR作成が本当に終わったかの判定。PR の URL が出ていない報告を
//                        成功扱いにすると「自動でPRまで作った」という虚偽の完了報告になる
//   isIntegrationVerified — 統合ブランチの検証が通ったかの判定。通らなければ横断レビューにも
//                        PR 作成にも進めない
//   isMissingRequiredTests / deriveVerifyResult(opts) — 受け入れ条件を持つタスクで、対象テストが
//                        0件実行の合格を認めない（条件の無いタスクは従来どおり）
//   findOutOfScopeFiles / applyScopeGate — allowed_paths の外を変更した成果を差し戻す
//   groupCrossReviewFindings / isRejectionEligible / applyRefutation — 横断レビューの指摘を
//                        何体が報告したかで束ね、反証役の制約①〜③で棄却・強度低下・保持を決める
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// isBlank・CODE_FILE_PATTERN は判定関数が依存するため一緒に読み込む
const TARGETS = ['isBlank', 'severityRank', 'hasCodeChange', 'hasReportedChange', 'isVerifiableAsNotApplicable', 'isWorkspaceReady', 'isMissingRequiredTests', 'deriveVerifyResult', 'isIntegrationDone', 'isIntegrationVerified', 'deriveRoundOutcome', 'validateIssue', 'validateEvaluation', 'classifyEvaluation', 'deriveVerdict',
  'normalizeStringList', 'globToRegExp', 'findOutOfScopeFiles', 'applyScopeGate',
  'groupCrossReviewFindings', 'isRejectionEligible', 'isAcceptableRefutationEvidence', 'downgradeSeverity', 'applyRefutation', 'requiresCrossReviewAction']
const SRC = readFileSync(process.argv[2], 'utf8')

const defs = []
for (const name of TARGETS) {
  const re = new RegExp(`^function ${name}\\([\\s\\S]*?\\n}`, 'm')
  const m = SRC.match(re)
  if (!m) {
    console.error(`FAIL: ${name} の定義を抽出できませんでした`)
    process.exit(1)
  }
  defs.push(m[0])
}

// 判定関数が参照する定数も併せて抽出する
const constNames = ['CODE_FILE_PATTERN', 'MAX_NO_PROGRESS_ROUNDS', 'SEVERITY_ORDER', 'SEVERITY_LEVELS', 'CROSS_REVIEW_LINE_TOLERANCE', 'HEDGE_PATTERN']
const constDefs = []
for (const name of constNames) {
  const m = SRC.match(new RegExp(`^const ${name} = .+$`, 'm'))
  if (!m) {
    console.error(`FAIL: ${name} の定義を抽出できませんでした`)
    process.exit(1)
  }
  constDefs.push(m[0])
}

const dir = mkdtempSync(join(tmpdir(), 'wf-pure-'))
const modPath = join(dir, 'pure.mjs')
writeFileSync(modPath, `${constDefs.join('\n')}\n\n${defs.join('\n\n')}\n\nexport { hasCodeChange, isWorkspaceReady, deriveVerifyResult, isIntegrationDone, isIntegrationVerified, deriveRoundOutcome, validateIssue, validateEvaluation, classifyEvaluation, deriveVerdict, findOutOfScopeFiles, applyScopeGate, groupCrossReviewFindings, isRejectionEligible, applyRefutation, requiresCrossReviewAction }\n`)
const { hasCodeChange, isWorkspaceReady, deriveVerifyResult, isIntegrationDone, isIntegrationVerified, deriveRoundOutcome, validateIssue, validateEvaluation, classifyEvaluation, deriveVerdict, findOutOfScopeFiles, applyScopeGate, groupCrossReviewFindings, isRejectionEligible, applyRefutation, requiresCrossReviewAction } = await import(`file://${modPath}`)
rmSync(dir, { recursive: true, force: true })

const WORKSPACE_CASES = [
  ['ok:true とパスが揃えば使える', { ok: true, worktree_path: '/tmp/wt/r1-t1' }, true],
  ['パスが空文字なら使わない', { ok: true, worktree_path: '' }, false],
  ['パスが空白のみなら使わない', { ok: true, worktree_path: '   ' }, false],
  ['パス未報告なら使わない', { ok: true }, false],
  ['ok:false ならパスがあっても使わない', { ok: false, worktree_path: '/tmp/wt/r1-t1' }, false],
  ['ok が文字列の "true" なら使わない（厳密比較）', { ok: 'true', worktree_path: '/tmp/wt/r1-t1' }, false],
  ['ok 未報告なら使わない', { worktree_path: '/tmp/wt/r1-t1' }, false],
  ['null は使わない（agent が落ちた場合）', null, false],
  ['undefined は使わない', undefined, false],
  ['オブジェクト以外は使わない', 'ok', false],
]

const CODE_CHANGE_CASES = [
  ['ドキュメントのみはコード変更なし', ['README.md', 'doc/adr/2026-01-01-x.md'], false],
  ['依存定義・データのみはコード変更なし', ['package.json', 'data.csv', '.editorconfig'], false],
  ['CI・アプリ設定の yaml はコードとして数える', ['.github/workflows/ci.yml', 'src/main/resources/application.yaml'], true],
  ['フロントエンドの単一ファイルコンポーネントも数える', ['src/App.vue', 'src/Page.svelte'], true],
  ['Gradle ビルドスクリプトも数える', ['build.gradle'], true],
  ['空の一覧はコード変更なし', [], false],
  ['一覧が報告されなければコード変更あり扱い（保守的）', undefined, true],
  ['配列でなければコード変更あり扱い', 'README.md', true],
  ['1件でもコードが混ざればコード変更あり', ['README.md', 'src/a.py'], true],
  ['シェルスクリプトもコードとして数える', ['hooks/x.sh'], true],
  ['Terraform もコードとして数える', ['main.tf'], true],
  ['前後の空白は無視して判定する', ['  src/a.ts  '], true],
  ['拡張子が似ていても別物は数えない', ['notes.jsx.txt'], false],
]

const VERIFY_CASES = [
  ['ドキュメントのみなら検証対象外として通す', { status: 'not_applicable', changed_files: ['README.md'] }, 'not_applicable'],
  ['コードが混ざった検証対象外の申告は却下する', { status: 'not_applicable', changed_files: ['README.md', 'src/a.py'] }, 'fail'],
  ['変更一覧の報告がない検証対象外の申告は却下する', { status: 'not_applicable' }, 'fail'],
  ['変更が0件の検証対象外の申告は却下する（コミット漏れを通さない）', { status: 'not_applicable', changed_files: [] }, 'fail'],
  ['検証手段が無ければそのまま no_tests', { status: 'no_tests', command: 'x', output_excerpt: 'y' }, 'no_tests'],
  ['悲観の自己申告は数値が揃っていても尊重する', { status: 'fail', failures: 0, exit_code: 0 }, 'fail'],
  ['unknown の自己申告は数値が揃っていても pass にしない', { status: 'unknown', failures: 0, exit_code: 0 }, 'unknown'],
  ['楽観の自己申告は failures>0 なら覆す', { status: 'pass', failures: 3, exit_code: 0 }, 'fail'],
  ['楽観の自己申告は exit_code!=0 なら覆す', { status: 'pass', failures: 0, exit_code: 1 }, 'fail'],
  ['failures=0 かつ exit_code=0 のときだけ pass', { status: 'pass', failures: 0, exit_code: 0, changed_files: ['src/a.ts'] }, 'pass'],
  ['数値が両方欠落したら unknown', { status: 'pass' }, 'unknown'],
  ['exit_code だけ欠落したら unknown', { status: 'pass', failures: 0 }, 'unknown'],
  ['failures だけ欠落したら unknown', { status: 'pass', exit_code: 0 }, 'unknown'],
  ['数値が文字列で来たら型不一致として unknown', { status: 'pass', failures: '0', exit_code: '0' }, 'unknown'],
  ['agent が落ちて null を返したら unknown（pass にしない）', null, 'unknown'],
  ['オブジェクト以外も unknown', 'pass', 'unknown'],
]

// 必須情報の不足件数で判定を確認する（disposition 別の条件付き必須）
const ISSUE_CASES = [
  ['required_in_pr は next_action と completion_check が揃えば0件',
    { disposition: 'required_in_pr', next_action: '直す', completion_check: 'テストで確認' }, 0],
  ['required_in_pr で completion_check が無ければ1件',
    { disposition: 'required_in_pr', next_action: '直す' }, 1],
  ['required_in_pr で両方無ければ2件', { disposition: 'required_in_pr' }, 2],
  ['no_action_required は evidence が必須', { disposition: 'no_action_required' }, 1],
  ['no_action_required でリスク受容を持つなら4項目が必須',
    { disposition: 'no_action_required', evidence: '根拠', accepted_risk: {} }, 4],
  ['follow_up_required は4項目が必須', { disposition: 'follow_up_required' }, 4],
  ['human_decision_required は質問と選択肢2つが必須', { disposition: 'human_decision_required' }, 2],
  ['human_decision_required で選択肢が1つなら1件',
    { disposition: 'human_decision_required', decision_question: 'どちら？', decision_options: ['A'] }, 1],
  ['human_decision_required で選択肢が2つ以上なら0件',
    { disposition: 'human_decision_required', decision_question: 'どちら？', decision_options: ['A', 'B'] }, 0],
]

// 受け入れ条件ごとの判定（criteria_results）の不足件数。第2引数は受け入れ条件の件数。
// 評価役が条件を確かめずに「指摘なし」と返しても承認されないよう、条件ごとに PASS・FAIL・NOT_CHECKED と
// 証拠（NOT_CHECKED なら確かめられなかった理由）を必須にする
const evalWith = results => ({ task_signal: 'CONTINUE', issues: [], ...(results === undefined ? {} : { criteria_results: results }) })
const CRITERIA_VALIDATE_CASES = [
  ['条件2件がどれも証拠つきなら0件',
    [evalWith([{ index: 1, status: 'PASS', evidence: 'test/refund.test.ts:12' }, { index: 2, status: 'FAIL', evidence: 'テストが無い' }]), 2], 0],
  ['条件が無ければ criteria_results が無くても0件（後方互換）', [evalWith(undefined), 0], 0],
  ['条件2件で criteria_results が無ければ2件', [evalWith(undefined), 2], 2],
  ['条件2件で1件だけ返せば1件', [evalWith([{ index: 1, status: 'PASS', evidence: 'x' }]), 2], 1],
  ['証拠の無い PASS は1件', [evalWith([{ index: 1, status: 'PASS', evidence: '' }]), 1], 1],
  ['理由の無い NOT_CHECKED は1件', [evalWith([{ index: 1, status: 'NOT_CHECKED', evidence: '  ' }]), 1], 1],
  ['決めた3値以外の status は1件', [evalWith([{ index: 1, status: 'OK', evidence: 'x' }]), 1], 1],
  ['番号が範囲外の判定は条件を埋めない', [evalWith([{ index: 3, status: 'PASS', evidence: 'x' }]), 1], 1],
]

// 承認可否の最終判定。classifyEvaluation と deriveVerdict を通した結果を見る
const VERDICT_CASES = [
  ['受け入れ条件がどれも PASS なら承認',
    { evaluation: evalWith([{ index: 1, status: 'PASS', evidence: 'a' }, { index: 2, status: 'PASS', evidence: 'b' }]), errors: [] }, 'APPROVE'],
  ['FAIL の条件が残れば、指摘が無くても差し戻す',
    { evaluation: evalWith([{ index: 1, status: 'PASS', evidence: 'a' }, { index: 2, status: 'FAIL', evidence: 'b' }]), errors: [] }, 'REJECT'],
  ['確かめられなかった条件だけが残れば、承認せず人へ回す',
    { evaluation: evalWith([{ index: 1, status: 'NOT_CHECKED', evidence: '実機が要る' }]), errors: [] }, 'ESCALATE'],
  ['FAIL と NOT_CHECKED が両方あれば、先に実装者へ差し戻す',
    { evaluation: evalWith([{ index: 1, status: 'FAIL', evidence: 'a' }, { index: 2, status: 'NOT_CHECKED', evidence: 'b' }]), errors: [] }, 'REJECT'],
  ['指摘なし・不備なしなら承認', { evaluation: { task_signal: 'CONTINUE', issues: [] }, errors: [] }, 'APPROVE'],
  ['対応必須の指摘が残れば差し戻し',
    { evaluation: { task_signal: 'CONTINUE', issues: [{ disposition: 'required_in_pr', title: 'x', next_action: 'a', completion_check: 'b' }] }, errors: [] }, 'REJECT'],
  ['人間の判断のみが残れば差し戻さずエスカレーション',
    { evaluation: { task_signal: 'CONTINUE', issues: [{ disposition: 'human_decision_required', title: 'x', decision_question: 'q', decision_options: ['A', 'B'] }] }, errors: [] }, 'ESCALATE'],
  ['対応不要だけなら承認',
    { evaluation: { task_signal: 'CONTINUE', issues: [{ disposition: 'no_action_required', title: 'x', evidence: 'e' }] }, errors: [] }, 'APPROVE'],
  ['別途対応で参照先が確定していれば承認',
    { evaluation: { task_signal: 'CONTINUE', issues: [{ disposition: 'follow_up_required', title: 'x', follow_up_reference: '#1' }] }, errors: [] }, 'APPROVE'],
  ['別途対応で参照先が未確定なら差し戻し',
    { evaluation: { task_signal: 'CONTINUE', issues: [{ disposition: 'follow_up_required', title: 'x' }] }, errors: [] }, 'REJECT'],
  ['再評価後も必須情報が欠けた指摘は承認しない',
    { evaluation: { task_signal: 'CONTINUE', issues: [{ disposition: 'no_action_required', title: 'x' }] }, errors: [{ index: 0 }] }, 'REJECT'],
  ['BACK は分解の見直しへ', { evaluation: { task_signal: 'BACK', issues: [] }, errors: [] }, 'BACK'],
  ['ESCALATE は指摘が無くてもエスカレーション', { evaluation: { task_signal: 'ESCALATE', issues: [] }, errors: [] }, 'ESCALATE'],
]

const INTEGRATION_CASES = [
  ['検証の報告が無ければ完了扱いにしない', { ok: true, pr_url: 'https://github.com/o/r/pull/1' }, false],
  ['URL が空文字なら完了扱いにしない', { ok: true, pr_url: '' }, false],
  ['URL が空白のみなら完了扱いにしない', { ok: true, pr_url: '   ' }, false],
  ['URL 未報告なら完了扱いにしない', { ok: true, integration_branch: 'feature/parallel-loop-integration' }, false],
  ['ok:false なら URL があっても完了扱いにしない', { ok: false, pr_url: 'https://github.com/o/r/pull/1' }, false],
  ['ok が文字列の "true" なら完了扱いにしない（厳密比較）', { ok: 'true', pr_url: 'https://github.com/o/r/pull/1' }, false],
  ['null は完了扱いにしない（統合を実行しなかった場合を含む）', null, false],
  ['undefined は完了扱いにしない', undefined, false],
  ['オブジェクト以外は完了扱いにしない', 'ok', false],
  ['統合後の検証が失敗していれば完了扱いにしない',
    { ok: true, pr_url: 'https://github.com/o/r/pull/1', verify_failures: 2, verify_exit_code: 1 }, false],
  ['統合後の検証の終了コードが非0なら完了扱いにしない',
    { ok: true, pr_url: 'https://github.com/o/r/pull/1', verify_exit_code: 1 }, false],
  ['取り込んだタスクを報告しなければ完了扱いにしない（フィールドを省くだけで検算を素通りさせない）',
    { ok: true, pr_url: 'https://github.com/o/r/pull/1', verify_failures: 0, verify_exit_code: 0 }, false],
  ['検証対象が無い理由を書けば完了できる',
    { ok: true, pr_url: 'https://github.com/o/r/pull/1', verify_skipped_reason: 'ドキュメントのみ', merged_tasks: ['docs'] }, true],
  ['検証の件数だけを報告して終了コードを省いた場合は完了扱いにしない',
    { ok: true, pr_url: 'https://github.com/o/r/pull/1', verify_failures: 0, merged_tasks: ['A'] }, false],
  ['検証の終了コードだけを報告して件数を省いた場合は完了扱いにしない',
    { ok: true, pr_url: 'https://github.com/o/r/pull/1', verify_exit_code: 0, merged_tasks: ['A'] }, false],
  ['1本も取り込めていなければ完了扱いにしない',
    { ok: true, pr_url: 'https://github.com/o/r/pull/1', verify_exit_code: 0, verify_failures: 0, merged_tasks: [] }, false],
  ['取り込みがあり検証も通っていれば完了',
    { ok: true, pr_url: 'https://github.com/o/r/pull/1', verify_exit_code: 0, verify_failures: 0, merged_tasks: ['A'] }, true],
]

// 変更が1件も無い成果を承認まで通さない（コミット漏れ・差分の取り方の誤り）
const VERIFY_EMPTY_CHANGE_CASES = [
  ['変更0件で合格を申告しても却下する',
    { status: 'pass', exit_code: 0, failures: 0, changed_files: [] }, 'fail'],
  // フィールドを省く・配列以外を返す・空文字だけ返すことで検算を素通りできないこと
  ['変更一覧を省略した合格は却下する（省略で検算を素通りさせない）',
    { status: 'pass', exit_code: 0, failures: 0 }, 'fail'],
  ['変更一覧が配列でない合格は却下する',
    { status: 'pass', exit_code: 0, failures: 0, changed_files: 'src/a.ts' }, 'fail'],
  ['空文字だけの変更一覧は報告なしとして却下する',
    { status: 'pass', exit_code: 0, failures: 0, changed_files: [''] }, 'fail'],
  ['空白だけの変更一覧も却下する',
    { status: 'pass', exit_code: 0, failures: 0, changed_files: ['   '] }, 'fail'],
  ['検証対象外の申告も省略なら却下する',
    { status: 'not_applicable' }, 'fail'],
  ['数値が揃わない場合は変更一覧より先に unknown とする（差し戻しの理由を取り違えない）',
    { status: 'pass', failures: 0 }, 'unknown'],
  ['変更0件なら検証対象外の申告も却下する（既存の経路）',
    { status: 'not_applicable', changed_files: [] }, 'fail'],
  ['検証手段が無い申告は変更0件でも no_tests のまま扱う（差し戻す理由が別）',
    { status: 'no_tests', changed_files: [] }, 'no_tests'],
  ['変更が報告されていれば従来どおり合格にする',
    { status: 'pass', exit_code: 0, failures: 0, changed_files: ['src/a.ts'] }, 'pass'],
]

const ROUND_CASES = [
  ['未実行キューが残っていれば続ける', { noProgressRounds: 0, pendingCount: 3, backlogCount: 0, orchestratorDone: true }, 'continue'],
  ['再分解待ちが残っていれば続ける', { noProgressRounds: 0, pendingCount: 0, backlogCount: 1, orchestratorDone: true }, 'continue'],
  ['done でも残作業があれば続ける', { noProgressRounds: 1, pendingCount: 2, backlogCount: 0, orchestratorDone: true }, 'continue'],
  ['残作業ゼロ かつ done なら終了', { noProgressRounds: 0, pendingCount: 0, backlogCount: 0, orchestratorDone: true }, 'stop-done'],
  ['残作業ゼロでも done でなければ続ける', { noProgressRounds: 1, pendingCount: 0, backlogCount: 0, orchestratorDone: false }, 'continue'],
  ['進捗なしが2回続いたら打ち切る', { noProgressRounds: 2, pendingCount: 5, backlogCount: 0, orchestratorDone: false }, 'stop-no-progress'],
  ['進捗なしの打ち切りは残作業より優先する', { noProgressRounds: 3, pendingCount: 9, backlogCount: 2, orchestratorDone: false }, 'stop-no-progress'],
  ['進捗なし1回では打ち切らない', { noProgressRounds: 1, pendingCount: 0, backlogCount: 0, orchestratorDone: false }, 'continue'],
]

// 統合ブランチの検証だけを見る判定。PR の URL を要求しない点が isIntegrationDone との境界
const INTEGRATION_VERIFIED_CASES = [
  ['検証が通り取り込みがあれば URL が無くても統合済み',
    { ok: true, verify_exit_code: 0, verify_failures: 0, merged_tasks: ['A'] }, true],
  ['同じ入力でも出口全体（PR 作成まで）としては未完了',
    { ok: true, verify_exit_code: 0, verify_failures: 0, merged_tasks: ['A'], _done: true }, false],
  ['統合後の検証が失敗していれば統合済みにしない',
    { ok: true, verify_exit_code: 1, verify_failures: 2, merged_tasks: ['A'] }, false],
  ['検証の報告が無ければ統合済みにしない',
    { ok: true, merged_tasks: ['A'] }, false],
  ['取り込みが0件なら統合済みにしない',
    { ok: true, verify_exit_code: 0, verify_failures: 0, merged_tasks: [] }, false],
  ['null は統合済みにしない', null, false],
]

// 受け入れ条件の有無で判定が変わる境界。同じ報告が、条件なしでは pass・条件ありでは fail になる
const CODE_PASS = { status: 'pass', exit_code: 0, failures: 0, changed_files: ['src/a.ts'] }
const REQUIRED_TESTS_CASES = [
  ['条件なし: total=0 でも従来どおり pass（後方互換）', [{ ...CODE_PASS, total: 0 }, undefined], 'pass'],
  ['条件あり: total=0 は fail（0件実行の green を認めない）', [{ ...CODE_PASS, total: 0 }, { requireTests: true }], 'fail'],
  ['条件なし: total 未報告でも従来どおり pass', [CODE_PASS, undefined], 'pass'],
  ['条件あり: total 未報告は fail（省いて素通りさせない）', [CODE_PASS, { requireTests: true }], 'fail'],
  ['条件あり: total=1 なら pass（境界の1件）', [{ ...CODE_PASS, total: 1 }, { requireTests: true }], 'pass'],
  ['条件あり: requireTests が文字列の "true" なら課さない（厳密比較）', [{ ...CODE_PASS, total: 0 }, { requireTests: 'true' }], 'pass'],
  ['条件あり: コードを含まない変更は total=0 でも pass', [{ status: 'pass', exit_code: 0, failures: 0, total: 0, changed_files: ['docs/a.md'] }, { requireTests: true }], 'pass'],
  ['条件あり: ドキュメントのみの検証対象外は従来どおり通す', [{ status: 'not_applicable', changed_files: ['docs/a.md'] }, { requireTests: true }], 'not_applicable'],
  ['条件あり: 失敗は失敗のまま', [{ ...CODE_PASS, failures: 1, total: 3 }, { requireTests: true }], 'fail'],
]

// 範囲外判定。allowed_paths の有無・glob の境界で結果が変わる入力を並べる
const OUT_OF_SCOPE_CASES = [
  ['allowed_paths なしは制限しない（後方互換）', [['src/a.ts', 'infra/main.tf'], undefined], []],
  ['allowed_paths が空配列なら制限しない', [['src/a.ts'], []], []],
  ['allowed_paths が空文字だけなら制限しない', [['src/a.ts'], ['  ']], []],
  ['許可内だけなら範囲外なし', [['src/billing/a.ts', 'src/billing/sub/b.ts'], ['src/billing/**']], []],
  ['許可外が1件混ざれば列挙する', [['src/billing/a.ts', 'src/auth/b.ts'], ['src/billing/**']], ['src/auth/b.ts']],
  ['* はディレクトリをまたがない', [['src/a.ts', 'src/sub/a.ts'], ['src/*.ts']], ['src/sub/a.ts']],
  ['**/ はゼロ個のディレクトリにも一致する', [['README.md', 'a/b/c.md', 'a/b/c.ts'], ['**/*.md']], ['a/b/c.ts']],
  ['ワイルドカードなしはディレクトリ指定として配下に一致する', [['docs/a.md', 'docs2/a.md'], ['docs']], ['docs2/a.md']],
  ['末尾スラッシュもディレクトリ指定', [['docs/x/y.md', 'docsx.md'], ['docs/']], ['docsx.md']],
  ['ワイルドカードなしのファイル指定は前方一致にしない', [['src/a.ts', 'src/a.tsx'], ['src/a.ts']], ['src/a.tsx']],
  ['先頭の ./ は無視して突き合わせる', [['./src/a.ts'], ['./src/**']], []],
  ['? は1文字に一致する', [['v1.sql', 'v10.sql'], ['v?.sql']], ['v10.sql']],
  ['. はリテラルとして扱う（任意文字にしない）', [['srcXa.ts'], ['src.a.ts']], ['srcXa.ts']],
]

const SCOPE_GATE_CASES = [
  ['検証通過でも範囲外があれば out_of_scope', ['pass', ['src/auth/b.ts'], ['src/billing/**']], 'out_of_scope'],
  ['検証対象外でも範囲外があれば out_of_scope', ['not_applicable', ['README.md'], ['docs/**']], 'out_of_scope'],
  ['検証失敗は失敗の理由を優先する', ['fail', ['src/auth/b.ts'], ['src/billing/**']], 'fail'],
  ['allowed_paths が無ければ検証結果をそのまま返す', ['pass', ['src/auth/b.ts'], undefined], 'pass'],
  ['範囲内なら検証結果をそのまま返す', ['pass', ['src/billing/a.ts'], ['src/billing/**']], 'pass'],
]

// 横断レビューの束ね方。reporters の数（1体か複数か）が棄却可否の境界になる
const f = (file, line, extra = {}) => ({ title: 't', description: 'd', evidence: 'e', severity: 'major', fix_cost: 'high', file, line_start: line, line_end: line, ...extra })
const GROUP_CASES = [
  ['別観点が同じ行を指摘したら1件に束ねて2体とする',
    [{ lens: 'A', findings: [f('src/a.ts', 10)] }, { lens: 'B', findings: [f('src/a.ts', 10)] }], [[2]]],
  ['許容幅（3行）以内なら同じ箇所として束ねる',
    [{ lens: 'A', findings: [f('src/a.ts', 10)] }, { lens: 'B', findings: [f('src/a.ts', 13)] }], [[2]]],
  ['許容幅を1行超えたら別の箇所',
    [{ lens: 'A', findings: [f('src/a.ts', 10)] }, { lens: 'B', findings: [f('src/a.ts', 14)] }], [[1], [1]]],
  ['別ファイルなら同じ行番号でも別の箇所',
    [{ lens: 'A', findings: [f('src/a.ts', 10)] }, { lens: 'B', findings: [f('src/b.ts', 10)] }], [[1], [1]]],
  ['同じ観点が同じ箇所を2件出しても報告者は1体',
    [{ lens: 'A', findings: [f('src/a.ts', 10), f('src/a.ts', 11)] }], [[1]]],
  ['行番号の無い指摘は同じファイルの指摘と束ねる（安全側）',
    [{ lens: 'A', findings: [f('src/a.ts', 10)] }, { lens: 'B', findings: [f('src/a.ts', undefined)] }], [[2]]],
  ['結果なしの観点（null）は数えない',
    [{ lens: 'A', findings: [f('src/a.ts', 10)] }, { lens: 'B', findings: null }], [[1]]],
]

const g1 = { located: true, reporters: ['A'], fix_costs: ['high'], severity: 'major' }
const ELIGIBLE_CASES = [
  ['1体のみ かつ 修正コスト高なら棄却を検討できる', g1, true],
  ['2体が報告したら棄却の対象外', { ...g1, reporters: ['A', 'B'], fix_costs: ['high', 'high'] }, false],
  ['修正コストが低ければ棄却の対象外', { ...g1, fix_costs: ['low'] }, false],
  ['同じ観点の指摘に low が1件でも混ざれば対象外', { ...g1, fix_costs: ['high', 'low'] }, false],
  ['箇所が特定できない指摘は対象外（誰と重なるか判定できない）', { ...g1, located: false }, false],
  ['null は対象外', null, false],
]

// 反証の適用。制約①（対象）・②（根拠）・③（白黒不明は保持）それぞれの境界
const REFUTE_CASES = [
  ['対象の指摘をコード行の根拠で棄却する',
    [g1, { verdict: 'reject', evidence_kind: 'code_line', evidence: 'src/a.ts:42 で既に lock を同じ順で取っている' }], 'rejected'],
  ['テスト出力を根拠にした棄却も認める',
    [g1, { verdict: 'reject', evidence_kind: 'test_output', evidence: 'ConcurrencyTest: 2 passed, 0 failed' }], 'rejected'],
  ['2体が報告した指摘は根拠が揃っていても棄却しない',
    [{ ...g1, reporters: ['A', 'B'], fix_costs: ['high', 'high'] }, { verdict: 'reject', evidence_kind: 'code_line', evidence: 'src/a.ts:42' }], 'kept'],
  ['修正コストが低い指摘は根拠が揃っていても棄却しない',
    [{ ...g1, fix_costs: ['low'] }, { verdict: 'reject', evidence_kind: 'code_line', evidence: 'src/a.ts:42' }], 'kept'],
  ['推測の語を含む根拠では棄却せず強度を下げる',
    [g1, { verdict: 'reject', evidence_kind: 'code_line', evidence: 'おそらく src/a.ts:42 で処理済み' }], 'downgraded'],
  ['英語の推測語も根拠として認めない',
    [g1, { verdict: 'reject', evidence_kind: 'code_line', evidence: 'src/a.ts:42 probably handles it' }], 'downgraded'],
  ['引用したコードの識別子に推測語が含まれるだけなら棄却を認める（単語境界）',
    [g1, { verdict: 'reject', evidence_kind: 'code_line', evidence: 'src/a.ts:42 if (mightOverflow) return' }], 'rejected'],
  ['理由側に推測の語があっても棄却しない',
    [g1, { verdict: 'reject', evidence_kind: 'code_line', evidence: 'src/a.ts:42', reason: 'たぶん問題ない' }], 'downgraded'],
  ['コード行と称してパス:行が無ければ棄却しない',
    [g1, { verdict: 'reject', evidence_kind: 'code_line', evidence: 'ロック順は統一されている' }], 'downgraded'],
  ['根拠の種類が none なら棄却しない',
    [g1, { verdict: 'reject', evidence_kind: 'none', evidence: 'src/a.ts:42' }], 'downgraded'],
  ['白黒不明（uncertain）は消さずに強度を下げる',
    [g1, { verdict: 'uncertain', evidence_kind: 'none', evidence: '' }], 'downgraded'],
  ['反証役が支持すればそのまま残す',
    [g1, { verdict: 'keep', evidence_kind: 'code_line', evidence: 'src/a.ts:42' }], 'kept'],
  ['判定が返らなければそのまま残す', [g1, null], 'kept'],
]

const ACTION_CASES = [
  ['major の保持は対応が必要', { status: 'kept', severity: 'major' }, true],
  ['critical の保持は対応が必要', { status: 'kept', severity: 'critical' }, true],
  ['強度を下げて minor になったものは PR 本文に載せるだけ', { status: 'downgraded', severity: 'minor' }, false],
  ['critical から下げた major は対応が必要のまま', { status: 'downgraded', severity: 'major' }, true],
  ['棄却したものは対応不要', { status: 'rejected', severity: 'critical' }, false],
]

let pass = 0
let fail = 0
function run(prefix, cases, fn) {
  for (const [name, input, expected] of cases) {
    const actual = fn(input)
    if (actual === expected) {
      console.log(`PASS: ${prefix} ${name}`)
      pass++
    } else {
      console.log(`FAIL: ${prefix} ${name} — expected=${expected} actual=${actual} input=${JSON.stringify(input)}`)
      fail++
    }
  }
}

run('isWorkspaceReady:', WORKSPACE_CASES, isWorkspaceReady)
run('hasCodeChange:', CODE_CHANGE_CASES, hasCodeChange)
run('deriveVerifyResult:', VERIFY_CASES, deriveVerifyResult)
run('deriveVerifyResult(変更0件):', VERIFY_EMPTY_CHANGE_CASES, deriveVerifyResult)
run('isIntegrationDone:', INTEGRATION_CASES, isIntegrationDone)
run('deriveRoundOutcome:', ROUND_CASES, deriveRoundOutcome)
run('validateIssue:', ISSUE_CASES, issue => validateIssue(issue).length)
run('validateEvaluation(受け入れ条件):', CRITERIA_VALIDATE_CASES, ([e, n]) => validateEvaluation(e, n).length)
run('deriveVerdict:', VERDICT_CASES, c => deriveVerdict(c.evaluation, classifyEvaluation(c.evaluation, c.errors)))
run('isIntegrationVerified:', INTEGRATION_VERIFIED_CASES, c => {
  if (c && c._done) {
    const { _done, ...rest } = c
    return isIntegrationDone(rest)
  }
  return isIntegrationVerified(c)
})
run('deriveVerifyResult(受け入れ条件):', REQUIRED_TESTS_CASES, ([v, opts]) => deriveVerifyResult(v, opts))
run('findOutOfScopeFiles:', OUT_OF_SCOPE_CASES.map(([n, i, e]) => [n, i, JSON.stringify(e)]), ([files, allowed]) => JSON.stringify(findOutOfScopeFiles(files, allowed)))
run('applyScopeGate:', SCOPE_GATE_CASES, ([r, files, allowed]) => applyScopeGate(r, files, allowed).result)
// 期待値は「各グループの報告者数」の並び。比較のため JSON 文字列にする
run('groupCrossReviewFindings:', GROUP_CASES.map(([n, i, e]) => [n, i, JSON.stringify(e)]),
  reports => JSON.stringify(groupCrossReviewFindings(reports).map(g => [g.reporters.length])))
run('isRejectionEligible:', ELIGIBLE_CASES, isRejectionEligible)
run('applyRefutation:', REFUTE_CASES, ([g, j]) => applyRefutation(g, j).status)
run('applyRefutation(強度):', [
  ['白黒不明なら major を minor に下げる', [g1, { verdict: 'uncertain', evidence_kind: 'none', evidence: '' }], 'minor'],
  ['nitpick はそれ以上下げない', [{ ...g1, severity: 'nitpick' }, { verdict: 'uncertain', evidence_kind: 'none', evidence: '' }], 'nitpick'],
  ['保持なら強度を変えない', [g1, { verdict: 'keep', evidence_kind: 'none', evidence: '' }], 'major'],
], ([g, j]) => applyRefutation(g, j).severity)
run('requiresCrossReviewAction:', ACTION_CASES, requiresCrossReviewAction)

console.log(`\n==== ${pass} passed, ${fail} failed ====`)
process.exit(fail > 0 ? 1 : 0)
