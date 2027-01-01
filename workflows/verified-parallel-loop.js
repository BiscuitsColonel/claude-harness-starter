// タスクの内容に固有の規律（テストコマンド・カバレッジ基準・レビュー観点の詳細・命名規約等）は
// ここには書かない。対象リポジトリの CLAUDE.md・.claude/rules/・skill 側が正であり、
// 本スクリプトは「どう回すか」（分解・隔離・並列・検証ゲート・機械判定・予算・統合・エスカレーション）だけを定義する
export const meta = {
  name: 'verified-parallel-loop',
  description: 'タスクを動的分解し、タスクごとに隔離した作業領域で作業→検証→レビューを並列に回し、承認済みの成果を1本のPRにまとめるループ',
  phases: [
    { title: 'Orchestrate' },
    { title: 'Setup' },
    { title: 'Implement' },
    { title: 'Verify' },
    { title: 'Evaluate' },
    { title: 'Integrate' },
    { title: 'CrossReview' },
    { title: 'Refute' },
    { title: 'Publish' },
  ],
}

// Workflow の args にオブジェクトを渡しても文字列化されるケースが確認されている
// (Claude Code既知の問題、GitHub issue #5504 と同種の可能性)。オブジェクト・
// JSON文字列・単純文字列のいずれで渡されても goal を取り出せるようにする
let goal = args
// PR の作成先（統合先）ブランチ。未指定ならリポジトリの慣習から Integrate 側で決めさせる
let baseBranch = null
// false を渡すと Integrate（統合ブランチ・push・PR作成）を行わず、各タスクのブランチを
// 返り値の workspaces に載せて終わる。成果を人に見せてから取り込む工程で使う。未指定は true（PR 作成まで自動）
let doIntegrate = true
// true を渡すと最初の分解までで止まり、タスク一覧と実行用の args を返して終わる。
// 作業ツリーは作らず、ファイルも変更しない。長いループを流す前に分割の粒度・base・
// integrate を人が確かめるための入り方（Claude Code の plan モードで起動しても同じ
// 位置で止まるが、こちらは通常モードでも効く）
let dryRun = false
if (typeof goal === 'string') {
  try {
    const parsed = JSON.parse(goal)
    if (parsed && typeof parsed === 'object') {
      goal = parsed.goal
      if (typeof parsed.base === 'string') baseBranch = parsed.base
      if (parsed.integrate === false) doIntegrate = false
      if (parsed.dry_run === true) dryRun = true
    }
  } catch (e) {
    // JSONでなければ goal そのものが目標文字列
  }
} else if (goal && typeof goal === 'object') {
  if (typeof goal.base === 'string') baseBranch = goal.base
  if (goal.integrate === false) doIntegrate = false
  if (goal.dry_run === true) dryRun = true
  goal = goal.goal
}
// 目標がファイルへのパスとして渡された場合は、その中身を目標として読む。
// ワークフローが起動するサブエージェントはこの会話を引き継がないため、目標文字列だけが
// 唯一の伝達経路になる。長い目標をスラッシュコマンドの引数に打たずに済ませる入口で、
// 目標を書いたファイルを人が用意して渡す。
// スクリプト自身はファイルを読めないため、読み取り専用のエージェントを1つ使う
if (typeof goal === 'string' && /^[~/][^\s]*$/.test(goal.trim())) {
  const goalPath = goal.trim()
  phase('Orchestrate')
  const handoff = await agent(
    `${goalPath} を読み、その中身をそのまま goal に入れて found: true を返してください。\n` +
    'stat で得た更新時刻も written_at に入れてください。\n' +
    'ファイルが存在しない・空の場合は found: false と reason を返してください。' +
    '中身を推測で補ったり、リポジトリの状態から目標を創作したりしないこと。',
    {
      label: 'read-goal-file',
      phase: 'Orchestrate',
      schema: {
        type: 'object',
        properties: {
          found: { type: 'boolean' },
          goal: { type: 'string' },
          written_at: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['found'],
      },
    }
  )
  if (handoff && handoff.found === true && typeof handoff.goal === 'string' && handoff.goal.trim() !== '') {
    goal = handoff.goal.trim()
    log(`目標をファイルから読み込みました（${isBlank(handoff.written_at) ? '時刻不明' : handoff.written_at} に保存）: ${goal}`)
  } else {
    throw new Error(`目標ファイル ${goalPath} を読めませんでした（${handoff && handoff.reason ? handoff.reason : '理由未報告'}）。目標を直接渡すか、ファイルの内容を確認してください`)
  }
}
if (!goal || typeof goal !== 'string') {
  throw new Error('goal が指定されていません。/verified-parallel-loop <目標> または /verified-parallel-loop <目標を書いたファイルのパス> のように実行するか、Workflow ツールの args に目標の文字列(または {goal: "...", base: "develop", integrate: false})を渡してください')
}

const ORCHESTRATOR_SCHEMA = {
  type: 'object',
  properties: {
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          description: { type: 'string' },
          // 受け入れ条件。Implement はまずこれに対応するテストを書き（解釈違いをここで表に出す）、
          // Verify は対象テストが1件も走っていない合格を認めない。省略したタスクは従来どおり扱う
          acceptance_criteria: { type: 'array', items: { type: 'string' } },
          // このタスクが変更してよいパス（リポジトリルート相対の glob）。Verify が返す changed_files を
          // findOutOfScopeFiles で突き合わせ、範囲外の変更があれば差し戻す。省略したタスクは制限しない
          allowed_paths: { type: 'array', items: { type: 'string' } },
        },
        required: ['description'],
      },
    },
    done: { type: 'boolean' },
  },
  required: ['tasks', 'done'],
}

const ACCEPTED_RISK_SCHEMA = {
  type: 'object',
  properties: {
    decision_maker: { type: 'string' },
    trigger_condition: { type: 'string' },
    impact: { type: 'string' },
    rationale: { type: 'string' },
    reconsideration_condition: { type: 'string' },
  },
}

// disposition 別の条件付き必須(completion_check, follow_up_reference 等)は
// JSON Schema の if/then に頼らず validateIssue() でスクリプト側検証する
const ISSUE_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    description: { type: 'string' },
    evidence: { type: 'string' },
    severity: { type: 'string', enum: ['critical', 'major', 'minor', 'nitpick'] },
    disposition: { type: 'string', enum: ['required_in_pr', 'no_action_required', 'follow_up_required', 'human_decision_required'] },
    next_action: { type: 'string' },
    completion_check: { type: 'string' },
    follow_up_reference: { type: 'string' },
    follow_up_owner: { type: 'string' },
    non_blocking_rationale: { type: 'string' },
    decision_question: { type: 'string' },
    decision_options: { type: 'array', items: { type: 'string' } },
    accepted_risk: ACCEPTED_RISK_SCHEMA,
  },
  required: ['title', 'description', 'evidence', 'severity', 'disposition', 'next_action'],
}

const EVAL_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    issues: { type: 'array', items: ISSUE_SCHEMA },
    // 受け入れ条件ごとの判定。指摘の有無だけで承認すると、条件を確かめずに「問題なし」と返した評価も通るため、
    // 条件のあるタスクでは1件ずつ返させ、証拠（NOT_CHECKED なら確かめられなかった理由）を validateEvaluation が検査する
    criteria_results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer' },
          status: { type: 'string', enum: ['PASS', 'FAIL', 'NOT_CHECKED'] },
          evidence: { type: 'string' },
        },
        required: ['index', 'status', 'evidence'],
      },
    },
    task_signal: { type: 'string', enum: ['CONTINUE', 'BACK', 'ESCALATE'] },
    escalation_reason: { type: 'string' },
    back_reason: { type: 'string' },
  },
  required: ['issues', 'task_signal'],
}

// タスク専用の作業領域。これを持たせないと、並列タスクが同一ツリーを編集して
// git diff も検証結果もタスクに帰属しなくなる（作業・検証・レビューの全てが汚れる）
const WORKSPACE_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    worktree_path: { type: 'string' },
    branch: { type: 'string' },
    // 作業ツリーを切った起点。Verify と Integrate がこのブランチの変更だけを見るために使う
    base_commit: { type: 'string' },
    // タスク専用の実行環境を有効にする方法（環境変数の export・設定ファイルの指定等）。
    // 後続の Implement・Verify にそのまま渡す。共有資源を分ける必要が無ければ空でよい
    env_activation: { type: 'string' },
    // このタスクのために新規作成した外部資源（DB・スキーマ・ディレクトリ等）。
    // 実行後に人が片付けられるよう返り値へ載せる
    env_resources: { type: 'array', items: { type: 'string' } },
    error: { type: 'string' },
  },
  required: ['ok'],
}

// 検証実行による決定論ゲート（Evaluate の前段）。LLM レビューの前にここで落とすことで、
// 検証が通っていない成果に reviewer を消費させない。
const VERIFY_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['pass', 'fail', 'no_tests', 'not_applicable', 'unknown'] },
    command: { type: 'string' },
    exit_code: { type: 'integer' },
    total: { type: 'integer' },
    failures: { type: 'integer' },
    failed_tests: { type: 'array', items: { type: 'string' } },
    output_excerpt: { type: 'string' },
    // not_applicable の自己申告を検算するために使う。報告が無ければ検算できないので
    // コード変更ありとして扱う（検証を走らせる側に倒す）
    changed_files: { type: 'array', items: { type: 'string' } },
  },
  // changed_files を必須にする。省略できると decideVerifyResult の検算を素通りできる
  required: ['status', 'output_excerpt', 'changed_files'],
}

// 承認済みタスクの成果を1本の統合ブランチにまとめ、そのブランチで検証するフェーズ。
// push と PR 作成は横断レビューの後の Publish が行う（横断レビューの指摘を PR 本文に載せるため）。
// 人間に残すのは PR のレビューとマージだけなので、ここが失敗したら成果は各ブランチに
// 残したまま人間へ回す（マージ自体は自動化しない）
const INTEGRATION_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    integration_branch: { type: 'string' },
    // 統合ブランチを切った起点。横断レビューは <base_commit>..<integration_branch> の差分を見る
    base_commit: { type: 'string' },
    merged_tasks: { type: 'array', items: { type: 'string' } },
    conflicted_tasks: { type: 'array', items: { type: 'string' } },
    // 作業前に本体の作業ツリーに残っていた未コミットの変更。統合には含めないが、
    // 統合後の検証はその作業ツリーで走るため PR 本文に載せる
    uncommitted_files: { type: 'array', items: { type: 'string' } },
    // 統合ブランチに対する検証の実出力。人が受け取るのはマージ結果なので、
    // タスク単位で通っていたことだけを根拠に PR を出さない
    verify_command: { type: 'string' },
    verify_exit_code: { type: 'integer' },
    verify_failures: { type: 'integer' },
    // 統合ブランチに検証対象が無い場合だけ、数値の代わりに理由を書かせる
    verify_skipped_reason: { type: 'string' },
    error: { type: 'string' },
  },
  // merged_tasks は成否に関わらず報告させる（省略で「中身の無い PR」の検算を
  // 素通りできないようにする。1本も取り込めなかった場合は空配列を返させる）
  required: ['ok', 'merged_tasks'],
}

// 横断レビュー: 全タスクを統合した差分に対して、タスク単位のレビューでは見えない欠陥
// （全ロック取得箇所を並べないと分からないデッドロック、経路ごとに認可がずれる等）を拾う。
// 観点名だけを汎用に置き、詳細基準は対象リポジトリの定義に従わせる（冒頭コメントの方針）
const CROSS_REVIEW_LENSES = [
  {
    key: 'spec',
    title: '仕様突合',
    focus: '目標と各タスクの受け入れ条件を、統合後の差分と1件ずつ突き合わせる。満たされていない条件、' +
      'タスク同士で解釈が食い違っている箇所、条件に無い振る舞いの追加を探す',
  },
  {
    key: 'concurrency',
    title: '並行性（ロック・整合性）',
    focus: '差分全体からロック・トランザクション・排他制御を取得する箇所をすべて列挙し、取得順序がタスク間で' +
      '逆転していないか（デッドロック）、トランザクション境界をまたいで整合性が崩れないか、同時実行・再送で' +
      '二重処理にならないか（冪等性）を見る。単一タスクのレビューでは見えない、タスクをまたぐ組み合わせを優先する',
  },
  {
    key: 'authz',
    title: '認可（権限チェック・識別子階層による分離）',
    focus: '差分が追加・変更した入口（API・画面・バッチ・メッセージ受信）をすべて列挙し、実行者×対象×操作で同じ' +
      '認可規則が全経路に効いているかを見る。テナント等の識別子階層（テナント→企業→加盟店→利用者のような階層）の' +
      'キーが問い合わせ・更新の条件に必ず入っているか、別テナント・別階層のデータに届く経路が無いかを含める',
  },
  {
    key: 'completeness',
    title: '機能完結性（導線・事後処理）',
    focus: '追加した機能が呼び出し元・ルーティング・DI 登録・設定・マイグレーションまでつながって実際に到達できるか、' +
      '完了時・失敗時の事後処理（通知・監査ログ・状態遷移・後始末・ロールバック）が揃っているかを見る。' +
      'タスクごとに作られた部品が統合後に配線されていない箇所を探す',
  },
]

const CROSS_REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          // 根拠。コードの該当行（パス:行）か、実行した検証の出力
          evidence: { type: 'string' },
          // リポジトリルート相対のパスと、統合ブランチ上の行番号。複数レビュアーが同じ箇所を
          // 指摘したかをスクリプト側で判定する（groupCrossReviewFindings）ために使う
          file: { type: 'string' },
          line_start: { type: 'integer' },
          line_end: { type: 'integer' },
          severity: { type: 'string', enum: ['critical', 'major', 'minor', 'nitpick'] },
          // 修正コスト。反証役が棄却を検討してよいのは high かつ1体のみが報告した指摘だけ
          fix_cost: { type: 'string', enum: ['low', 'high'] },
          suggested_fix: { type: 'string' },
        },
        required: ['title', 'description', 'evidence', 'severity', 'fix_cost'],
      },
    },
  },
  required: ['findings'],
}

// 反証役の判定。棄却が成立するかはスクリプト側（applyRefutation）で検算する
const REFUTATION_SCHEMA = {
  type: 'object',
  properties: {
    judgements: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          // reject = 誤りだと示せた / keep = 指摘が正しい / uncertain = 白黒が付かない
          verdict: { type: 'string', enum: ['reject', 'keep', 'uncertain'] },
          // 棄却の根拠の種類。コードの該当行かテスト出力以外は棄却の根拠として認めない
          evidence_kind: { type: 'string', enum: ['code_line', 'test_output', 'none'] },
          evidence: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['id', 'verdict', 'evidence_kind', 'evidence'],
      },
    },
  },
  required: ['judgements'],
}

// 統合ブランチの push と PR 作成。横断レビューの結果を本文に載せるため、統合・検証とは分ける
const PUBLISH_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    pr_url: { type: 'string' },
    base: { type: 'string' },
    error: { type: 'string' },
  },
  required: ['ok'],
}

// 目標が達成されるまでラウンドを回し続ける。抜けるのは次の4つ:
//   1. やることが無くなった（未実行キューが空 + 再分解待ちが空 + オーケストレーターが done）
//   2. 進捗が止まった（MAX_NO_PROGRESS_ROUNDS ラウンド連続で1件も承認されない）
//   3. 残作業があるのにオーケストレーターがタスクを出さなかった（再分解待ちはエスカレーションへ移す）
//   4. MAX_ROUNDS_SAFETY に到達した
// 2 の判定が無いと、人間の判断が必要なタスクや検証手段を用意できないタスクが
// 出続けた場合に永久に回る。1 以外で抜けた場合は stopReason に理由が入り stoppedEarly: true で返る。
//
// MAX_ROUNDS_SAFETY は最終防波堤。Workflow ランタイムの上限は1実行あたり1000エージェントで、
// 上限に当たると出口（Integrate 以降）も返り値も失われるため、最悪ケースが上限側に収まる値にする。
// タスク1件の反復は「レビュー差し戻し < MAX_ITERATIONS_PER_TASK かつ 検証差し戻し <
// MAX_VERIFY_ATTEMPTS_PER_TASK」の間だけ続くので最大 3 + 2 - 1 = 4 回で、エージェント数が最大になるのは
// 検証通過の反復3回（Implement 1 + Verify 1 + Evaluate 最大2 = 4）と検証失敗の反復1回（2）の組み合わせ。
//   1タスク:   Setup 1 + 4×3 + 2 = 15
//   1ラウンド: Orchestrate 1 + 15 × MAX_TASKS_PER_ROUND(5) = 76
//   ループ:    76 × MAX_ROUNDS_SAFETY(10) = 760
//   出口:      目標ファイル読み取り 1 + Integrate 1 + 横断レビュー CROSS_REVIEW_LENSES(4) + 反証 1 + Publish 1 = 8
// 合計 768 で上限 1000 に収まる。20ラウンドにすると 1528 になり先にランタイム上限に当たる
const MAX_ROUNDS_SAFETY = 10
const MAX_NO_PROGRESS_ROUNDS = 2
const MAX_TASKS_PER_ROUND = 5
const MAX_ITERATIONS_PER_TASK = 3
// 検証手段の不在がこの回数連続したら、用意できない事情があると見てエスカレーションする
const MAX_NO_TESTS_STREAK = 2
// 検証の差し戻しはレビュー反復とは別に数える。ループ条件は両方の AND なので、
// 検証に2回失敗した時点で（レビューに回さずに）そのタスクを打ち切って人へ渡す
// ＝2ストライクでエスカレーションする設計。レビューの反復回数を検証の失敗で削らないための
// 分離であり、検証を通らない成果を reviewer に見せないための打ち切りでもある
const MAX_VERIFY_ATTEMPTS_PER_TASK = 2

const MAX_EVAL_ATTEMPTS = 2
const SEVERITY_ORDER = { critical: 0, major: 1, minor: 2, nitpick: 3 }
// 強度を下げるときの段階（反証で白黒が付かなかった指摘は消さずに1段下げて残す）
const SEVERITY_LEVELS = ['critical', 'major', 'minor', 'nitpick']
// 横断レビューで「同じ箇所の指摘」とみなす行の近さ。広く取るほど同一扱いが増え、
// 「1体のみが報告」に当たる指摘が減る（＝棄却できる指摘が減る安全側）
const CROSS_REVIEW_LINE_TOLERANCE = 3
// 推測を表す語。反証の根拠にこれが含まれていたら棄却の根拠として認めない。英語は単語境界で囲む
// （根拠に引用したコードの識別子 mightOverflow・isLikelyDuplicate に当てて正当な棄却を落とさないため）
const HEDGE_PATTERN = /おそらく|恐らく|たぶん|多分|思われ|と思う|かもしれ|可能性が|はず|\b(?:probably|likely|maybe|might|perhaps|presumably)\b/i

function isBlank(v) {
  return typeof v !== 'string' || v.trim() === ''
}

// 実装者の報告から「受け入れ条件の解釈が分かれる」の段落（次の空行まで）だけを取り出す。
// レビューには報告文を渡さない（実装者の見方に引きずられ、差分を読まずに主張を追認するため）が、
// 解釈の分かれは人の判断に回すので、その段落だけは渡す
function extractInterpretationNote(report) {
  if (typeof report !== 'string') return ''
  const start = report.indexOf('受け入れ条件の解釈が分かれる')
  if (start < 0) return ''
  const rest = report.slice(start)
  const end = rest.search(/\n[ \t]*\n/)
  return (end < 0 ? rest : rest.slice(0, end)).trim()
}

function severityRank(s) {
  return SEVERITY_ORDER[s] === undefined ? 9 : SEVERITY_ORDER[s]
}

function sortBySeverity(issues) {
  return issues.slice().sort((a, b) => severityRank(a.severity) - severityRank(b.severity))
}

// disposition 別の条件付き必須をスクリプト側で検証し、不足メッセージの配列を返す
function validateIssue(issue) {
  const errors = []
  if (issue.disposition === 'required_in_pr') {
    if (isBlank(issue.next_action)) errors.push('required_in_pr: next_action(具体的なネクストアクション)が未記載')
    if (isBlank(issue.completion_check)) errors.push('required_in_pr: completion_check(完了確認方法)が未記載')
  } else if (issue.disposition === 'no_action_required') {
    if (isBlank(issue.evidence)) errors.push('no_action_required: evidence(一次情報に基づく根拠)が未記載')
    if (issue.accepted_risk) {
      if (isBlank(issue.accepted_risk.decision_maker)) errors.push('no_action_required(リスク受容): accepted_risk.decision_maker が未記載')
      if (isBlank(issue.accepted_risk.trigger_condition)) errors.push('no_action_required(リスク受容): accepted_risk.trigger_condition が未記載')
      if (isBlank(issue.accepted_risk.impact)) errors.push('no_action_required(リスク受容): accepted_risk.impact が未記載')
      if (isBlank(issue.accepted_risk.rationale)) errors.push('no_action_required(リスク受容): accepted_risk.rationale が未記載')
    }
  } else if (issue.disposition === 'follow_up_required') {
    if (isBlank(issue.next_action)) errors.push('follow_up_required: next_action(別タスクへの切り出し等、具体的なアクション)が未記載')
    if (isBlank(issue.follow_up_reference)) errors.push('follow_up_required: follow_up_reference(Issue番号・後続タスク等の参照先)が未記載')
    if (isBlank(issue.follow_up_owner)) errors.push('follow_up_required: follow_up_owner(担当先)が未記載')
    if (isBlank(issue.non_blocking_rationale)) errors.push('follow_up_required: non_blocking_rationale(先へ進めてよい根拠)が未記載')
  } else if (issue.disposition === 'human_decision_required') {
    if (isBlank(issue.decision_question)) errors.push('human_decision_required: decision_question(判断すべき質問)が未記載')
    const options = Array.isArray(issue.decision_options) ? issue.decision_options.filter(o => !isBlank(o)) : []
    if (options.length < 2) errors.push('human_decision_required: decision_options に選択肢を2つ以上記載する')
  }
  return errors
}

// 評価全体を検証し {index, title, disposition, message} の配列を返す。
// criteriaCount は受け入れ条件の件数で、1件以上なら条件ごとの判定（criteria_results）を必須にする
function validateEvaluation(evaluation, criteriaCount = 0) {
  const errors = []
  evaluation.issues.forEach((issue, index) => {
    for (const message of validateIssue(issue)) {
      errors.push({ index, title: issue.title || '(無題)', disposition: issue.disposition, message: `issues[${index}]「${issue.title || '(無題)'}」: ${message}` })
    }
  })
  const results = Array.isArray(evaluation.criteria_results) ? evaluation.criteria_results : []
  for (let n = 1; n <= criteriaCount; n++) {
    const r = results.find(x => x && x.index === n)
    let message = null
    if (!r) message = '判定が無い。PASS・FAIL・NOT_CHECKED のどれかと証拠を返す'
    else if (!['PASS', 'FAIL', 'NOT_CHECKED'].includes(r.status)) message = `status「${r.status}」は使えない。PASS・FAIL・NOT_CHECKED のどれかにする`
    else if (isBlank(r.evidence)) {
      message = r.status === 'NOT_CHECKED'
        ? 'NOT_CHECKED の理由（なぜこの作業領域で確かめられないか）が未記載'
        : `${r.status} の証拠（テストの file:line・実行したコマンドと結果）が未記載`
    }
    if (message) errors.push({ index: -1, title: `(受け入れ条件 ${n})`, disposition: 'criteria', message: `criteria_results の受け入れ条件 ${n}: ${message}` })
  }
  if (evaluation.task_signal === 'ESCALATE' && isBlank(evaluation.escalation_reason)) {
    errors.push({ index: -1, title: '(task_signal)', disposition: 'ESCALATE', message: 'task_signal=ESCALATE: escalation_reason(エスカレーション理由)が未記載' })
  }
  return errors
}

// 構造化 issues + 検証結果から完了判定に使う分類を作る
function classifyEvaluation(evaluation, validationErrors) {
  const issues = evaluation.issues
  const invalidIndexes = new Set(validationErrors.map(e => e.index))
  const requiredInPr = issues.filter(i => i.disposition === 'required_in_pr')
  const humanDecision = issues.filter(i => i.disposition === 'human_decision_required')
  const followUps = issues.filter(i => i.disposition === 'follow_up_required')
  const incompleteFollowUps = followUps.filter(i => isBlank(i.follow_up_reference))
  // 再評価後も必須情報が不足した issue は承認根拠を欠くため完了扱いにしない
  // (human_decision_required の不足はエスカレーション経路で扱うため分ける)
  const invalidNonHuman = issues.filter((i, idx) => invalidIndexes.has(idx) && i.disposition !== 'human_decision_required')
  const blockingIssues = requiredInPr.concat(humanDecision)
  // FAIL の条件は実装者が直せる。NOT_CHECKED は作業領域で確かめられなかった条件で、実装者に直せる物が
  // 無いので、ほかに差し戻す項目が無ければ人へ回す（確かめていない条件を承認に数えない）
  const results = Array.isArray(evaluation.criteria_results) ? evaluation.criteria_results : []
  const failedCriteria = results.filter(r => r && r.status === 'FAIL')
  const notCheckedCriteria = results.filter(r => r && r.status === 'NOT_CHECKED')
  const approvable = blockingIssues.length === 0 && incompleteFollowUps.length === 0 && validationErrors.length === 0
    && failedCriteria.length === 0 && notCheckedCriteria.length === 0
  const implementerActionable = requiredInPr.length > 0 || incompleteFollowUps.length > 0 || invalidNonHuman.length > 0 || failedCriteria.length > 0
  return { requiredInPr, humanDecision, followUps, incompleteFollowUps, invalidNonHuman, blockingIssues, failedCriteria, notCheckedCriteria, approvable, implementerActionable }
}

// verdictLog の可読性のため、人間向け報告用の4値 enum を導出する
function deriveVerdict(evaluation, classification) {
  if (evaluation.task_signal === 'ESCALATE') return 'ESCALATE'
  if (evaluation.task_signal === 'BACK') return 'BACK'
  if (classification.approvable) return 'APPROVE'
  // 実装者が動ける項目が1件もない(=人間判断のみ残る)場合、反復しても収束しないため
  // 差し戻さずエスカレーションする
  return classification.implementerActionable ? 'REJECT' : 'ESCALATE'
}

function formatIssueBlock(issue) {
  const lines = [`- [${issue.severity}] ${issue.title}`]
  lines.push(`  指摘: ${issue.description}`)
  lines.push(`  根拠: ${issue.evidence}`)
  if (!isBlank(issue.next_action)) lines.push(`  ネクストアクション: ${issue.next_action}`)
  if (!isBlank(issue.completion_check)) lines.push(`  完了確認: ${issue.completion_check}`)
  return lines.join('\n')
}

// REJECT 時に実装者へ渡す feedback を構造化 issues から組み立てる
// criteria は受け入れ条件の文の配列（criteria_results の index は1始まり）
function criterionText(criteria, index) {
  return Array.isArray(criteria) && criteria[index - 1] ? criteria[index - 1] : `(受け入れ条件 ${index})`
}

function buildFeedback(classification, criteria = []) {
  const sections = []
  if (classification.failedCriteria && classification.failedCriteria.length > 0) {
    sections.push('【満たしていない受け入れ条件】\n' +
      classification.failedCriteria.map(r => `- ${r.index}. ${criterionText(criteria, r.index)}\n  根拠: ${r.evidence}`).join('\n'))
  }
  if (classification.requiredInPr.length > 0) {
    sections.push('【この成果物の中で対応が必要】\n' + sortBySeverity(classification.requiredInPr).map(formatIssueBlock).join('\n'))
  }
  if (classification.incompleteFollowUps.length > 0) {
    sections.push(
      '【別途対応(参照先未確定のため未完了扱い)】この成果物の中で対応するか、Issue作成等で参照先・担当先を確定してください。\n' +
      sortBySeverity(classification.incompleteFollowUps).map(formatIssueBlock).join('\n')
    )
  }
  const covered = new Set(classification.requiredInPr.concat(classification.incompleteFollowUps))
  const leftoverInvalid = classification.invalidNonHuman.filter(i => !covered.has(i))
  if (leftoverInvalid.length > 0) {
    sections.push(
      '【レビュー出力の必須情報不足(保守的に「この成果物の中で対応が必要」として扱う)】\n' +
      sortBySeverity(leftoverInvalid).map(formatIssueBlock).join('\n')
    )
  }
  if (classification.humanDecision.length > 0) {
    sections.push(
      '【人間の判断待ち(作業での解決は不要。関連箇所を変更する場合のみ考慮)】\n' +
      classification.humanDecision.map(i => `- ${i.title}: ${i.decision_question || '(質問未記載)'}`).join('\n')
    )
  }
  return sections.join('\n\n')
}

// 検証結果を agent の自己申告 status ではなく数値フィールドから機械判定する。
// Workflow スクリプトからシェルを直接実行できないため、テスト実行自体は agent に委ねる
// しかなく、Stop hook でシェル実行する verify.sh のような完全な決定論性は得られない。
// ここで担保できるのは「pass と称するには failures=0 と exit_code=0 の両方を提示させる」
// ことと、数値が欠けた報告を pass にしないことの2点である。
// Setup が返した作業ツリー情報が使える状態かを判定する。ここを緩めると共有ツリーで
// 並列実装が始まり、テスト結果もレビュー対象もタスクに帰属しなくなるため、
// ok の厳密な true とパスの実在報告が揃わない限り通さない
function isWorkspaceReady(workspace) {
  if (!workspace || typeof workspace !== 'object') return false
  if (workspace.ok !== true) return false
  return !isBlank(workspace.worktree_path)
}

// ラウンドを続けるかの判定。「終わっていないのに終了」と「永久に回る」の両方を防ぐ必要が
// あるため、条件を1箇所に集約して純関数として検証する。
//   pendingCount  未実行キューの残り（1ラウンドの上限を超えて持ち越した分）
//   backlogCount  タスク分解の見直しが必要と判定され、再分解待ちのタスク
//   noProgressRounds 1件も承認されなかったラウンドの連続回数
function deriveRoundOutcome({ noProgressRounds, pendingCount, backlogCount, orchestratorDone }) {
  if (noProgressRounds >= MAX_NO_PROGRESS_ROUNDS) return 'stop-no-progress'
  if (pendingCount > 0 || backlogCount > 0) return 'continue'
  return orchestratorDone ? 'stop-done' : 'continue'
}

// 出口全体（統合・検証・PR 作成）の自己申告を検算する。PR の URL が出ていない報告を成功扱いに
// すると「自動でPRまで作った」という虚偽の完了報告になるため、統合の検算に加えて pr_url を要求する
function isIntegrationDone(integration) {
  if (!isIntegrationVerified(integration)) return false
  return !isBlank(integration.pr_url)
}

// Integrate（統合と統合ブランチでの検証）の自己申告を検算する。ここを通らない統合ブランチは
// 横断レビューにも Publish（push・PR 作成）にも進めない
function isIntegrationVerified(integration) {
  if (!integration || typeof integration !== 'object') return false
  if (integration.ok !== true) return false
  if (typeof integration.verify_failures === 'number' && integration.verify_failures > 0) return false
  if (typeof integration.verify_exit_code === 'number' && integration.verify_exit_code !== 0) return false
  // 統合ブランチの検証は「数値で報告する」か「対象が無い理由を書く」かのどちらかを要求する。
  // 報告が無いことを許すと、検証を走らせずに PR を出す抜け道になる（タスク単位の Verify では
  // changed_files で検算して塞いでいる穴が、出口に開いたままになる）
  // タスク単位の検証（deriveVerifyResult）は failures=0 と exit_code=0 の両方を要求する。
  // 出口だけ片方でよいことにすると、片方を省くだけで検算を素通りできる
  const verified = typeof integration.verify_exit_code === 'number' && typeof integration.verify_failures === 'number'
  if (!verified && isBlank(integration.verify_skipped_reason)) return false
  // 取り込んだタスクの報告が無い・空なら中身の無い PR になる。
  // 未報告を許すとフィールドを省くだけでこの検算を素通りできる
  return Array.isArray(integration.merged_tasks) && integration.merged_tasks.length > 0
}

// 実行可能なコードとして扱う拡張子。ドキュメント・設定のみの変更を検証対象外にする判定に使う
const CODE_FILE_PATTERN = /\.(java|kt|kts|gradle|go|py|rb|rs|ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|astro|dart|c|cc|cpp|h|hpp|cs|php|swift|scala|sh|bash|zsh|ps1|sql|tf|ya?ml)$/i

// not_applicable（テストの対象にならない変更）の自己申告を検算する。「テストを書きたくないから
// 対象外」という抜け道を塞ぐため、報告された変更一覧に実行可能なコードが1件も無いことを確かめる。
// 報告が無い場合はコード変更ありとみなす（検証を走らせる側に倒す）
function hasCodeChange(files) {
  if (!Array.isArray(files)) return true
  return files.some(f => typeof f === 'string' && CODE_FILE_PATTERN.test(f.trim()))
}

// 変更一覧が「実在する変更を報告している」と言えるか。配列であることと、
// 空文字だけでないことの両方を要求する（省略・非配列・[''] を通さない）
function hasReportedChange(files) {
  return Array.isArray(files) && files.some(f => typeof f === 'string' && f.trim() !== '')
}

// 「検証対象外」を認めてよいのは、変更が実在してそのどれもコードでない場合だけ。
// 変更ファイルが1件も報告されないケース（コミットし忘れ・差分の取り方の誤り）を
// not_applicable として通すと、何も作られていない成果が承認まで抜ける
function isVerifiableAsNotApplicable(files) {
  return hasReportedChange(files) && !hasCodeChange(files)
}

// 楽観は疑い、悲観は尊重する。status:'pass' + failures>0 は fail に落とす一方、
// status:'fail' + failures=0/exit_code=0 も fail のまま扱う（検証前のビルド失敗・
// コンパイルエラー・ハーネス自体の異常など、こちらがパースできない失敗を見ている場合がある）
// opts.requireTests は受け入れ条件を持つタスクで立てる。そのタスクでコードを変えたのに
// 対象テストが1件も実行されていない（total が 0・未報告）合格は fail にする。受け入れ条件の
// 無いタスクは従来どおり total を見ない（lint だけが検証手段の変更を巻き添えにしないため）
function deriveVerifyResult(v, opts) {
  // agent が落ちて null を返した場合も pass にはしない
  if (!v || typeof v !== 'object') return 'unknown'
  // ドキュメント・設定のみの変更は検証対象外として先へ通す（コードが混ざっていれば却下）
  if (v.status === 'not_applicable') {
    return isVerifiableAsNotApplicable(v.changed_files) ? 'not_applicable' : 'fail'
  }
  if (v.status === 'no_tests') return 'no_tests'
  if (v.status === 'fail') return 'fail'
  // 数値が揃っていても、agent 自身が確信を持てないと言うなら pass にはしない
  if (v.status === 'unknown') return 'unknown'
  const failures = typeof v.failures === 'number' ? v.failures : null
  const exitCode = typeof v.exit_code === 'number' ? v.exit_code : null
  if (failures !== null && failures > 0) return 'fail'
  if (exitCode !== null && exitCode !== 0) return 'fail'
  if (failures === 0 && exitCode === 0) {
    // 数値は揃っているが変更が1件も報告されていない = コミット漏れ・差分の取り方の誤り。
    // 「空配列なら fail」ではなく「実在する変更の報告が無ければ fail」とする。前者だと
    // フィールドを省く・配列以外を返すだけで素通りできた（出口の isIntegrationDone は
    // 同じ理由で報告そのものを必須にしている。タスク単位だけ緩いのは非対称だった）
    if (!hasReportedChange(v.changed_files)) return 'fail'
    if (isMissingRequiredTests(v, opts)) return 'fail'
    return 'pass'
  }
  // 数値が取れない = 実際に検証された保証がないため、保守的に unknown(pass にしない)
  return 'unknown'
}

// 受け入れ条件を持つタスクで、コード変更があるのに対象テストが1件も実行されていないか。
// 「0件実行で green」を合格にすると、受け入れ条件を何も確かめていない成果が承認まで抜ける。
// total の未報告も0件と同じに扱う（省くだけで検算を素通りさせない）
function isMissingRequiredTests(v, opts) {
  if (!opts || opts.requireTests !== true) return false
  if (!v || typeof v !== 'object') return false
  if (!hasCodeChange(v.changed_files)) return false
  return !(typeof v.total === 'number' && v.total > 0)
}

// オーケストレーターが返した文字列配列を正規化する（非配列・空文字・空白のみを落とす）。
// 結果が空なら「その指定が無い」として従来の動作に戻す
function normalizeStringList(v) {
  if (!Array.isArray(v)) return []
  return v.filter(s => typeof s === 'string' && s.trim() !== '').map(s => s.trim())
}

// allowed_paths の1パターンを正規表現にする。* はパス区切りをまたがず、** はまたぐ。
// ワイルドカードを含まないパターンは、そのファイル自身とその配下（ディレクトリ指定）に一致させる
function globToRegExp(glob) {
  let g = glob.trim().replace(/^\.\//, '')
  if (g.endsWith('/')) g = `${g}**`
  const hasWildcard = /[*?]/.test(g)
  let re = ''
  for (let i = 0; i < g.length; i++) {
    const c = g[i]
    if (c === '*') {
      if (g[i + 1] === '*') {
        // **/ はゼロ個以上のディレクトリ、末尾などの ** は任意の文字列
        if (g[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        } else {
          re += '.*'
          i += 1
        }
      } else {
        re += '[^/]*'
      }
    } else if (c === '?') {
      re += '[^/]'
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(hasWildcard ? `^${re}$` : `^${re}(?:/.*)?$`)
}

// 変更ファイルのうち allowed_paths のどれにも一致しないものを返す。allowed_paths が無い
// （省略・空・非配列）タスクは制限しない（従来どおり）。変更一覧が配列でない場合の扱いは
// deriveVerifyResult 側（報告なしは fail）に任せ、ここでは範囲外を作らない
function findOutOfScopeFiles(changedFiles, allowedPaths) {
  const patterns = normalizeStringList(allowedPaths)
  if (patterns.length === 0) return []
  if (!Array.isArray(changedFiles)) return []
  const regexes = patterns.map(globToRegExp)
  return changedFiles
    .filter(f => typeof f === 'string' && f.trim() !== '')
    .map(f => f.trim().replace(/^\.\//, ''))
    .filter(f => !regexes.some(re => re.test(f)))
}

// 検証結果に変更範囲のゲートを重ねる。検証を通った（pass / not_applicable）成果でも、
// 許可パスの外を変えていれば out_of_scope として差し戻す。検証で落ちている成果はその理由を優先する
function applyScopeGate(verifyResult, changedFiles, allowedPaths) {
  const outOfScope = findOutOfScopeFiles(changedFiles, allowedPaths)
  if (outOfScope.length > 0 && (verifyResult === 'pass' || verifyResult === 'not_applicable')) {
    return { result: 'out_of_scope', outOfScope }
  }
  return { result: verifyResult, outOfScope }
}

// 横断レビューの指摘を「同じ箇所の指摘」ごとにまとめ、何体のレビュアーが報告したかを数える。
// reports は [{ lens, findings }]。同じファイルで行範囲が CROSS_REVIEW_LINE_TOLERANCE 以内に
// 重なれば同じ箇所とみなす。行番号の無い指摘は同じファイルの指摘すべてとまとめる（まとめすぎは
// 「複数体が報告」側に倒れ、棄却できる指摘が減るだけなので安全側）。ファイルの無い指摘は誰と
// 重なるかを判定できないので located: false とし、棄却の対象にしない（isRejectionEligible）
function groupCrossReviewFindings(reports) {
  const items = []
  for (const report of Array.isArray(reports) ? reports : []) {
    if (!report || !Array.isArray(report.findings)) continue
    for (const f of report.findings) {
      if (!f || typeof f !== 'object') continue
      const file = isBlank(f.file) ? null : f.file.trim().replace(/^\.\//, '')
      const start = typeof f.line_start === 'number' ? f.line_start : null
      const end = typeof f.line_end === 'number' ? f.line_end : start
      items.push({ lens: report.lens, finding: f, file, start, end })
    }
  }
  const parent = items.map((_, i) => i)
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])))
  const near = (a, b) => {
    if (a.file === null || b.file === null || a.file !== b.file) return false
    if (a.start === null || b.start === null) return true
    return a.start <= b.end + CROSS_REVIEW_LINE_TOLERANCE && b.start <= a.end + CROSS_REVIEW_LINE_TOLERANCE
  }
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (near(items[i], items[j])) parent[find(j)] = find(i)
    }
  }
  const byRoot = new Map()
  items.forEach((item, i) => {
    const root = find(i)
    if (!byRoot.has(root)) byRoot.set(root, [])
    byRoot.get(root).push(item)
  })
  return [...byRoot.values()].map((members, idx) => {
    const reporters = [...new Set(members.map(m => m.lens))]
    const severity = members
      .map(m => m.finding.severity)
      .sort((a, b) => severityRank(a) - severityRank(b))[0]
    return {
      id: `X${idx + 1}`,
      file: members[0].file,
      located: members[0].file !== null,
      reporters,
      severity: SEVERITY_LEVELS.includes(severity) ? severity : 'major',
      fix_costs: members.map(m => m.finding.fix_cost),
      findings: members.map(m => ({ lens: m.lens, ...m.finding })),
    }
  })
}

// 反証役が棄却を検討してよい指摘か（制約①）。「1体のみが報告」かつ「修正コストが高い」の両方を
// 満たすものだけ。複数体が同じ箇所を指摘したものは、反証に回しても指摘側が正しかった実績がある
function isRejectionEligible(group) {
  if (!group || group.located !== true) return false
  if (!Array.isArray(group.reporters) || group.reporters.length !== 1) return false
  return Array.isArray(group.fix_costs) && group.fix_costs.length > 0 && group.fix_costs.every(c => c === 'high')
}

// 反証の根拠として認めるか（制約②）。コードの該当行（パス:行）かテスト出力に限り、推測の語を含むものは認めない
function isAcceptableRefutationEvidence(judgement) {
  if (!judgement || typeof judgement !== 'object') return false
  if (isBlank(judgement.evidence)) return false
  if (HEDGE_PATTERN.test(judgement.evidence) || (!isBlank(judgement.reason) && HEDGE_PATTERN.test(judgement.reason))) return false
  if (judgement.evidence_kind === 'code_line') return /[^\s:]+:\d+/.test(judgement.evidence)
  return judgement.evidence_kind === 'test_output'
}

function downgradeSeverity(severity) {
  const i = SEVERITY_LEVELS.indexOf(severity)
  if (i < 0) return 'minor'
  return SEVERITY_LEVELS[Math.min(i + 1, SEVERITY_LEVELS.length - 1)]
}

// 反証の結果を指摘へ適用する。棄却が成立するのは制約①の対象で、反証役が reject を返し、
// 根拠が制約②を満たす場合だけ。reject でも根拠が足りない・uncertain なら白黒不明として
// 消さずに強度を1段下げて残す（制約③）。対象外の指摘は反証役が何を返しても残す
function applyRefutation(group, judgement) {
  const severity = group && typeof group.severity === 'string' ? group.severity : 'major'
  if (!isRejectionEligible(group)) return { status: 'kept', severity, note: '棄却の対象外（複数体が報告・修正コストが低い・箇所が特定できない）' }
  if (!judgement || typeof judgement !== 'object') return { status: 'kept', severity, note: '反証の判定なし' }
  if (judgement.verdict === 'reject' && isAcceptableRefutationEvidence(judgement)) {
    return { status: 'rejected', severity, note: `反証で棄却: ${judgement.evidence}` }
  }
  if (judgement.verdict === 'reject' || judgement.verdict === 'uncertain') {
    return { status: 'downgraded', severity: downgradeSeverity(severity), note: `白黒不明のため強度を下げて保持（${isBlank(judgement.evidence) ? '根拠なし' : judgement.evidence}）` }
  }
  return { status: 'kept', severity, note: '反証役も指摘を支持' }
}

// 横断レビューの指摘のうち、人の対応が要るものとして escalated に積むもの。
// 棄却されたものと、強度を下げた結果 minor 以下になったものは PR 本文に載せるだけにする
function requiresCrossReviewAction(resolved) {
  if (!resolved || resolved.status === 'rejected') return false
  return resolved.severity === 'critical' || resolved.severity === 'major'
}

// 検証失敗・テスト不在を実装者へ差し戻すための feedback を組み立てる
function buildVerifyFeedback(v, verifyResult, opts) {
  if (!v || typeof v !== 'object') {
    return '【検証結果を取得できなかった（決定論ゲート）】\n検証を実行し、command / exit_code / total / failures を実出力から報告してください。'
  }
  if (verifyResult === 'no_tests') {
    return '【検証手段が無い（決定論ゲート）】\n' +
      `確認したコマンド: ${isBlank(v.command) ? '(未報告)' : v.command}\n` +
      '変更内容を検証する手段が存在しません。まず変更対象に対応する検証（テスト等）を用意し、それが通る状態にしてから作業を完成させてください。\n' +
      `出力抜粋:\n${isBlank(v.output_excerpt) ? '(なし)' : v.output_excerpt}`
  }
  if (verifyResult === 'fail' && !hasReportedChange(v.changed_files)) {
    return '【変更が1件も報告されていない（決定論ゲート）】\n' +
      'このブランチが起点から加えた変更が1件も報告されていません。実装をコミットし忘れているか、' +
      '差分の取り方が誤っています（git diff HEAD は未コミット分しか出ないため、コミット済みの変更は空に見えます）。\n' +
      '作業ツリーの状態とコミットを確認し、変更を確定させたうえで changed_files を報告してください。'
  }
  if (verifyResult === 'fail' && v.status === 'pass' && isMissingRequiredTests(v, opts)) {
    return '【受け入れ条件に対応するテストが1件も実行されていない（決定論ゲート）】\n' +
      `確認したコマンド: ${isBlank(v.command) ? '(未報告)' : v.command}（total=${typeof v.total === 'number' ? v.total : '未報告'}）\n` +
      'コードを変更していますが、対象テストの実行件数が0件（または未報告）です。0件で green は合格になりません。\n' +
      '受け入れ条件ごとに対応するテストを書き、それが実行されて通る状態にしてください。'
  }
  if (verifyResult === 'fail' && v.status === 'not_applicable') {
    return '【検証対象外の申告を却下（決定論ゲート）】\n' +
      `報告された変更にコードが含まれています: ${Array.isArray(v.changed_files) ? v.changed_files.join(', ') : '(一覧未報告)'}\n` +
      'ドキュメント・設定のみの変更でない限り検証は必須です。対応する検証を実行し、結果を数値で報告してください。'
  }
  const lines = ['【検証失敗（決定論ゲート）】']
  lines.push(`コマンド: ${isBlank(v.command) ? '(未報告)' : v.command}`)
  if (typeof v.exit_code === 'number') lines.push(`終了コード: ${v.exit_code}`)
  if (typeof v.total === 'number' || typeof v.failures === 'number') {
    const total = typeof v.total === 'number' ? v.total : '?'
    const failures = typeof v.failures === 'number' ? v.failures : '?'
    lines.push(`件数: total=${total} / failures=${failures}`)
  }
  if (Array.isArray(v.failed_tests) && v.failed_tests.length > 0) {
    lines.push(`失敗した項目:\n${v.failed_tests.map(t => `- ${t}`).join('\n')}`)
  }
  lines.push(`出力抜粋:\n${isBlank(v.output_excerpt) ? '(なし)' : v.output_excerpt}`)
  if (verifyResult === 'unknown') {
    lines.push('（件数・終了コードが報告されなかったため、保守的に失敗として扱っています。実際に検証を実行し、command / exit_code / total / failures を実出力から報告してください）')
  }
  return lines.join('\n')
}

// 許可パスの外を変更した成果を差し戻すための feedback
function buildScopeFeedback(outOfScope, allowedPaths) {
  return '【変更範囲の外を変更している（決定論ゲート）】\n' +
    `このタスクが変更してよいパス: ${allowedPaths.join(', ')}\n` +
    `範囲外の変更:\n${outOfScope.map(f => `- ${f}`).join('\n')}\n` +
    '範囲外の変更を取り消してください（git revert や修正コミットで、このブランチの起点からの差分に残らない状態にする）。' +
    '範囲外の変更が受け入れ条件の達成にどうしても必要な場合は、取り消したうえでその旨と理由を報告に書いてください' +
    '（並列に走る他のタスクと同じファイルを触ると統合でコンフリクトするため、範囲はタスク分解の側で直します）。'
}

// 横断レビューの結果を PR 本文に貼る Markdown にする。スクリプトで組み立てて Publish に
// そのまま貼らせる（要約させると件数・強度・棄却の根拠が落ちる）
function formatCrossReviewSection(resolved, missingLenses, rejected) {
  const lines = []
  if (missingLenses.length > 0) {
    lines.push(`- 観点 ${CROSS_REVIEW_LENSES.length} 件中 ${missingLenses.length} 件が結果なし: ${missingLenses.join(', ')}（この観点は確認されていない）`)
  }
  if (resolved.length === 0) {
    lines.push('- 指摘なし')
  }
  for (const r of sortBySeverity(resolved)) {
    const where = r.file ? `${r.file}${typeof r.findings[0].line_start === 'number' ? `:${r.findings[0].line_start}` : ''}` : '(箇所未特定)'
    const tag = r.status === 'downgraded' ? '（反証で白黒が付かず強度を下げた）' : ''
    lines.push(`- [${r.severity}]${tag} ${r.findings[0].title} — ${where}（報告した観点: ${r.reporters.join(', ')}）`)
    for (const f of r.findings) {
      lines.push(`  - ${f.lens}: ${f.description} / 根拠: ${f.evidence}`)
    }
  }
  if (rejected.length > 0) {
    lines.push(`- 反証で棄却した指摘 ${rejected.length} 件:`)
    for (const r of rejected) lines.push(`  - ${r.findings[0].title}（${r.reporters.join(', ')}）: ${r.note}`)
  }
  return lines.join('\n')
}

// ESCALATE 時の理由を組み立てる(reviewer 明示の理由 > 人間判断 issue の質問と選択肢 > 検証不備)
function buildEscalationReason(evaluation, classification, validationErrors, criteria = []) {
  if (!isBlank(evaluation.escalation_reason)) return evaluation.escalation_reason
  const parts = []
  for (const r of classification.notCheckedCriteria || []) {
    parts.push(`レビューで確かめられなかった受け入れ条件「${criterionText(criteria, r.index)}」: ${r.evidence}`)
  }
  for (const i of classification.humanDecision) {
    const options = Array.isArray(i.decision_options) && i.decision_options.length > 0
      ? ` / 選択肢: ${i.decision_options.join(' | ')}`
      : ''
    parts.push(`人間の判断が必要「${i.title}」: ${i.decision_question || '(質問未記載)'}${options}`)
  }
  if (validationErrors.length > 0) {
    parts.push(`レビュー出力の検証不備(再評価後も未解消): ${validationErrors.map(e => e.message).join(' / ')}`)
  }
  return parts.length > 0 ? parts.join('\n') : '(理由未記載)'
}

const completed = []
const escalated = []
// 1ラウンドの上限を超えて持ち越した未実行タスク。次のラウンドで必ず先に実行する
// （オーケストレーターの再提案に頼らない。頼ると「提案し忘れて消える」経路が残る）
const pending = []
const backToOrchestrate = []
// 再分解のために引き取られ、別タスクへ置き換わった旧タスクの作業領域。
// ディスク上には worktree が残るので、返り値から消すと追跡できなくなる
const superseded = []
const verdictLog = []
const verifyLog = []
let round = 0
let finishedNormally = false
let noProgressRounds = 0
let stopReason = null

while (round < MAX_ROUNDS_SAFETY) {
  // 未実行キューから先に埋め、空きがある分だけオーケストレーターに追加を求める
  const carriedTasks = pending.splice(0, MAX_TASKS_PER_ROUND)
  const room = MAX_TASKS_PER_ROUND - carriedTasks.length

  phase('Orchestrate')
  const orchestration = await agent(
    `目標: ${goal}\n\n` +
    `これまで完了したタスク: ${JSON.stringify(completed.map(c => c.task))}\n` +
    `これまでエスカレーションしたタスク（人間の判断が必要。再提案しないでください）: ${JSON.stringify(escalated.map(e => e.task))}\n` +
    `このラウンドで先に実行する持ち越しタスク（既に実行が確定しているので再提案しないでください）: ${JSON.stringify(carriedTasks.map(t => t.description))}\n` +
    `未実行キューの残り: ${pending.length}件\n\n` +
    `タスクの再分解が必要と判定され差し戻されたタスク（分解方法を見直してください）: ${JSON.stringify(backToOrchestrate.map(b => ({ task: b.task, reason: b.back_reason })))}\n\n` +
    (room > 0
      ? `目標の達成に必要な残りの作業を、次に実行すべきタスクとして最大${room}件に分解してください。\n` +
        `各タスクは互いに独立していて、別々の作業ツリーで並列に進められる粒度にしてください` +
        `（同じファイルを両方が編集するタスクは1件にまとめる）。\n` +
        `完了したタスクの変更はまだリポジトリ本体に取り込まれていません（各タスクの作業ツリーに` +
        `分かれたまま）。前のラウンドの変更を前提とするタスクは、その前提が無いツリーで実装・検証` +
        `されることになるため出さないでください。\n` +
        `各タスクには、決められる範囲で次の2つも付けてください（決められないものは省略してよい）:\n` +
        `- acceptance_criteria: 完了したと言える条件。1件ずつテストで確かめられる形の文で書く` +
        `（実装者はまずこれに対応するテストを書き、検証は対象テストが1件も走らない合格を認めない）\n` +
        `- allowed_paths: このタスクが変更してよいパスをリポジトリルート相対の glob で列挙する` +
        `（例: src/billing/**、docs/**/*.md。範囲外の変更は検証で差し戻す。テストファイルの置き場所も含める）\n` +
        `目標が達成済みで、もう追加のタスクが不要なら tasks を空にして done: true を返してください。`
      : `このラウンドは持ち越しタスクで埋まっています。tasks は空にしてください。` +
        `目標の達成に必要な作業が他に残っていなければ done: true を返してください。`),
    { label: `orchestrate-round${round + 1}`, phase: 'Orchestrate', schema: ORCHESTRATOR_SCHEMA }
  )

  // オーケストレーターへ渡した再分解待ちはここで取り出して空にする。取り出した中身は
  // 「今回のラウンドで拾われたか」の判定に使うので捨てない（捨てると、拾われなかった
  // タスクがどのバケットにも入らず無言で消える）
  const carriedBacklog = backToOrchestrate.splice(0)

  // schema 上は必須だが、agent が落ちた場合に null が返る経路があるため配列であることを確かめる
  const proposedTasks = Array.isArray(orchestration?.tasks) ? orchestration.tasks : []
  const proposed = room > 0 ? proposedTasks.slice(0, room) : []
  const overflowTasks = room > 0 ? proposedTasks.slice(room) : proposedTasks
  const roundTasks = carriedTasks.concat(proposed)

  // 再分解待ちの行き先を決める。「置き換わった」と言えるのはオーケストレーターが実際に
  // 新しいタスクを出した場合だけで、持ち越しタスクが残っているだけで置き換え扱いにすると、
  // 再分解もエスカレーションもされないまま superseded に落ちて人から見えなくなる
  // （superseded は notDone にも含まれないため PR 本文にも載らない）
  let backlogUnresolved = []
  if (carriedBacklog.length > 0) {
    if (proposed.length > 0) {
      // 記録を残さないと、その worktree とブランチがどの返り値にも現れず孤児になる
      superseded.push(...carriedBacklog.map(b => ({
        task: b.task,
        workspace: b.workspace,
        back_reason: b.back_reason || '(理由未記載)',
      })))
    } else if (room === 0) {
      // このラウンドは持ち越しで埋まっており、そもそも再分解を求めていない（プロンプト自身が
      // tasks を空にするよう指示している）。拒否ではないので次のラウンドで改めて渡す
      backToOrchestrate.push(...carriedBacklog)
      log(`ラウンド${round + 1}: 再分解待ち${carriedBacklog.length}件は実行枠が空くまで持ち越し`)
    } else {
      // 枠があるのに再分解が出てこなかった = 拾われなかった
      backlogUnresolved = carriedBacklog
    }
  }

  if (backlogUnresolved.length > 0) {
    log(`ラウンド${round + 1}: 再分解されなかった${backlogUnresolved.length}件を人へ返す`)
    escalated.push(...backlogUnresolved.map(b => ({
      task: b.task,
      workspace: b.workspace,
      status: 'escalated',
      result: b.result,
      reason: `タスク分解の見直しが必要と判定されたが再分解されなかった（${b.back_reason || '(理由未記載)'}）`,
    })))
  }

  if (overflowTasks.length > 0) {
    log(`ラウンド${round + 1}: ${overflowTasks.length}件を未実行キューへ持ち越し（1ラウンド${MAX_TASKS_PER_ROUND}件まで）`)
    pending.push(...overflowTasks)
  }

  // 最初の分解を返して止まる。この先は作業ツリーの作成とファイル変更に入るので、
  // 分割の粒度・base・integrate を人が確かめられるのはこの位置しかない。
  // 2ラウンド目以降には来ない（初回で必ず return する）
  if (dryRun) {
    const plannedTasks = roundTasks.map(t => t.description).concat(pending.map(t => t.description))
    log(`dry_run: 分解結果を返して終了します（作業ツリーの作成・ファイル変更は行っていません）。タスク${plannedTasks.length}件`)
    return {
      dryRun: true,
      goal,
      tasks: plannedTasks,
      // 受け入れ条件・変更範囲の有無で Verify の判定基準が変わる（0件実行の合格・範囲外の変更を
      // 差し戻す）ので、分割と併せて人が確かめられるようにする。tasks は従来どおり説明文の配列のまま
      taskDetails: roundTasks.concat(pending).map(t => ({
        description: t.description,
        acceptance_criteria: normalizeStringList(t?.acceptance_criteria),
        allowed_paths: normalizeStringList(t?.allowed_paths),
      })),
      // タスクが0件のとき、目標達成済み（done: true）なのかオーケストレーターが出し損ねたのかを区別する
      orchestratorDone: orchestration?.done === true,
      argsToRun: { goal, base: baseBranch, integrate: doIntegrate },
      note: 'この分割でよければ dry_run を外し、argsToRun をそのまま args に渡して起動する。粒度・base・integrate を変える場合は argsToRun を直してから渡す',
    }
  }

  if (roundTasks.length === 0) {
    // 「やることが無くなった」のか「まだ残っているのにオーケストレーターが出してこなかった」のかを
    // 区別する。後者を正常終了にすると、再分解待ちのタスクがどのバケットにも入らず無言で消える
    // （BACK が出た次のラウンドで tasks:[] が返ると発生する）。未実行キューは carriedTasks に
    // 必ず吸い出されるため、ここに来た時点で空である
    if (backlogUnresolved.length > 0) {
      stopReason = `再分解待ちのタスクが${backlogUnresolved.length}件あるのにオーケストレーターがタスクを出さなかったため打ち切り`
      log(stopReason)
      break
    }
    // 「やることが無い」と言い切れるのは、オーケストレーターが done を返した場合だけ。
    // agent が落ちて null を返した場合や done: false のまま何も出さなかった場合を正常終了に
    // すると、1件も作業していないのに目標達成として報告される
    if (orchestration?.done !== true) {
      stopReason = orchestration
        ? 'オーケストレーターがタスクを出さず、完了とも判断しなかったため打ち切り'
        : 'オーケストレーターが結果を返さなかったため打ち切り'
      log(stopReason)
      break
    }
    log(`実行するタスクが無くなったため終了: ラウンド${round + 1}`)
    finishedNormally = true
    break
  }

  log(`ラウンド${round + 1}: ${roundTasks.length}件のタスクを並列実行`)

  // タスク本体は try/catch で包む。agent が null を返す・スキーマ不一致で throw する等で
  // 落ちたタスクを parallel() の null として捨てると、未実行キューから取り出し済みのタスクが
  // どのバケットにも入らず無言で消える
  const results = await parallel(roundTasks.map((t, index) => () => (async () => {
    const task = typeof t?.description === 'string' ? t.description : '(タスク名不明)'
    // どちらも省略されたタスクは空配列になり、従来どおりの指示・判定になる
    const criteria = normalizeStringList(t?.acceptance_criteria)
    const allowedPaths = normalizeStringList(t?.allowed_paths)
    const verifyOpts = { requireTests: criteria.length > 0 }
    const criteriaBlock = criteria.length > 0
      ? `受け入れ条件:\n${criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}\n\n`
      : ''
    const scopeBlock = allowedPaths.length > 0
      ? `このタスクが変更してよいパス（この外の変更は検証で差し戻されます）: ${allowedPaths.join(', ')}\n\n`
      : ''
    // catch からも参照するため try の外で宣言する（worktree を作った後に落ちた場合、
    // 作業領域が返り値に載らないと誰も片付けられない）
    let workspaceInfo = null
    try {
    const wtName = `r${round + 1}-t${index + 1}`
    const branch = `parallel-loop/${wtName}`

    // タスク専用の作業領域を先に用意する。以降の作業・検証・レビューはすべてこの中で行わせ、
    // 並列タスクが互いのファイル・生成物を踏まないようにする。ここで失敗した場合は
    // 共有ツリーで作業させず（検証結果がタスクに帰属しなくなるため）人間へ回す。
    phase('Setup')
    const workspace = await agent(
      `このタスク専用の隔離された作業領域（git worktree）を用意するだけの作業です。タスク本体には着手しないでください。\n\n` +
      `手順:\n` +
      `1. git rev-parse --show-toplevel でリポジトリルートを確認する\n` +
      `2. 置き場所を決める。既定はリポジトリルートの兄弟ディレクトリ ` +
      `<リポジトリルートの親>/<リポジトリ名>-parallel-loop-worktrees/${wtName} で、` +
      `本体の作業ツリーを汚さずに済むこの位置を優先する。\n` +
      `   ただし親ディレクトリに書けない場合（DevContainer でリポジトリが /workspace 等へ直接マウントされ、` +
      `親が / になるケースが該当する）は、リポジトリ内の ` +
      `<リポジトリルート>/.parallel-loop-worktrees/${wtName} を使う。判断は推測せず ` +
      `[ -w "<親ディレクトリ>" ] で実際に書けるか確かめること。` +
      `リポジトリ内に置いた場合は .parallel-loop-worktrees/ が .gitignore にあることを確認し、` +
      `無ければ追加してコミットする（未追跡のままだと統合時の git status 検査に引っかかる）。\n` +
      `3. 現在の HEAD を起点に git worktree add -b ${branch} <決めた絶対パス> HEAD を実行する\n` +
      `4. ブランチ名・ディレクトリが既に存在する場合は、末尾に連番を付けて必ず新規に作る。既存のブランチを再利用してはいけない（前回の実行で差し戻された未承認のコミットが載っている可能性があり、それごと統合されてしまう）\n` +
      `5. そのリポジトリで作業を始めるのに初期化が必要なもの（サブモジュール等、CLAUDE.md や README に定義があればそれ）を worktree 側でも整える\n` +
      `6. このタスク専用の実行環境を用意する。worktree はファイルを分けるだけで、テストが触る` +
      `**リポジトリの外にある共有資源**（DB・スキーマ・キャッシュ・待ち受けポート・固定パスの出力先など）は` +
      `並列タスク間で共有されたままになる。同じ資源を複数のタスクが同時に読み書きすると、検証結果がそのタスクの` +
      `変更に帰属しなくなる。\n` +
      `   まず、このリポジトリのテストがどの共有資源に触るかを実ファイル（CLAUDE.md・.claude/rules/・` +
      `README・設定ファイル・compose 定義・テストの起動設定）で確認する。触るものが無ければ何もしなくてよい。\n` +
      `   触る場合は、**コンテナや実行基盤を新しく立てるのではなく、既存の実行環境のまま識別子だけを分ける**` +
      `（DB 名・スキーマ名の接尾辞、出力先ディレクトリ、ポート番号などに ${wtName} を混ぜる）。切り替えは` +
      `そのプロジェクト自身の作法（環境変数・プロファイル・設定ファイルの上書き）に従い、無ければ環境変数で行う。\n` +
      `   DB のように事前作成が要るものはこの手順の中で作成する（スキーマの適用方法はプロジェクトの定義に従う）。\n` +
      `7. 作成した worktree の絶対パス、実際に使ったブランチ名、起点のコミット SHA（git -C <worktree> rev-parse HEAD の値）` +
      `を base_commit として報告する。あわせて、用意した実行環境を有効にする方法を env_activation に` +
      `そのまま実行できる形で書き（例: 環境変数の export 文を改行区切りで並べる。分ける必要が無かった場合は空文字）、` +
      `新規作成した外部資源を env_resources に列挙する（後で人が片付けるため。何も作らなければ空配列）\n\n` +
      `リポジトリ本体の作業ツリーには一切変更を加えないこと。開発者が対話的に使っている環境（既定の DB 名・` +
      `既定のポート等）を書き換えたり作り直したりしないこと。用意できなかった場合は ok: false と error に理由を報告すること。`,
      { label: `setup:${wtName}`, phase: 'Setup', schema: WORKSPACE_SCHEMA }
    )
    if (!isWorkspaceReady(workspace)) {
      const why = workspace && !isBlank(workspace.error) ? workspace.error : '(理由未報告)'
      return {
        task,
        status: 'escalated',
        reason: `タスク専用の作業領域を用意できなかったため着手しなかった（共有ツリーで並列に作業すると検証結果がタスクに帰属しない）: ${why}`,
      }
    }
    const wt = workspace.worktree_path
    workspaceInfo = {
      worktree_path: wt,
      branch: isBlank(workspace.branch) ? branch : workspace.branch,
      base_commit: isBlank(workspace.base_commit) ? null : workspace.base_commit,
      env_activation: isBlank(workspace.env_activation) ? null : workspace.env_activation,
      env_resources: Array.isArray(workspace.env_resources) ? workspace.env_resources : [],
    }
    // 実行環境の切り替えが要る場合、Implement と Verify の両方に同じ指示を渡す。
    // 片方だけに渡すと、実装したときと検証するときで別の資源を見ることになる
    const envBlock = workspaceInfo.env_activation
      ? `このタスク専用の実行環境があります。コマンドを実行する前に必ず有効にしてください（他のタスクと共有資源を奪い合わないため）:\n${workspaceInfo.env_activation}\n\n`
      : ''

    let feedback = null
    let result = null
    let lastClassification = null
    // 前回のレビューの指摘。2回目からのレビューに渡し、判定の基準を1回目に固定する
    // （周回ごとに新しい軽微な指摘で required_in_pr を足し続け、承認に届かなくなるのを防ぐ）
    let lastIssues = null
    let noTestsStreak = 0
    let lastVerifyReason = null
    // レビュー反復（reviewIterations）と決定論ゲートの差し戻し（verifyAttempts）は別予算
    let reviewIterations = 0
    let verifyAttempts = 0
    while (reviewIterations < MAX_ITERATIONS_PER_TASK && verifyAttempts < MAX_VERIFY_ATTEMPTS_PER_TASK) {
      phase('Implement')
      const implementPrompt =
        `作業ディレクトリ: ${wt}（このタスク専用の git worktree、ブランチ ${workspaceInfo.branch}）\n` +
        `変更は必ずこのディレクトリ内で行ってください。他のタスクが並列で別の worktree を編集しているため、` +
        `ここから出てリポジトリ本体や他の worktree を変更してはいけません。\n\n` +
        `作業の規律（検証手段・品質基準・命名・レビュー観点）は、この worktree のプロジェクト自身の定義` +
        `（CLAUDE.md・.claude/rules/・該当する skill）に従ってください。本ワークフローは進め方だけを定めており、` +
        `分野固有の基準は一切課しません。該当する規律が見つからない場合はその旨を報告に含めてください。\n\n` +
        envBlock +
        criteriaBlock +
        (criteria.length > 0
          ? `進め方: 実装より先に、受け入れ条件ごとに対応するテストを書いて失敗することを確かめてから実装してください` +
            `（テストの置き場所・書き方はプロジェクトの定義に従う）。テストを書く段階で受け入れ条件の解釈が` +
            `2通り以上に取れると分かったら、推測で片方に寄せず、報告の冒頭に「受け入れ条件の解釈が分かれる」として` +
            `該当する条件・取りうる解釈・採った解釈を書いてください。\n\n`
          : '') +
        scopeBlock +
        `作業が終わったら、その worktree のブランチに必ずコミットしてください（コミットしないと` +
        `後段の検証も統合も差分を見つけられません）。コミットメッセージの規約は、この worktree の` +
        `プロジェクト自身の定義に従ってください。push はしないこと。\n\n` +
        (feedback ? `${task}\n\n前回の指摘は以下です。修正してください:\n${feedback}` : task)
      result = await agent(implementPrompt, { label: `implement:${wtName}:${task.slice(0, 20)}`, phase: 'Implement' })

      // 決定論ゲート: 検証を実際に実行させ、通っていなければ reviewer を呼ばずに差し戻す。
      // 作業した本人ではない別 agent に実行させる（Generator/Evaluator 分離）。対象は
      // タスク専用の作業領域に限定するため、兄弟タスクの変更・生成物は混入しない。
      phase('Verify')
      const verification = await agent(
        `直前のタスクの成果に対する検証だけを行ってください。内容の良し悪しの評価は別のレビュアーが行うため不要です。\n\n` +
        `検証対象の作業ディレクトリ: ${wt}（ブランチ ${workspaceInfo.branch}）\n` +
        `git 操作・検証コマンドはすべてこのディレクトリ内で行ってください。他のディレクトリの検証を流さないこと。\n\n` +
        `タスク: ${task}\n\n` +
        criteriaBlock +
        envBlock +
        `手順:\n` +
        `1. 上記ディレクトリで、このブランチが起点から加えた変更を特定して changed_files に入れる。` +
        (workspaceInfo.base_commit
          ? `起点は ${workspaceInfo.base_commit} なので git diff --name-only ${workspaceInfo.base_commit}..HEAD を使う`
          : `起点が報告されていないので、git log --oneline でこのブランチのコミットを特定し、` +
            `git show --name-only --pretty=format: <それらのコミット> でファイルを列挙する`) +
        `（コミット済みの変更を見ること。git diff HEAD は未コミット分しか出ないため、実装がコミットされていると空になる）。` +
        `未コミットの変更が残っている場合は、それも changed_files に含めたうえで status: "fail" とし、` +
        `output_excerpt に「コミットされていない変更がある」と書く\n` +
        `2. 変更が実行可能なコードを含まない（ドキュメント・設定のみ等）なら status: "not_applicable" を返して終了する\n` +
        `3. コードを含む場合、対応する検証手段が実在するかを実ファイルで確認する。無ければ status: "no_tests" を返して終了する（検証手段の作成はこの中では行わない）\n` +
        `4. 実在する場合、そのプロジェクトが定める方法（CLAUDE.md・.claude/rules/・該当する skill から特定する）で変更対象の検証を実行する\n` +
        `5. 実行結果から command・exit_code・total・failures・failed_tests・output_excerpt を報告する\n` +
        (criteria.length > 0
          ? `   受け入れ条件があるので、実行対象には受け入れ条件に対応するテストを必ず含めること。total は` +
            `実際に実行されたテストの件数を出力から取る（0件実行の green は不合格として扱われます）\n`
          : '') +
        `\n` +
        `厳守事項: 数値は実際のコマンド出力から取った値のみを報告し、推測で埋めないこと。` +
        `値が取得できない場合は status: "unknown" とすること（推測値を報告するより unknown の方が正しい扱いを受けます）。` +
        `output_excerpt には実際の出力のうち件数のサマリ行と失敗の要約をそのまま貼ること。\n\n` +
        `成果:\n${result}`,
        { label: `verify:${wtName}:${task.slice(0, 20)}`, phase: 'Verify', schema: VERIFY_SCHEMA }
      )
      const scopeGate = applyScopeGate(deriveVerifyResult(verification, verifyOpts), verification?.changed_files, allowedPaths)
      const verifyResult = scopeGate.result
      verifyLog.push({
        round: round + 1,
        task,
        workspace: wtName,
        review_iteration: reviewIterations + 1,
        verify_attempt: verifyAttempts + 1,
        verify_result: verifyResult,
        reported_status: verification?.status ?? null,
        command: isBlank(verification?.command) ? null : verification.command,
        exit_code: typeof verification?.exit_code === 'number' ? verification.exit_code : null,
        total: typeof verification?.total === 'number' ? verification.total : null,
        failures: typeof verification?.failures === 'number' ? verification.failures : null,
        failed_tests: Array.isArray(verification?.failed_tests) && verification.failed_tests.length > 0 ? verification.failed_tests : null,
        changed_files: Array.isArray(verification?.changed_files) && verification.changed_files.length > 0 ? verification.changed_files : null,
        out_of_scope_files: scopeGate.outOfScope.length > 0 ? scopeGate.outOfScope : null,
      })

      // not_applicable（ドキュメント・設定のみの変更）は検証対象外として pass と同様に先へ通す
      if (verifyResult !== 'pass' && verifyResult !== 'not_applicable') {
        verifyAttempts++
        noTestsStreak = verifyResult === 'no_tests' ? noTestsStreak + 1 : 0
        const failuresText = typeof verification?.failures === 'number' ? `failures=${verification.failures}` : '件数未報告'
        lastVerifyReason = verifyResult === 'no_tests'
          ? '検証手段が無い'
          : verifyResult === 'out_of_scope'
            ? `変更範囲外の変更あり(${scopeGate.outOfScope.join(', ')})`
            : `${verifyResult}(${failuresText})`
        if (noTestsStreak >= MAX_NO_TESTS_STREAK) {
          return {
            task,
            workspace: workspaceInfo,
            status: 'escalated',
            result,
            iterations: reviewIterations + 1,
            reason: `検証手段の不在が${noTestsStreak}回連続で解消されなかった（用意できない事情があるため人間の判断が必要）`,
          }
        }
        // 検証で落ちた回でも範囲外の変更があれば併記する（検証を直した次の回に範囲で落ちて
        // 2回しかない検証の試行を1回余計に使わせないため）
        feedback = verifyResult === 'out_of_scope'
          ? buildScopeFeedback(scopeGate.outOfScope, allowedPaths)
          : buildVerifyFeedback(verification, verifyResult, verifyOpts) +
            (scopeGate.outOfScope.length > 0 ? `\n\n${buildScopeFeedback(scopeGate.outOfScope, allowedPaths)}` : '')
        continue
      }
      lastVerifyReason = null

      phase('Evaluate')
      const interpretationNote = extractInterpretationNote(result)
      const evalPromptBase =
        `レビュー対象の作業ディレクトリ: ${wt}（ブランチ ${workspaceInfo.branch}）\n` +
        `他のタスクの作業領域は見ないこと。\n\n` +
        `目標: ${goal}\n` +
        `このタスク: ${task}\n\n` +
        (criteria.length > 0
          ? `${criteriaBlock}受け入れ条件ごとに、対応するテストが差分にあり、その条件を確かめる内容になっているかも見てください。` +
            `結果は criteria_results に条件1件につき1つ、index（上の番号）・status・evidence で返してください。` +
            `status は、差分とテストで満たすと確かめた条件だけ PASS、満たしていなければ FAIL、この作業領域では確かめられない条件（実機・本番のデータ・外部サービスが要るなど）は NOT_CHECKED にします。` +
            `evidence には、PASS・FAIL ならテストの file:line か実行したコマンドと結果を、NOT_CHECKED なら確かめられない理由を書いてください。` +
            `迷ったら PASS にしないでください。NOT_CHECKED の条件は承認されず人へ回ります。\n\n`
          : '') +
        (interpretationNote
          ? `実装者は受け入れ条件の解釈が分かれると報告しています。採った解釈の当否を human_decision_required として扱ってください。報告の該当段落:\n${interpretationNote}\n\n`
          : '') +
        `レビュー範囲は、このブランチが起点から加えた変更です。` +
        (workspaceInfo.base_commit
          ? `起点は ${workspaceInfo.base_commit} なので git diff ${workspaceInfo.base_commit}..HEAD で差分を取ってください。`
          : `起点が報告されていないため、git log --oneline でこのブランチのコミットを特定し、その範囲の差分を取ってください。`) +
        `実装はコミット済みなので git diff HEAD（未コミット分のみ）は空になります。` +
        `実装者の報告文は渡していません。差分と下の検証結果から判断してください。\n\n` +
        `直前の検証結果（この内容も踏まえて指摘してください）:\n` +
        `- 判定: ${verifyResult === 'not_applicable' ? '検証対象外（実行可能なコードを含まない変更）' : '通過'}\n` +
        `- 実行コマンド: ${isBlank(verification.command) ? '(なし)' : verification.command}\n` +
        `- 件数: total=${typeof verification.total === 'number' ? verification.total : '?'} / failures=${typeof verification.failures === 'number' ? verification.failures : '?'}\n\n` +
        `レビューの観点・品質基準は、この作業領域のプロジェクト自身の定義（CLAUDE.md・.claude/rules/・該当する skill）に従ってください。` +
        `本ワークフローは分野固有の基準を課しません。\n\n` +
        `これは${reviewIterations + 1}回目のレビューです。差し戻せるのは${MAX_ITERATIONS_PER_TASK}回目までで、それを超えるとこのタスクは承認されずに人へ回ります。\n\n` +
        (Array.isArray(lastIssues) && lastIssues.length > 0
          ? `前回のレビューの指摘:\n${lastIssues.map(x => `- [${x.severity}/${x.disposition}] ${x.title}`).join('\n')}\n` +
            `判定の基準は前回と同じにしてください。required_in_pr にしてよいのは、前回 required_in_pr とした指摘が直っていないもの、` +
            `前回からの修正で新たに入った問題、critical・major の見落としだけです。前回 required_in_pr にしなかった事項と、` +
            `前回から変わっていない箇所の minor・nitpick は、今回 required_in_pr に上げないでください（挙げるなら follow_up_required にする）。\n\n`
          : '') +
        `各指摘(issue)は対応判定4分類を disposition で表現してください:\n` +
        `- required_in_pr = この成果物の中で対応が必要。next_action と completion_check が必須\n` +
        `- no_action_required = 対応不要。evidence に一次情報の根拠が必須。リスク受容を根拠とする場合は accepted_risk の decision_maker/trigger_condition/impact/rationale が必須\n` +
        `- follow_up_required = 別途対応が必要。next_action / follow_up_reference(参照先) / follow_up_owner(担当先) / non_blocking_rationale(先へ進めてよい根拠) が必須\n` +
        `- human_decision_required = 人間の判断が必要。decision_question と decision_options(選択肢2つ以上) が必須\n\n` +
        `task_signal は指摘の有無とは独立したタスクレベルの信号です:\n` +
        `- BACK = タスク分解自体の見直しが必要(back_reason 必須)\n` +
        `- ESCALATE = 適用した skill のエスカレーション基準に該当(escalation_reason 必須)\n` +
        `- CONTINUE = 上記以外。承認可否は issues の disposition から機械判定されるため、承認/差し戻しを自分で宣言する必要はありません`

      let evaluation = null
      let validationErrors = []
      for (let attempt = 0; attempt < MAX_EVAL_ATTEMPTS; attempt++) {
        const evalPrompt = attempt === 0
          ? evalPromptBase
          : `${evalPromptBase}\n\n前回のレビュー出力に以下の必須情報の不足がありました。指摘内容自体は維持しつつ、不足しているフィールドを補って再出力してください:\n${validationErrors.map(e => e.message).join('\n')}`
        evaluation = await agent(evalPrompt, {
          label: `evaluate:r${round + 1}:${task.slice(0, 20)}${attempt > 0 ? `:retry${attempt}` : ''}`,
          phase: 'Evaluate',
          schema: EVAL_SCHEMA,
        })
        if (!evaluation || !Array.isArray(evaluation.issues)) break
        validationErrors = validateEvaluation(evaluation, criteria.length)
        if (validationErrors.length === 0) break
      }

      if (!evaluation || !Array.isArray(evaluation.issues)) {
        return {
          task,
          workspace: workspaceInfo,
          status: 'escalated',
          result,
          iterations: reviewIterations + 1,
          reason: 'レビュー結果を取得できなかった（reviewer が結果を返さず、承認の根拠が無い）',
        }
      }
      const classification = classifyEvaluation(evaluation, validationErrors)
      const verdict = deriveVerdict(evaluation, classification)
      verdictLog.push({
        round: round + 1,
        task,
        iteration: reviewIterations + 1,
        verdict,
        task_signal: evaluation.task_signal,
        summary: evaluation.summary || null,
        counts: {
          total: evaluation.issues.length,
          required_in_pr: classification.requiredInPr.length,
          human_decision_required: classification.humanDecision.length,
          follow_up_required: classification.followUps.length,
          incomplete_follow_ups: classification.incompleteFollowUps.length,
          no_action_required: evaluation.issues.filter(x => x.disposition === 'no_action_required').length,
          validation_errors: validationErrors.length,
          failed_criteria: classification.failedCriteria.length,
          not_checked_criteria: classification.notCheckedCriteria.length,
        },
        issues: evaluation.issues,
        criteria_results: Array.isArray(evaluation.criteria_results) ? evaluation.criteria_results : null,
        validation_errors: validationErrors.length > 0 ? validationErrors.map(e => e.message) : null,
        escalation_reason: verdict === 'ESCALATE' ? buildEscalationReason(evaluation, classification, validationErrors, criteria) : null,
        back_reason: evaluation.back_reason || null,
      })

      if (verdict === 'APPROVE') {
        // 受け入れ条件は横断レビュー（仕様突合）が統合後の差分と突き合わせるために持ち回る
        return { task, workspace: workspaceInfo, status: 'approved', result, iterations: reviewIterations + 1, acceptance_criteria: criteria }
      }
      if (verdict === 'ESCALATE') {
        return { task, workspace: workspaceInfo, status: 'escalated', result, evaluation, iterations: reviewIterations + 1, reason: buildEscalationReason(evaluation, classification, validationErrors, criteria) }
      }
      if (verdict === 'BACK') {
        return { task, workspace: workspaceInfo, status: 'back-to-orchestrate', result, evaluation, iterations: reviewIterations + 1, back_reason: evaluation.back_reason || '(理由未記載)' }
      }
      lastClassification = classification
      lastIssues = evaluation.issues
      feedback = buildFeedback(classification, criteria)
      reviewIterations++
    }
    const unresolvedTitles = lastClassification
      ? [...new Set(
          lastClassification.blockingIssues
            .concat(lastClassification.incompleteFollowUps, lastClassification.invalidNonHuman)
            .map(x => x.title || '(無題)')
            .concat(lastClassification.failedCriteria.map(r => `受け入れ条件「${criterionText(criteria, r.index)}」`))
        )]
      : []
    // 直前に何で落ちたかを最優先で報告する。検証で落ちて終わったタスクを
    // 「未解消: <レビュー指摘名>」と報告すると、真の終了原因（検証を通っていない）が隠れる
    let exhaustedReason = '最大反復回数到達'
    if (lastVerifyReason) {
      exhaustedReason = `検証を通過できずに打ち切り(${lastVerifyReason}${unresolvedTitles.length > 0 ? ` / 直前のレビュー未解消: ${unresolvedTitles.join(' / ')}` : ''})`
    } else if (unresolvedTitles.length > 0) {
      exhaustedReason = `最大反復回数到達(未解消: ${unresolvedTitles.join(' / ')})`
    }
    return {
      task,
      workspace: workspaceInfo,
      status: 'escalated',
      reason: exhaustedReason,
      result,
    }
    } catch (e) {
      return {
        task,
        workspace: workspaceInfo,
        status: 'escalated',
        reason: `タスクの実行中に例外が発生したため中断した: ${e && e.message ? e.message : String(e)}`,
      }
    }
  })()))

  // status ごとに振り分ける。approved だけを completed に入れるのは、後段の Integrate が
  // 「レビューを通過したタスクの成果だけ」を PR に含めるため。エスカレーションしたタスクを
  // completed に混ぜると、人間が確認すべき項目が返り値の escalated から消える
  const roundResults = results.filter(Boolean)
  const approvedThisRound = roundResults.filter(r => r.status === 'approved')
  completed.push(...approvedThisRound)
  escalated.push(...roundResults.filter(r => r.status === 'escalated'))
  backToOrchestrate.push(...roundResults.filter(r => r.status === 'back-to-orchestrate'))
  round++

  // 1件も承認されなかったラウンドを「進捗なし」と数える。これが連続したら、
  // 回し続けても収束しないと見て止める（人間の判断が必要なタスクや検証手段を
  // 用意できないタスクが出続けるケースで永久に回るのを防ぐ）
  noProgressRounds = approvedThisRound.length > 0 ? 0 : noProgressRounds + 1

  const outcome = deriveRoundOutcome({
    noProgressRounds,
    pendingCount: pending.length,
    backlogCount: backToOrchestrate.length,
    orchestratorDone: orchestration?.done === true,
  })
  if (outcome === 'stop-done') {
    log(`目標の達成に必要な作業が残っていないため終了: ラウンド${round}`)
    finishedNormally = true
    break
  }
  if (outcome === 'stop-no-progress') {
    stopReason = `${noProgressRounds}ラウンド連続で1件も承認されなかったため打ち切り（残り: 未実行${pending.length}件）`
    log(stopReason)
    break
  }
}

if (!finishedNormally && !stopReason) {
  stopReason = `安全上限の${MAX_ROUNDS_SAFETY}ラウンドに到達したため打ち切り（残り: 未実行${pending.length}件）`
  log(stopReason)
}

// 各タスクの成果は専用 worktree のブランチに残る。不要になった worktree は
// git worktree remove <path> で片付ける（自動では消さない。差し戻しで終わった作業の
// 痕跡を消すと、なぜ取り込まれなかったかを後から追えなくなるため）
const workspaces = completed
  .concat(escalated, backToOrchestrate, superseded.map(x => ({ ...x, status: 'superseded' })))
  .filter(r => r && r.workspace)
  // env_resources はタスクが作った外部資源（DB・スキーマ等）。worktree と同じく自動削除しないので、
  // 人が片付けられるよう返り値に載せる
  .map(r => ({
    task: r.task,
    status: r.status || 'escalated',
    worktree_path: r.workspace.worktree_path,
    branch: r.workspace.branch,
    env_resources: Array.isArray(r.workspace.env_resources) ? r.workspace.env_resources : [],
  }))

// 承認済みタスクだけを1本の統合ブランチにまとめて PR にする（自動ゾーンの出口）。
// 差し戻し・エスカレーションで終わったタスクは取り込まない（レビューを通っていない
// 成果を PR に混ぜないため）。マージは自動化せず人間に残す
const approvedResults = completed.filter(r => r && r.workspace)
let integration = null
// 横断レビューの結果。統合ブランチの検証を通った場合だけ埋まる
let crossReview = null
if (!doIntegrate) {
  log(`integrate: false が指定されたため統合・PR作成は行わない（承認済み${approvedResults.length}件のブランチは workspaces で返す）`)
} else if (approvedResults.length === 0) {
  log('承認済みタスクが無いため統合・PR作成は行わない')
} else {
  phase('Integrate')
  const branchList = approvedResults
    .map((r, i) => `${i + 1}. ブランチ ${r.workspace.branch}（worktree: ${r.workspace.worktree_path}）: ${r.task}`)
    .join('\n')
  const notDone = escalated
    .map(e => `- ${e.task}: ${e.reason || '(理由未記載)'}`)
    .concat(
      pending.map(t => `- ${t.description}: 未実行（${stopReason || '打ち切り'}）`),
      backToOrchestrate.map(b => `- ${b.task}: タスク分解の見直しが必要（${b.back_reason || '(理由未記載)'}）`)
    )
    .join('\n')
  // 統合と統合ブランチでの検証まで。push と PR 作成は横断レビューの後（Publish）に回す
  const integrationRaw = await agent(
    `承認済みタスクの成果を1本のブランチにまとめ、そのブランチで検証してください。` +
    `push と PR 作成はこの後の別の工程が行うので、ここでは行わないこと。マージもしないこと（人間が行います）。\n\n` +
    `目標: ${goal}\n\n` +
    `取り込む対象（レビューを通過したタスクのみ。ここに無いブランチは取り込まないこと）:\n${branchList}\n\n` +
    `手順:\n` +
    `1. リポジトリ本体（worktree ではない側）で git rev-parse --show-toplevel を確認し、そこで作業する。` +
    `作業前に git status --porcelain の出力と現在のブランチ名を控える。` +
    `追跡済み・未追跡のどちらに未コミットの変更があっても中断しないこと` +
    `（branch 作成と merge は作業ツリーの未コミット変更をコミットしないため、そのままでも統合ブランチには入らない）。` +
    `ただしそれらは別セッション・利用者の作業でありうるので、git add -A・git add .・git commit -a のような` +
    `一括のステージング・コミットは行わず、控えた未コミットの変更を統合の完了時にそのまま残すこと` +
    `（他人の変更を統合ブランチに巻き込んで push しないため）。控えた未コミットの変更のパスは uncommitted_files に入れる。` +
    `merge が local changes would be overwritten で失敗した場合だけ、そのブランチを諦めて conflicted_tasks に入れる\n` +
    `2. 取り込む対象ブランチの共通の起点から統合ブランチ feature/parallel-loop-integration を作る` +
    `（対象が2本以上なら git merge-base で共通の起点を特定する。1本だけなら ` +
    `git merge-base <そのブランチ> HEAD で分岐点を取る。ブランチ名が既に存在する場合は末尾に連番を付けて衝突を避ける）。` +
    `起点のコミット SHA を base_commit に、実際に作ったブランチ名を integration_branch に入れる\n` +
    `3. 対象ブランチを1本ずつ git merge --no-ff で取り込む。コンフリクトしたら解決を試みず ` +
    `git merge --abort でそのブランチだけ諦め、conflicted_tasks に入れて残りの取り込みを続ける\n` +
    `4. 取り込み後の統合ブランチに対して、そのプロジェクトの検証を1回実行する。` +
    `これは本体の作業ツリーで行うため、開発者が対話的に使っている環境（既定の DB 名・既定のポート等）を` +
    `使うことになる。破壊的な副作用を持つ検証（マイグレーションの適用・テーブルの truncate 等）が` +
    `含まれる場合は、タスクごとの検証と同じ考え方で識別子を分けた環境を用意してから実行すること` +
    `（開発者の既定環境を作り直したり中身を消したりしないため）。実行方法は CLAUDE.md・` +
    `.claude/rules/・該当する skill から特定する）。人が受け取るのはマージ結果なので、タスク単位で通って` +
    `いたことは根拠にしない。失敗したら ok: false と error に失敗内容を報告する。` +
    `実行できた場合は verify_command・verify_exit_code・verify_failures の3つすべてを実出力から報告する` +
    `（どれか1つでも欠けると検証していない扱いになります）。統合ブランチに検証対象が無い場合だけ、` +
    `数値の代わりに verify_skipped_reason にその理由を書く\n` +
    `5. 取り込めたタスクを merged_tasks に、諦めたタスクを conflicted_tasks に入れて報告する` +
    `（merged_tasks は必須。1本も取り込めなかった場合は空配列にし、ok: false と報告する）\n` +
    `6. 最後に、手順1で確認した元のブランチへ戻す（作業ディレクトリを統合ブランチに置き去りにしない）\n\n` +
    `git merge --abort 以外の履歴書き換え（reset --hard・force push・rebase）はしないこと。` +
    `統合できなかった場合は ok: false と error に理由を報告すること。`,
    { label: 'integrate', phase: 'Integrate', schema: INTEGRATION_SCHEMA }
  )
  // 統合が報告した pr_url は使わない（この工程では PR を作らない。作ったと報告されても
  // 横断レビューを経ていないので出口の成果として扱わない）
  integration = integrationRaw && typeof integrationRaw === 'object' ? { ...integrationRaw, pr_url: null } : null
  const integrationBranch = integration && !isBlank(integration.integration_branch) ? integration.integration_branch.trim() : null

  if (!isIntegrationVerified(integration) || !integrationBranch) {
    const why = integration && !isBlank(integration.error)
      ? integration.error
      : (isIntegrationVerified(integration) ? '統合ブランチ名が報告されなかった' : '(理由未報告)')
    log(`統合ブランチの作成・検証を完了できなかったため、横断レビューと PR 作成は行わない。成果は各タスクのブランチに残っている: ${why}`)
    escalated.push({
      task: '承認済みタスクの統合とPR作成',
      reason: `統合・PR作成が完了しなかった: ${why}（PR は作成していない）`,
    })
  } else {
    // --- 横断レビュー: 統合後の差分を4観点で並列に見る ---
    phase('CrossReview')
    const diffRange = !isBlank(integration.base_commit)
      ? `${integration.base_commit.trim()}..${integrationBranch}`
      : null
    const diffHow = diffRange
      ? `差分は git diff ${diffRange} で取る。`
      : `起点が報告されていないので、統合ブランチの最初のマージコミットの第1親を git log --first-parent ${integrationBranch} で特定し、そこからの差分を取る。`
    const criteriaList = approvedResults
      .map(r => {
        const ac = Array.isArray(r.acceptance_criteria) && r.acceptance_criteria.length > 0
          ? r.acceptance_criteria.map(c => `    - ${c}`).join('\n')
          : '    - (受け入れ条件の指定なし。タスクの説明から読み取る)'
        return `- ${r.task}\n${ac}`
      })
      .join('\n')
    const mergedSet = new Set(Array.isArray(integration.merged_tasks) ? integration.merged_tasks : [])
    const lensResults = await parallel(CROSS_REVIEW_LENSES.map(lens => () => agent(
      `複数のタスクを並列に実装して1本に統合したブランチを、「${lens.title}」の観点だけでレビューしてください。` +
      `各タスクは別々のレビュアーが個別に承認済みです。あなたの役割は、タスクを1つずつ見ていては分からない、` +
      `タスクをまたぐ欠陥を見つけることです。\n\n` +
      `目標: ${goal}\n\n` +
      `統合したタスクと受け入れ条件:\n${criteriaList}\n` +
      (mergedSet.size > 0 ? `（実際に取り込まれたタスク: ${[...mergedSet].join(' / ')}）\n` : '') +
      `\n観点: ${lens.focus}\n\n` +
      `この観点の詳細な基準は、対象リポジトリ自身の定義（CLAUDE.md・.claude/rules/・該当する skill）に従ってください。` +
      `定義が見つからない場合は上の観点で見て、その旨を summary に書いてください。\n\n` +
      `レビュー対象: リポジトリ本体（git rev-parse --show-toplevel）の統合ブランチ ${integrationBranch}。${diffHow}` +
      `ファイルの全体は git show ${integrationBranch}:<パス> で読む。差分の外にある呼び出し元・既存のロック取得箇所なども、` +
      `観点に必要なら同じ方法で読むこと。\n` +
      `読むだけにすること。checkout・switch・commit・ファイルの変更はしない（同じリポジトリで他のレビュアーが並列に読んでいる）。\n\n` +
      `findings には観点に当たる欠陥だけを入れる（観点外・好みの指摘は入れない）。各指摘には次を入れる:\n` +
      `- file: リポジトリルート相対のパス、line_start / line_end: 統合ブランチ上の行番号（複数のレビュアーが同じ箇所を指摘したかの判定に使う）\n` +
      `- evidence: コードの該当行（パス:行と行の内容）か、実行した検証の出力。推測（「おそらく」等）は根拠にしない\n` +
      `- fix_cost: high = 複数ファイル・複数タスクにまたがる設計変更が要る、low = 局所的な修正で済む\n` +
      `- severity: critical / major / minor / nitpick\n` +
      `欠陥が無ければ findings を空配列にしてください。`,
      { label: `cross-review:${lens.key}`, phase: 'CrossReview', schema: CROSS_REVIEW_SCHEMA }
    )))
    const lensReports = CROSS_REVIEW_LENSES.map((lens, i) => {
      const r = lensResults[i]
      return { lens: lens.title, findings: r && Array.isArray(r.findings) ? r.findings : null, summary: r && !isBlank(r.summary) ? r.summary : null }
    })
    const missingLenses = lensReports.filter(r => r.findings === null).map(r => r.lens)
    const groups = groupCrossReviewFindings(lensReports.filter(r => r.findings !== null))
    const eligible = groups.filter(isRejectionEligible)

    // --- 反証: 棄却を検討してよい指摘（1体のみが報告 かつ 修正コストが高い）だけを1体で反証する ---
    let judgements = []
    let refutationRan = false
    if (eligible.length > 0) {
      phase('Refute')
      refutationRan = true
      const refutation = await agent(
        `横断レビューで1体のレビュアーだけが報告し、修正コストが高いと見積もられた指摘について、` +
        `指摘が誤っているかを反証してください。修正はしないこと。読むだけにすること（checkout・commit・ファイル変更をしない）。\n\n` +
        `判定は次の「反証役の制約」に従ってください:\n` +
        `- 棄却（verdict: "reject"）してよいのは、指摘の前提が誤っていることを示せる場合だけ\n` +
        `- 根拠はコードの該当行（evidence_kind: "code_line"。パス:行 と行の内容を書く）か、実際に実行したテストの出力` +
        `（evidence_kind: "test_output"）に限る。「おそらく」「〜のはず」のような推測、一般論、重要度が低いという判断は根拠にならない\n` +
        `- 白黒が付かない場合は verdict: "uncertain" にする（指摘は消さずに強度を下げて残す）\n` +
        `- メモリ安全・並行性・宣言と定義の食い違い・挙動や互換の変化・使われない引数についての指摘は、誤りだと確信しても reject にしない\n` +
        `- 指摘が正しいと判断したら verdict: "keep"\n\n` +
        `対象: リポジトリ本体の統合ブランチ ${integrationBranch}。${diffHow}ファイルは git show ${integrationBranch}:<パス> で読む。\n\n` +
        `反証する指摘（id ごとに judgements へ1件ずつ返す）:\n` +
        eligible.map(g => g.findings.map(f =>
          `- id: ${g.id}\n  観点: ${f.lens}\n  箇所: ${g.file}${typeof f.line_start === 'number' ? `:${f.line_start}${typeof f.line_end === 'number' && f.line_end !== f.line_start ? `-${f.line_end}` : ''}` : ''}\n` +
          `  指摘: ${f.title} — ${f.description}\n  指摘の根拠: ${f.evidence}`
        ).join('\n')).join('\n'),
        { label: 'refute', phase: 'Refute', schema: REFUTATION_SCHEMA }
      )
      judgements = refutation && Array.isArray(refutation.judgements) ? refutation.judgements : []
    }
    const resolvedAll = groups.map(g => ({ ...g, ...applyRefutation(g, judgements.find(j => j && j.id === g.id) || null) }))
    const resolved = resolvedAll.filter(r => r.status !== 'rejected')
    const rejected = resolvedAll.filter(r => r.status === 'rejected')
    const actionRequired = resolved.filter(requiresCrossReviewAction)
    crossReview = {
      lenses: CROSS_REVIEW_LENSES.map(l => l.title),
      missing_lenses: missingLenses,
      lens_summaries: lensReports.filter(r => r.summary).map(r => ({ lens: r.lens, summary: r.summary })),
      refutation_ran: refutationRan,
      findings: resolved,
      rejected,
      action_required: actionRequired.length,
    }
    log(`横断レビュー: 観点${CROSS_REVIEW_LENSES.length}件中${CROSS_REVIEW_LENSES.length - missingLenses.length}件が結果あり、指摘${groups.length}件（反証の対象${eligible.length}件・棄却${rejected.length}件・強度を下げて保持${resolved.filter(r => r.status === 'downgraded').length}件）、対応が必要${actionRequired.length}件`)
    const crossReviewSection = formatCrossReviewSection(resolved, missingLenses, rejected)

    // --- Publish: push と PR 作成。横断レビューの指摘があっても止めない（出口は人のレビュー） ---
    phase('Publish')
    const verifyLine = typeof integration.verify_exit_code === 'number'
      ? `${isBlank(integration.verify_command) ? '(コマンド未報告)' : integration.verify_command} → 終了コード ${integration.verify_exit_code} / 失敗 ${integration.verify_failures} 件`
      : `検証対象なし（${integration.verify_skipped_reason}）`
    const conflicted = Array.isArray(integration.conflicted_tasks) ? integration.conflicted_tasks : []
    const uncommitted = Array.isArray(integration.uncommitted_files) ? integration.uncommitted_files : []
    const publish = await agent(
      `統合ブランチ ${integrationBranch} を push して PR を作成してください。マージはしないこと（人間が行います）。\n\n` +
      `手順:\n` +
      `1. リポジトリ本体（git rev-parse --show-toplevel）で作業する。ブランチを切り替えない・ファイルを変更しない・コミットしない\n` +
      `2. git push -u origin ${integrationBranch}\n` +
      `3. PR の base は${baseBranch ? ` ${baseBranch} とする` : '、統合ブランチの起点のブランチが origin に存在すればそれ、無ければリポジトリの既定ブランチ（develop があれば develop、無ければ main）とする'}\n` +
      `4. gh pr create --head ${integrationBranch} --base <base> で PR を作る（--draft は付けない）\n` +
      `5. 実際に作成された PR の URL を pr_url に、使った base を base に入れて報告する\n\n` +
      `PR 本文には次を含めること:\n` +
      `- 目標: ${goal}\n` +
      `- タスクごとの変更概要（取り込んだタスク: ${(integration.merged_tasks || []).join(' / ')}）と、各タスクが検証とレビューを通過した事実\n` +
      `- 統合ブランチでの検証: ${verifyLine}\n` +
      `- コンフリクトで取り込めなかったタスク: ${conflicted.length > 0 ? conflicted.join(' / ') : '(なし)'}\n` +
      (uncommitted.length > 0
        ? `- 統合前に本体の作業ツリーに残っていた未コミットの変更（統合には含めていない。統合後の検証はその作業ツリーで走ったため、結果がそれらの影響を受けうる）: ${uncommitted.join(', ')}\n`
        : '') +
      `- 「## 横断レビューの指摘」という見出しの節に、次の内容を改変せずそのまま貼る（要約・並べ替え・削除をしない）:\n` +
      `${crossReviewSection}\n` +
      `- 「このPRに含まれないもの」として次の未完了項目（人間の判断が必要なもの）:\n` +
      `${notDone || '(なし)'}\n` +
      `${finishedNormally ? '' : `（${stopReason} — 目標が達成し切れていない可能性があります）`}\n` +
      `- 末尾に 🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n` +
      `履歴書き換え（reset --hard・force push・rebase）はしないこと。` +
      `PR の作成まででやめ、gh pr merge は実行しないこと。作れなかった場合は ok: false と error に理由を報告すること。`,
      { label: 'publish', phase: 'Publish', schema: PUBLISH_SCHEMA }
    )
    integration = {
      ...integration,
      pr_url: publish && publish.ok === true && !isBlank(publish.pr_url) ? publish.pr_url.trim() : null,
      base: publish && !isBlank(publish.base) ? publish.base : null,
      publish_error: publish && !isBlank(publish.error) ? publish.error : null,
    }
    if (isIntegrationDone(integration)) {
      log(`統合ブランチ ${integrationBranch} で PR を作成: ${integration.pr_url}`)
    } else {
      const why = integration.publish_error || (publish ? 'PR の URL が報告されなかった' : 'PR 作成の工程が結果を返さなかった')
      log(`PR 作成に到達できなかった。統合ブランチ ${integrationBranch} はローカルに残っている: ${why}`)
      escalated.push({
        task: '承認済みタスクの統合とPR作成',
        reason: `統合・PR作成が完了しなかった: ${why}（統合ブランチ ${integrationBranch} は検証済みでローカルに残っている）`,
      })
    }

    // 横断レビューの指摘は自動で直さない（ループを有界に保つ）。対応が要るものは人へ返す
    for (const lens of missingLenses) {
      escalated.push({
        task: `横断レビュー（${lens}）`,
        reason: `横断レビューの観点「${lens}」が結果を返さなかったため、この観点は確認されていない`,
      })
    }
    for (const r of actionRequired) {
      const f = r.findings[0]
      escalated.push({
        task: `横断レビューの指摘: ${f.title}`,
        status: 'escalated',
        reason: `[${r.severity}] ${f.description}（${r.file || '箇所未特定'}・報告した観点: ${r.reporters.join(', ')}・根拠: ${f.evidence}）`,
        crossReview: r,
      })
    }
  }
}

return {
  completed,
  escalated,
  // 打ち切り時に未実行のまま残ったタスク（正常終了時は空）
  unexecuted: pending.map(t => t.description),
  backToOrchestrate,
  superseded,
  workspaces,
  integration,
  prUrl: isIntegrationDone(integration) ? integration.pr_url : null,
  // 統合ブランチに対する4観点の横断レビューと反証の結果（統合の検証を通らなかった場合は null）
  crossReview,
  verdictLog,
  verifyLog,
  rounds: round,
  stoppedEarly: !finishedNormally,
  stopReason,
}
