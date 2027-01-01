// workflows/verified-parallel-loop.js の制御フローを、agent をスタブに差し替えて実際に動かす
// シナリオテスト。純関数テスト（workflow-pure-functions.mjs）が届かない範囲を見る。
//
// 純関数テストでは捕まらないもの:
//   - ラウンドループの終了経路（deriveRoundOutcome を通らない break がある）
//   - 未実行キュー（pending）の持ち越しと消費
//   - 再分解待ち（BACK）が次ラウンドで拾われずに終わる経路
//   - 検証ゲートで2回落ちたときにレビューへ回らないこと
//   - agent が例外を投げたタスクの扱い
//   - integrate: false のときに Integrate を呼ばないこと
//   - 統合ブランチの検証 → 横断レビュー（4観点）→ 反証 → Publish の順と、検証失敗時に先へ進まないこと
//   - 受け入れ条件・allowed_paths がプロンプトと検証ゲートに効くこと（省略時は従来どおり）
//
// 実行方法: node hooks/tests/workflow-loop-scenarios.mjs <workflows/verified-parallel-loop.js のパス>
//
// スクリプトは Workflow ランタイムが「async 関数の本体」として評価する前提で書かれているため、
// 一時 .mjs に関数として包んで import する（new Function() は使わない）。
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'

const SRC = readFileSync(process.argv[2], 'utf8')
const dir = mkdtempSync(join(tmpdir(), 'wf-loop-'))
const modPath = join(dir, 'loop.mjs')
writeFileSync(
  modPath,
  'export async function run(args, agent, parallel, phase, log, budget, workflow) {\n' +
    SRC.replace(/^export const meta/m, 'const meta') +
    '\n}\n'
)
const { run } = await import(`file://${modPath}`)
rmSync(dir, { recursive: true, force: true })

// --- スタブ ---------------------------------------------------------------

// ランタイムの parallel(): 全部走らせ、例外は null にする（本物と同じ挙動）
const parallel = thunks => Promise.all(thunks.map(t => Promise.resolve().then(t).catch(() => null)))

// フェーズ別の応答を順に返す。関数を渡せば呼び出し回数で分岐できる
function makeAgent(responses, calls) {
  const counters = {}
  return async (prompt, opts = {}) => {
    const ph = opts.phase || 'unknown'
    counters[ph] = (counters[ph] || 0) + 1
    calls.push({ phase: ph, label: opts.label, n: counters[ph], prompt, agentType: opts.agentType })
    const r = responses[ph]
    if (r === undefined) throw new Error(`シナリオに ${ph} の応答が定義されていない`)
    const value = typeof r === 'function' ? r(counters[ph], prompt) : r
    if (value instanceof Error) throw value
    return value
  }
}

const OK_WORKSPACE = { ok: true, worktree_path: '/tmp/wt/x', branch: 'parallel-loop/x', base_commit: 'abc1234def5678' }
// 起点コミットを報告できなかった Setup（プロンプトの分岐が変わる）
const NO_BASE_WORKSPACE = { ok: true, worktree_path: '/tmp/wt/x', branch: 'parallel-loop/x' }
// changed_files は必須（省略すると deriveVerifyResult が fail に倒す）。
// スタブが現実と違う形を返すと欠陥を検出できないため、実際の応答と同じ形にする
const PASS_VERIFY = { status: 'pass', exit_code: 0, failures: 0, total: 3, output_excerpt: '3 passed', changed_files: ['src/a.ts'] }
const APPROVE_EVAL = { task_signal: 'CONTINUE', issues: [], summary: 'ok' }
// 統合と検証までの報告。PR の URL は Publish が返す（Integrate は PR を作らない）
const OK_INTEGRATION = {
  ok: true,
  integration_branch: 'feature/parallel-loop-integration',
  base_commit: 'base0001',
  merged_tasks: ['A'],
  verify_exit_code: 0,
  verify_failures: 0,
}
// 出口の後半の既定。シナリオが定義しなければ「指摘なし」「PR 作成成功」として回す
const EXIT_DEFAULTS = {
  CrossReview: { findings: [], summary: '指摘なし' },
  Refute: { judgements: [] },
  Publish: { ok: true, pr_url: 'https://example.com/pull/1' },
}

async function runScenario(responses, args = 'テスト目標') {
  const calls = []
  const logs = []
  const result = await run(
    args,
    makeAgent({ ...EXIT_DEFAULTS, ...responses }, calls),
    parallel,
    () => {},
    m => logs.push(m),
    { total: null, spent: () => 0, remaining: () => Infinity },
    async () => {}
  )
  return { result, calls, logs }
}

// --- 判定ヘルパー ---------------------------------------------------------

let pass = 0
let fail = 0
function check(name, cond, detail) {
  if (cond) {
    console.log(`PASS: ${name}`)
    pass++
  } else {
    console.log(`FAIL: ${name} — ${detail}`)
    fail++
  }
}
const countPhase = (calls, ph) => calls.filter(c => c.phase === ph).length
const promptOf = (calls, ph, n = 1) => (calls.filter(c => c.phase === ph)[n - 1] || {}).prompt || ''

// --- シナリオ -------------------------------------------------------------

// 1. 正常系: 2タスクが承認され、1本のPRになる
{
  const { result, calls } = await runScenario({
    Orchestrate: n => (n === 1
      ? { tasks: [{ description: 'A' }, { description: 'B' }], done: true }
      : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: APPROVE_EVAL,
    Integrate: { ...OK_INTEGRATION, merged_tasks: ['A', 'B'] },
  })
  check('正常系: 承認2件がPRになる', result.prUrl === 'https://example.com/pull/1', `prUrl=${result.prUrl}`)
  check('正常系: completed に承認済み2件', result.completed.length === 2, `completed=${result.completed.length}`)
  check('正常系: 打ち切り扱いにならない', result.stoppedEarly === false && result.stopReason === null,
    `stoppedEarly=${result.stoppedEarly} stopReason=${result.stopReason}`)
  check('正常系: Integrate は1回だけ', countPhase(calls, 'Integrate') === 1, `Integrate=${countPhase(calls, 'Integrate')}`)

  // 統合工程は本体ツリーの未コミット変更を理由に中止しない。以前は空でなければ何もせず
  // ok:false を返す指示だったが、承認済みの成果がPRにならないまま終わる実害が出た
  // （23エージェント・2時間ぶんの成果が settings.json の1行で統合されなかった）
  const integratePrompt = promptOf(calls, 'Integrate')
  check('Integrate: 未コミット変更を中止理由にしない',
    !integratePrompt.includes('本体ツリーに未コミットの変更がある') && integratePrompt.includes('中断しないこと'),
    `prompt=${integratePrompt.slice(0, 200)}`)
  check('Integrate: 他人の変更を巻き込む一括コミットは禁じたまま',
    integratePrompt.includes('git add -A') && integratePrompt.includes('git commit -a'),
    'プロンプトに一括ステージング・コミットの禁止が無い')
}

// 2. 再分解待ち（BACK）が次ラウンドで拾われない: 無言で消さず打ち切りにする
{
  const { result, calls } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [{ description: '曖昧なタスク' }], done: false } : { tasks: [], done: false }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: { task_signal: 'BACK', issues: [], back_reason: '粒度が大きすぎる' },
  })
  const inEscalated = result.escalated.some(e => e.task === '曖昧なタスク')
  check('BACK: 拾われなかったタスクが escalated に残る', inEscalated,
    `escalated=${JSON.stringify(result.escalated.map(e => e.task))}`)
  check('BACK: 正常終了と report されない', result.stoppedEarly === true && !!result.stopReason,
    `stoppedEarly=${result.stoppedEarly} stopReason=${result.stopReason}`)
  check('BACK: 承認が無いので Integrate を呼ばない', countPhase(calls, 'Integrate') === 0,
    `Integrate=${countPhase(calls, 'Integrate')}`)
}

// 3. 検証ゲート: 2回落ちたらレビューに回さず打ち切る
{
  const { result, calls } = await runScenario({
    Orchestrate: { tasks: [{ description: '壊れた実装' }], done: true },
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: { status: 'fail', exit_code: 1, failures: 2, total: 3, output_excerpt: '2 failed' },
    Evaluate: APPROVE_EVAL,
  })
  check('検証ゲート: reviewer を呼ばない', countPhase(calls, 'Evaluate') === 0, `Evaluate=${countPhase(calls, 'Evaluate')}`)
  check('検証ゲート: 2回試して打ち切る', countPhase(calls, 'Verify') === 2, `Verify=${countPhase(calls, 'Verify')}`)
  check('検証ゲート: 理由が検証失敗として残る',
    result.escalated.length === 1 && /検証を通過できず/.test(result.escalated[0].reason || ''),
    `reason=${result.escalated[0] && result.escalated[0].reason}`)
}

// 4. 作業領域を用意できないタスクは着手しない
{
  const { result, calls } = await runScenario({
    Orchestrate: { tasks: [{ description: 'worktree 不可' }], done: true },
    Setup: { ok: false, error: 'ディスク不足' },
    Implement: '呼ばれないはず',
    Verify: PASS_VERIFY,
    Evaluate: APPROVE_EVAL,
  })
  check('Setup 失敗: Implement を呼ばない', countPhase(calls, 'Implement') === 0, `Implement=${countPhase(calls, 'Implement')}`)
  check('Setup 失敗: エスカレーションされる',
    result.escalated.length === 1 && /作業領域を用意できなかった/.test(result.escalated[0].reason || ''),
    `escalated=${JSON.stringify(result.escalated)}`)
}

// 5. 未実行キュー: 1ラウンドの上限を超えた分が次ラウンドで実行される
{
  const { result, calls } = await runScenario({
    Orchestrate: n => (n === 1
      ? { tasks: Array.from({ length: 7 }, (_, i) => ({ description: `T${i + 1}` })), done: true }
      : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: APPROVE_EVAL,
    Integrate: { ...OK_INTEGRATION, merged_tasks: ['T1'] },
  })
  check('持ち越し: 7件すべてが実行される', countPhase(calls, 'Setup') === 7, `Setup=${countPhase(calls, 'Setup')}`)
  check('持ち越し: 未実行は残らない', result.unexecuted.length === 0, `unexecuted=${JSON.stringify(result.unexecuted)}`)
  check('持ち越し: 2ラウンドで終わる', result.rounds === 2, `rounds=${result.rounds}`)
}

// 6. 例外を投げたタスクが消えない
{
  const { result } = await runScenario({
    Orchestrate: n => (n === 1
      ? { tasks: [{ description: '落ちるタスク' }, { description: '通るタスク' }], done: true }
      : { tasks: [], done: true }),
    Setup: (n) => (n === 1 ? new Error('agent が落ちた') : OK_WORKSPACE),
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: APPROVE_EVAL,
    Integrate: { ...OK_INTEGRATION, merged_tasks: ['通るタスク'] },
  })
  const all = result.completed.map(c => c.task).concat(result.escalated.map(e => e.task))
  check('例外: どちらのタスクも消えない', all.length === 2, `残ったタスク=${JSON.stringify(all)}`)
  check('例外: 例外側はエスカレーションされる',
    result.escalated.some(e => /例外が発生した/.test(e.reason || '')),
    `escalated=${JSON.stringify(result.escalated.map(e => e.reason))}`)
}

// 7. integrate: false のときは統合もPR作成もしない
{
  const { result, calls } = await runScenario(
    {
      Orchestrate: n => (n === 1 ? { tasks: [{ description: 'ドキュメント作成' }], done: true } : { tasks: [], done: true }),
      Setup: OK_WORKSPACE,
      Implement: '書きました',
      Verify: { status: 'not_applicable', changed_files: ['docs/a.md'], output_excerpt: 'docs only' },
      Evaluate: APPROVE_EVAL,
    },
    { goal: 'ドキュメントを作る', integrate: false }
  )
  check('integrate:false: Integrate を呼ばない', countPhase(calls, 'Integrate') === 0, `Integrate=${countPhase(calls, 'Integrate')}`)
  check('integrate:false: PR は作られない', result.prUrl === null, `prUrl=${result.prUrl}`)
  check('integrate:false: ブランチは workspaces で返る',
    result.workspaces.length === 1 && result.workspaces[0].branch === 'parallel-loop/x',
    `workspaces=${JSON.stringify(result.workspaces)}`)
}

// 8. 統合後の検証が失敗したら完了扱いにしない
{
  const { result, calls } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [{ description: 'A' }], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: APPROVE_EVAL,
    Integrate: { ...OK_INTEGRATION, verify_exit_code: 1, verify_failures: 2 },
  })
  check('統合後検証: 失敗なら prUrl を返さない', result.prUrl === null, `prUrl=${result.prUrl}`)
  check('統合後検証: 失敗なら横断レビューも PR 作成もしない',
    countPhase(calls, 'CrossReview') === 0 && countPhase(calls, 'Publish') === 0,
    `CrossReview=${countPhase(calls, 'CrossReview')} Publish=${countPhase(calls, 'Publish')}`)
  check('統合後検証: 失敗なら crossReview は null', result.crossReview === null, `crossReview=${JSON.stringify(result.crossReview)}`)
  check('統合後検証: 統合失敗としてエスカレーションされる',
    result.escalated.some(e => /統合・PR作成が完了しなかった/.test(e.reason || '')),
    `escalated=${JSON.stringify(result.escalated.map(e => e.reason))}`)
}

// 9. 進捗が止まったら打ち切る（人の判断が必要な指摘だけが出続けるケース）
{
  const { result } = await runScenario({
    Orchestrate: { tasks: [{ description: '判断待ち' }], done: false },
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: {
      task_signal: 'CONTINUE',
      issues: [{ disposition: 'human_decision_required', title: '方式選択', description: 'd', evidence: 'e', severity: 'major', next_action: 'n', decision_question: 'どちら？', decision_options: ['A', 'B'] }],
    },
  })
  check('進捗なし: 2ラウンド連続で承認ゼロなら打ち切る',
    result.stoppedEarly === true && /1件も承認されなかった/.test(result.stopReason || ''),
    `stopReason=${result.stopReason}`)
  check('進捗なし: 無限ループしない（10ラウンドの安全上限より手前で止まる）',
    result.rounds <= 3, `rounds=${result.rounds}`)
}

// 10. Orchestrate が失敗したら「目標達成」にしない
for (const [label, response] of [['null を返す', null], ['done を返さず空を返す', { tasks: [], done: false }]]) {
  const { result } = await runScenario({ Orchestrate: response })
  check(`入口の失敗: オーケストレーターが${label}場合に正常終了にしない`,
    result.stoppedEarly === true && !!result.stopReason,
    `stoppedEarly=${result.stoppedEarly} stopReason=${result.stopReason}`)
}

// 11. 統合の完了条件（検証の報告・取り込み件数）
{
  const base = {
    Orchestrate: n => (n === 1 ? { tasks: [{ description: 'A' }], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: APPROVE_EVAL,
  }
  const noReport = await runScenario({ ...base, Integrate: { ok: true, integration_branch: 'feature/parallel-loop-integration' } })
  check('統合ゲート: 検証を報告しない統合は完了扱いにしない', noReport.result.prUrl === null,
    `prUrl=${noReport.result.prUrl}`)

  const skipped = await runScenario({ ...base, Integrate: { ok: true, integration_branch: 'feature/parallel-loop-integration', verify_skipped_reason: 'ドキュメントのみ', merged_tasks: ['A'] }, Publish: { ok: true, pr_url: 'https://example.com/pull/6' } })
  check('統合ゲート: 対象外の理由を書けば完了できる', skipped.result.prUrl === 'https://example.com/pull/6',
    `prUrl=${skipped.result.prUrl}`)

  const allConflicted = await runScenario({ ...base, Integrate: { ...OK_INTEGRATION, pr_url: 'https://example.com/pull/7', merged_tasks: [], conflicted_tasks: ['A'] } })
  check('統合ゲート: 1本も取り込めていなければ完了扱いにしない', allConflicted.result.prUrl === null,
    `prUrl=${allConflicted.result.prUrl}`)
  // 統合の工程は PR を作らない。作ったと報告されても横断レビューを経ていないので出口の成果にしない
  check('統合ゲート: 1本も取り込めていなければ PR 作成に進まない',
    countPhase(allConflicted.calls, 'Publish') === 0 && !!allConflicted.result.integration && allConflicted.result.integration.pr_url === null,
    `Publish=${countPhase(allConflicted.calls, 'Publish')} pr_url=${allConflicted.result.integration && allConflicted.result.integration.pr_url}`)

  const noBranch = await runScenario({ ...base, Integrate: { ok: true, merged_tasks: ['A'], verify_exit_code: 0, verify_failures: 0 } })
  check('統合ゲート: 統合ブランチ名が報告されなければ push 先が無いので PR 作成に進まない',
    noBranch.result.prUrl === null && countPhase(noBranch.calls, 'Publish') === 0
      && noBranch.result.escalated.some(e => /統合ブランチ名が報告されなかった/.test(e.reason || '')),
    `prUrl=${noBranch.result.prUrl} escalated=${JSON.stringify(noBranch.result.escalated.map(e => e.reason))}`)
}

// 12. 変更が1件も報告されない「検証対象外」は通さない
{
  const { result } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [{ description: '何も作らない' }], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: { status: 'not_applicable', changed_files: [], output_excerpt: 'no changes' },
    Evaluate: APPROVE_EVAL,
  })
  check('検証対象外: 変更ファイルが0件なら却下する（コミット漏れを承認しない）',
    result.completed.length === 0 && result.escalated.length === 1,
    `completed=${result.completed.length} escalated=${JSON.stringify(result.escalated.map(e => e.reason))}`)
}

// 13. 再分解されて置き換わった旧タスクの作業領域が残る
{
  const { result } = await runScenario({
    Orchestrate: n => (n === 1
      ? { tasks: [{ description: 'あいまい' }], done: false }
      : n === 2 ? { tasks: [{ description: '分割後' }], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: n => (n === 1 ? { task_signal: 'BACK', issues: [], back_reason: '粒度' } : APPROVE_EVAL),
    Integrate: { ...OK_INTEGRATION, merged_tasks: ['分割後'] },
  })
  check('再分解: 置き換わった旧タスクが superseded に残る',
    result.superseded.length === 1 && result.superseded[0].task === 'あいまい',
    `superseded=${JSON.stringify(result.superseded.map(x => x.task))}`)
  check('再分解: 旧タスクの作業領域が workspaces にも載る',
    result.workspaces.some(w => w.status === 'superseded'),
    `workspaces=${JSON.stringify(result.workspaces.map(w => w.status))}`)
}

// 14. agent が null を返しても意図した理由で止まる
{
  const { result } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [{ description: 'A' }], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: null,
    Evaluate: APPROVE_EVAL,
  })
  check('null 応答: Verify が null でも例外にせず差し戻す',
    result.escalated.length === 1 && !/例外が発生/.test(result.escalated[0].reason || ''),
    `reason=${result.escalated[0] && result.escalated[0].reason}`)
}
{
  const { result } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [{ description: 'A' }], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: null,
  })
  check('null 応答: Evaluate が null なら承認の根拠なしとして扱う',
    result.escalated.length === 1 && /レビュー結果を取得できなかった/.test(result.escalated[0].reason || ''),
    `reason=${result.escalated[0] && result.escalated[0].reason}`)
}

// 15. レビュアーが「何をするタスクか」と「どこを見るか」を受け取る。
//     どちらも渡さないと、レビューは実装者の自己申告文だけを根拠にすることになる
{
  const { calls } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [{ description: '認証のリトライを直す' }], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: APPROVE_EVAL,
    Integrate: OK_INTEGRATION,
  }, '認証まわりの信頼性を上げる')
  const ep = promptOf(calls, 'Evaluate')
  check('Evaluate: タスクの内容が渡る', ep.includes('認証のリトライを直す'), `prompt=${ep.slice(0, 120)}`)
  check('Evaluate: 目標が渡る', ep.includes('認証まわりの信頼性を上げる'), `prompt=${ep.slice(0, 120)}`)
  const ip = promptOf(calls, 'Integrate')
  // 以前は git status に --untracked-files=no を付けることで未追跡ファイルだけを中断理由から
  // 外していた。いまは追跡済みの未コミット変更も中断理由にしないため、フラグではなく
  // 指示の文言で確認する（出口に届かなくなる経路を塞ぐ意図は同じ）
  check('Integrate: 未コミット変更の有無では中断しない（出口に届かなくなる）',
    ip.includes('追跡済み・未追跡のどちらに未コミットの変更があっても中断しないこと'), `prompt=${ip.slice(0, 200)}`)
  check('Evaluate: 差分の起点が渡る（HEAD からの差分ではない）',
    ep.includes('abc1234def5678') && !ep.includes('HEAD からの差分だけ'), `prompt=${ep.slice(0, 200)}`)
}
// 32. レビューに実装者の報告文を渡さない。実装者の見方に引きずられ、差分を読まずに
//     報告の主張を追認するのを防ぐ。人の判断に回す「受け入れ条件の解釈が分かれる」の段落だけは渡す
{
  const { calls } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [{ description: 'A' }], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました。境界値もすべて確認済みで問題ありません',
    Verify: PASS_VERIFY,
    Evaluate: APPROVE_EVAL,
    Integrate: OK_INTEGRATION,
  })
  const ep = promptOf(calls, 'Evaluate')
  check('Evaluate: 実装者の報告文を渡さない', !ep.includes('境界値もすべて確認済み'), `prompt=${ep.slice(-200)}`)
}
{
  const { calls } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [{ description: 'A' }], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '受け入れ条件の解釈が分かれる: 「月末」を暦の月末と営業日の月末のどちらにも取れる。暦の月末で実装した\n\n実装しました。問題ありません',
    Verify: PASS_VERIFY,
    Evaluate: APPROVE_EVAL,
    Integrate: OK_INTEGRATION,
  })
  const ep = promptOf(calls, 'Evaluate')
  check('Evaluate: 解釈が分かれるという段落は渡す', ep.includes('暦の月末で実装した'), `prompt=${ep.slice(-300)}`)
  check('Evaluate: 解釈の段落のあとの報告文は渡さない', !ep.includes('問題ありません'), `prompt=${ep.slice(-300)}`)
}
{
  const { calls } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [{ description: 'A' }], done: true } : { tasks: [], done: true }),
    Setup: NO_BASE_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: APPROVE_EVAL,
    Integrate: OK_INTEGRATION,
  })
  const ep = promptOf(calls, 'Evaluate')
  const vp = promptOf(calls, 'Verify')
  check('起点不明: レビュー・検証のプロンプトに未解決のプレースホルダを残さない',
    !/<起点>/.test(ep) && !/<起点>/.test(vp), `eval=${ep.slice(0, 200)} verify=${vp.slice(0, 200)}`)
  check('起点不明: それでも差分の取り方を具体的に指示する',
    /git log --oneline/.test(ep) && /git log --oneline/.test(vp), `eval=${ep.slice(0, 200)}`)
}

// 16. BACK されたタスクは、実際に再分解された場合だけ置き換え扱いにする。
//     持ち越しタスクが残っているだけで superseded に落とすと、再分解も エスカレーションも
//     されないまま返り値からも PR 本文からも消える（正常終了として報告される）
{
  const tasks7 = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'].map(d => ({ description: d }))
  const { result } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: tasks7, done: false } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: (n, prompt) => (prompt.includes('このタスク: T1')
      ? { task_signal: 'BACK', back_reason: '粒度が大きすぎる', issues: [], summary: 'ng' }
      : APPROVE_EVAL),
    Integrate: { ...OK_INTEGRATION, merged_tasks: ['T2'] },
  })
  check('BACK: 持ち越しがあるだけでは置き換え扱いにしない',
    result.superseded.length === 0, `superseded=${JSON.stringify(result.superseded.map(x => x.task))}`)
  check('BACK: 再分解されなかったタスクを人へ返す',
    result.escalated.some(e => e.task === 'T1'), `escalated=${JSON.stringify(result.escalated.map(e => e.task))}`)
  check('BACK: 残りのタスクは実行され承認される',
    result.completed.length === 6, `completed=${result.completed.length}`)
}

// 17. 実行枠が埋まっているラウンドでは再分解を求めていないので、拒否とみなさず持ち越す
{
  const tasks10 = Array.from({ length: 10 }, (_, i) => ({ description: `U${i + 1}` }))
  const { result, logs } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: tasks10, done: false } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: (n, prompt) => (prompt.includes('このタスク: U1')
      ? { task_signal: 'BACK', back_reason: '粒度が大きすぎる', issues: [], summary: 'ng' }
      : APPROVE_EVAL),
    Integrate: { ...OK_INTEGRATION, merged_tasks: ['U2'] },
  })
  check('BACK: 枠が埋まっているラウンドでは持ち越す（拒否とみなさない）',
    logs.some(m => /実行枠が空くまで持ち越し/.test(m)), `logs=${JSON.stringify(logs.slice(0, 8))}`)
  check('BACK: 持ち越した後も最終的に人へ返る',
    result.escalated.some(e => e.task === 'U1') && result.superseded.length === 0,
    `escalated=${JSON.stringify(result.escalated.map(e => e.task))} superseded=${result.superseded.length}`)
}

// 18. 目標がファイルのパスで渡された場合、その中身を目標として読む
{
  const { result, calls, logs } = await runScenario({
    Orchestrate: (n, prompt) => (prompt.includes('/tmp/goal.txt')
      ? { found: true, goal: 'ファイルに書かれた目標', written_at: '2026-08-07 18:00' }
      : (n === 2 ? { tasks: [{ description: 'A' }], done: true } : { tasks: [], done: true })),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: APPROVE_EVAL,
    Integrate: OK_INTEGRATION,
  }, '/tmp/goal.txt')
  check('目標ファイル: パスが渡されたら中身を目標にする',
    promptOf(calls, 'Orchestrate', 2).includes('ファイルに書かれた目標'),
    `prompt=${promptOf(calls, 'Orchestrate', 2).slice(0, 80)}`)
  check('目標ファイル: 読み取りは1回だけで、そのまま最後まで回る',
    calls.filter(c => c.label === 'read-goal-file').length === 1 && result.prUrl === 'https://example.com/pull/1',
    `count=${calls.filter(c => c.label === 'read-goal-file').length} prUrl=${result.prUrl}`)
  check('目標ファイル: いつ保存された目標かをログに出す',
    logs.some(m => m.includes('2026-08-07 18:00')),
    `logs=${JSON.stringify(logs.slice(0, 3))}`)
}
{
  let threw = null
  try {
    await runScenario({
      Orchestrate: () => ({ found: false, reason: 'ファイルが無い' }),
    }, '/tmp/missing.txt')
  } catch (e) { threw = e }
  check('目標ファイル: 読めなければ目標を創作せず停止する',
    threw !== null && /目標ファイル .* を読めませんでした/.test(threw.message),
    `threw=${threw && threw.message}`)
}
{
  // 目標そのものがパスに見えない普通の文字列なら、ファイル読み取りを挟まない
  const { calls } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [{ description: 'A' }], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: APPROVE_EVAL,
    Integrate: OK_INTEGRATION,
  }, 'src/ の3ファイルを直す')
  check('目標ファイル: 通常の目標文字列ではファイル読み取りをしない',
    calls.filter(c => c.label === 'read-goal-file').length === 0,
    `count=${calls.filter(c => c.label === 'read-goal-file').length}`)
}
{
  let threw = null
  try {
    await runScenario({ Orchestrate: () => ({ tasks: [], done: true }) }, null)
  } catch (e) { threw = e }
  check('目標なし: 引数が無ければ目標を創作せず停止する',
    threw !== null && /goal が指定されていません/.test(threw.message),
    `threw=${threw && threw.message}`)
}

// 22. タスクごとの実行環境。worktree はファイルしか分けないので、テストが触る共有資源
//     （DB・ポート等）は Setup が識別子で分け、Implement と Verify の両方に同じ有効化手順を渡す
{
  const { result, calls } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [{ description: 'A' }], done: true } : { tasks: [], done: true }),
    Setup: {
      ...OK_WORKSPACE,
      env_activation: 'export DB_NAME=mydb_r1t1\nexport APP_PORT=18081',
      env_resources: ['mysql database mydb_r1t1'],
    },
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: APPROVE_EVAL,
    Integrate: OK_INTEGRATION,
  })
  const ip = promptOf(calls, 'Implement')
  const vp = promptOf(calls, 'Verify')
  check('実行環境: Implement に有効化手順が渡る',
    ip.includes('DB_NAME=mydb_r1t1'), `prompt=${ip.slice(0, 100)}`)
  check('実行環境: Verify にも同じ手順が渡る（実装時と検証時で別資源を見ない）',
    vp.includes('DB_NAME=mydb_r1t1'), `prompt=${vp.slice(0, 100)}`)
  // 統合後の検証は本体ツリーで走るので、開発者の既定環境を壊さない指示が要る
  // DevContainer はリポジトリを /workspace へ直接マウントするため、親が / になり書けない。
  // 兄弟固定だと worktree の作成に失敗するので、書けるかを確かめて退避先へ回す
  check('作業領域: 親に書けない場合のリポジトリ内フォールバックを指示する',
    /\.parallel-loop-worktrees/.test(promptOf(calls, 'Setup')) && /-w /.test(promptOf(calls, 'Setup')),
    `prompt=${promptOf(calls, 'Setup').slice(0, 160)}`)
  check('実行環境: 統合後の検証にも既定環境を壊さない指示を渡す',
    /開発者が対話的に使っている環境/.test(promptOf(calls, 'Integrate')),
    `prompt=${promptOf(calls, 'Integrate').slice(0, 120)}`)
  check('実行環境: 作った外部資源を返り値に載せる（人が片付けられるように）',
    result.workspaces.some(w => (w.env_resources || []).includes('mysql database mydb_r1t1')),
    `workspaces=${JSON.stringify(result.workspaces)}`)
}
{
  // 共有資源に触らないリポジトリでは何も足さない（不要な指示でプロンプトを膨らませない）
  const { calls } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [{ description: 'A' }], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Evaluate: APPROVE_EVAL,
    Integrate: OK_INTEGRATION,
  })
  check('実行環境: 分ける必要が無ければ有効化の指示を足さない',
    !promptOf(calls, 'Implement').includes('このタスク専用の実行環境があります'),
    `prompt=${promptOf(calls, 'Implement').slice(0, 100)}`)
}

// 23. dry_run: 最初の分解を返して止まる。作業ツリーを作る前なので、分割の粒度・base・
// integrate を人が確かめてから本番の起動へ進める
{
  const { result, calls } = await runScenario(
    { Orchestrate: { tasks: [{ description: 'A', acceptance_criteria: ['A は 400 を返す'], allowed_paths: ['docs/a/**'] }, { description: 'B' }], done: false } },
    { goal: '4つのドキュメントを作る', base: 'main', dry_run: true }
  )
  check('dry_run: 受け入れ条件と変更範囲もタスクごとに見せる',
    Array.isArray(result.taskDetails) && result.taskDetails.length === 2
      && result.taskDetails[0].acceptance_criteria[0] === 'A は 400 を返す'
      && result.taskDetails[0].allowed_paths[0] === 'docs/a/**'
      && result.taskDetails[1].acceptance_criteria.length === 0,
    `taskDetails=${JSON.stringify(result.taskDetails)}`)
  check('dry_run: 分解結果を返す', Array.isArray(result.tasks) && result.tasks.length === 2,
    `tasks=${JSON.stringify(result.tasks)}`)
  check('dry_run: dryRun フラグを立てて返す', result.dryRun === true, `dryRun=${result.dryRun}`)
  check('dry_run: Setup を呼ばない（作業ツリーを作らない）', countPhase(calls, 'Setup') === 0,
    `Setup=${countPhase(calls, 'Setup')}`)
  check('dry_run: Implement を呼ばない（ファイルを変更しない）', countPhase(calls, 'Implement') === 0,
    `Implement=${countPhase(calls, 'Implement')}`)
  check('dry_run: Integrate を呼ばない', countPhase(calls, 'Integrate') === 0,
    `Integrate=${countPhase(calls, 'Integrate')}`)
  check('dry_run: Orchestrate は1回だけ（2ラウンド目に入らない）', countPhase(calls, 'Orchestrate') === 1,
    `Orchestrate=${countPhase(calls, 'Orchestrate')}`)
  check('dry_run: そのまま渡せる実行用の args を返す',
    !!result.argsToRun && result.argsToRun.goal === '4つのドキュメントを作る'
      && result.argsToRun.base === 'main' && result.argsToRun.integrate === true,
    `argsToRun=${JSON.stringify(result.argsToRun)}`)
}

// 24. 出口: 統合 → 横断レビュー（4観点を reviewer で並列）→ Publish。指摘が無ければ反証は起動しない
const ONE_TASK = {
  Orchestrate: n => (n === 1 ? { tasks: [{ description: 'A' }], done: true } : { tasks: [], done: true }),
  Setup: OK_WORKSPACE,
  Implement: '実装しました',
  Verify: PASS_VERIFY,
  Evaluate: APPROVE_EVAL,
  Integrate: OK_INTEGRATION,
}
// lens の title の先頭語でどの観点の呼び出しかを見分ける
const lensOf = prompt => (/「仕様突合」/.test(prompt) ? 'spec'
  : /「並行性/.test(prompt) ? 'concurrency'
    : /「認可/.test(prompt) ? 'authz'
      : /「機能完結性/.test(prompt) ? 'completeness' : 'unknown')
// 横断レビューまで到達しなかった場合（crossReview: null）も例外で止めず FAIL として数えるため
const CR_EMPTY = { findings: [], rejected: [], missing_lenses: [] }
const finding = (over = {}) => ({
  title: 'ロック順の逆転', description: 'タスクAとBでロック取得順が逆', evidence: 'src/a.ts:10 と src/b.ts:20',
  severity: 'major', fix_cost: 'high', file: 'src/a.ts', line_start: 10, line_end: 12, ...over,
})
{
  const { result, calls } = await runScenario(ONE_TASK)
  const cr = calls.filter(c => c.phase === 'CrossReview')
  check('横断レビュー: 4観点を1回ずつ起動する',
    cr.length === 4 && new Set(cr.map(c => lensOf(c.prompt))).size === 4 && !cr.some(c => lensOf(c.prompt) === 'unknown'),
    `lenses=${JSON.stringify(cr.map(c => lensOf(c.prompt)))}`)
  check('横断レビュー: 既定のエージェントで起動する（同梱しないエージェント種別に頼らない）', cr.every(c => c.agentType === undefined),
    `agentType=${JSON.stringify(cr.map(c => c.agentType))}`)
  check('横断レビュー: 統合ブランチの起点からの差分を見させる',
    cr.every(c => c.prompt.includes('base0001..feature/parallel-loop-integration')), `prompt=${(cr[0] || {}).prompt?.slice(0, 200)}`)
  check('横断レビュー: 認可の観点に識別子階層による分離を含める',
    cr.some(c => lensOf(c.prompt) === 'authz' && /識別子階層/.test(c.prompt) && /テナント/.test(c.prompt)), 'authz のプロンプトに識別子階層が無い')
  check('横断レビュー: 詳細基準は対象リポジトリの定義に従わせる',
    cr.every(c => c.prompt.includes('対象リポジトリ自身の定義')), 'プロジェクト定義への委譲が無い')
  check('横断レビュー: 指摘が無ければ反証を起動しない', countPhase(calls, 'Refute') === 0, `Refute=${countPhase(calls, 'Refute')}`)
  const order = calls.map(c => c.phase).filter(p => ['Integrate', 'CrossReview', 'Publish'].includes(p))
  check('出口: 統合 → 横断レビュー → PR 作成の順に進む',
    order[0] === 'Integrate' && order[order.length - 1] === 'Publish' && order.indexOf('Publish') > order.lastIndexOf('CrossReview'),
    `order=${JSON.stringify(order)}`)
  check('出口: Integrate には push・PR 作成をさせない',
    /push と PR 作成はこの後の別の工程が行う/.test(promptOf(calls, 'Integrate')) && !/gh pr create/.test(promptOf(calls, 'Integrate')),
    `prompt=${promptOf(calls, 'Integrate').slice(0, 120)}`)
  check('出口: Publish の結果が prUrl になる', result.prUrl === 'https://example.com/pull/1', `prUrl=${result.prUrl}`)
  check('出口: PR 本文に横断レビューの節を入れさせる',
    /## 横断レビューの指摘/.test(promptOf(calls, 'Publish')) && /指摘なし/.test(promptOf(calls, 'Publish')),
    `prompt=${promptOf(calls, 'Publish').slice(0, 200)}`)
  check('出口: 返り値に横断レビューの結果を載せる',
    result.crossReview && (result.crossReview || CR_EMPTY).findings.length === 0 && (result.crossReview || CR_EMPTY).missing_lenses.length === 0,
    `crossReview=${JSON.stringify(result.crossReview)}`)
}

// 25. 2観点が同じ箇所を指摘したら反証に回さず、PR を止めずに人へ返す
{
  const { result, calls } = await runScenario({
    ...ONE_TASK,
    CrossReview: (n, prompt) => (['spec', 'concurrency'].includes(lensOf(prompt)) ? { findings: [finding()] } : { findings: [] }),
  })
  check('横断レビュー: 複数体が報告した指摘は反証に回さない', countPhase(calls, 'Refute') === 0, `Refute=${countPhase(calls, 'Refute')}`)
  check('横断レビュー: 指摘があっても PR は作る（出口は人のレビュー）', result.prUrl === 'https://example.com/pull/1', `prUrl=${result.prUrl}`)
  check('横断レビュー: 対応が必要な指摘を escalated に積む',
    result.escalated.some(e => /横断レビューの指摘: ロック順の逆転/.test(e.task)), `escalated=${JSON.stringify(result.escalated.map(e => e.task))}`)
  check('横断レビュー: PR 本文に指摘と報告した観点を載せる',
    /ロック順の逆転/.test(promptOf(calls, 'Publish')) && /仕様突合, 並行性/.test(promptOf(calls, 'Publish')),
    `prompt=${promptOf(calls, 'Publish').slice(0, 300)}`)
  check('横断レビュー: 指摘は自動修正しない（Implement は最初の1回だけ）', countPhase(calls, 'Implement') === 1,
    `Implement=${countPhase(calls, 'Implement')}`)
}

// 26. 1体のみ・修正コスト高の指摘は反証に回り、根拠付きの棄却なら消える
{
  const { result, calls } = await runScenario({
    ...ONE_TASK,
    CrossReview: (n, prompt) => (lensOf(prompt) === 'concurrency' ? { findings: [finding()] } : { findings: [] }),
    Refute: { judgements: [{ id: 'X1', verdict: 'reject', evidence_kind: 'code_line', evidence: 'src/a.ts:8 で両タスクとも accounts→ledger の順に取得している' }] },
  })
  check('反証: 1体のみ・修正コスト高なら反証を1回起動する', countPhase(calls, 'Refute') === 1, `Refute=${countPhase(calls, 'Refute')}`)
  check('反証: 反証役に制約を渡す',
    /反証役の制約/.test(promptOf(calls, 'Refute')) && /推測/.test(promptOf(calls, 'Refute')),
    `prompt=${promptOf(calls, 'Refute').slice(0, 200)}`)
  check('反証: 根拠付きの棄却は escalated に積まない',
    !result.escalated.some(e => /横断レビューの指摘/.test(e.task)), `escalated=${JSON.stringify(result.escalated.map(e => e.task))}`)
  check('反証: 棄却したことと根拠は PR 本文と返り値に残す',
    (result.crossReview || CR_EMPTY).rejected.length === 1 && /反証で棄却した指摘 1 件/.test(promptOf(calls, 'Publish')),
    `rejected=${(result.crossReview || CR_EMPTY).rejected.length}`)
}

// 27. 白黒不明なら消さずに強度を下げる（major → minor は PR 本文のみ、escalated には積まない）
{
  const { result, calls } = await runScenario({
    ...ONE_TASK,
    CrossReview: (n, prompt) => (lensOf(prompt) === 'authz' ? { findings: [finding({ title: '加盟店IDの条件漏れ' })] } : { findings: [] }),
    Refute: { judgements: [{ id: 'X1', verdict: 'reject', evidence_kind: 'code_line', evidence: 'おそらく上位で絞り込まれている' }] },
  })
  const kept = (result.crossReview || CR_EMPTY).findings
  check('反証: 推測の根拠では棄却せず強度を下げて保持する',
    kept.length === 1 && kept[0].status === 'downgraded' && kept[0].severity === 'minor',
    `findings=${JSON.stringify(kept.map(k => [k.status, k.severity]))}`)
  check('反証: 強度を下げた指摘も PR 本文に載る',
    /加盟店IDの条件漏れ/.test(promptOf(calls, 'Publish')) && /強度を下げた/.test(promptOf(calls, 'Publish')),
    `prompt=${promptOf(calls, 'Publish').slice(0, 300)}`)
}

// 28. 結果を返さなかった観点を数えて報告する（N 件中 M 件が結果なし）
{
  const { result, calls } = await runScenario({
    ...ONE_TASK,
    CrossReview: (n, prompt) => (lensOf(prompt) === 'completeness' ? null : { findings: [] }),
  })
  check('横断レビュー: 結果なしの観点を件数つきで PR 本文に載せる',
    /観点 4 件中 1 件が結果なし/.test(promptOf(calls, 'Publish')), `prompt=${promptOf(calls, 'Publish').slice(0, 300)}`)
  check('横断レビュー: 結果なしの観点を人へ返す',
    result.escalated.some(e => /横断レビュー（機能完結性/.test(e.task)), `escalated=${JSON.stringify(result.escalated.map(e => e.task))}`)
}

// 29. PR 作成に失敗したら完了扱いにせず、検証済みの統合ブランチが残っていることを伝える
{
  const { result } = await runScenario({ ...ONE_TASK, Publish: { ok: false, error: 'push が拒否された' } })
  check('Publish 失敗: prUrl を返さない', result.prUrl === null, `prUrl=${result.prUrl}`)
  check('Publish 失敗: 理由と統合ブランチを添えて人へ返す',
    result.escalated.some(e => /push が拒否された/.test(e.reason || '') && /feature\/parallel-loop-integration/.test(e.reason || '')),
    `escalated=${JSON.stringify(result.escalated.map(e => e.reason))}`)
}

// 30. 受け入れ条件: Implement はテストから書かせ、Verify は0件実行の合格を認めない
{
  const withAc = { description: '返金APIを追加', acceptance_criteria: ['返金額が売上額を超えたら400を返す', '他テナントの売上は返金できない'] }
  const { result, calls } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [withAc], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: { ...PASS_VERIFY, total: 0, output_excerpt: '0 tests run' },
    Evaluate: APPROVE_EVAL,
  })
  check('受け入れ条件: Implement に条件と「テストを先に書く」指示が渡る',
    promptOf(calls, 'Implement').includes('他テナントの売上は返金できない') && /受け入れ条件ごとに対応するテストを書いて失敗する/.test(promptOf(calls, 'Implement')),
    `prompt=${promptOf(calls, 'Implement').slice(0, 300)}`)
  check('受け入れ条件: Verify に条件が渡る', promptOf(calls, 'Verify').includes('返金額が売上額を超えたら400を返す'),
    `prompt=${promptOf(calls, 'Verify').slice(0, 300)}`)
  check('受け入れ条件: 0件実行の合格はレビューに回さず差し戻す',
    countPhase(calls, 'Evaluate') === 0 && result.completed.length === 0 && result.escalated.length === 1,
    `Evaluate=${countPhase(calls, 'Evaluate')} completed=${result.completed.length}`)
  check('受け入れ条件: 差し戻しの理由がテスト0件である',
    /受け入れ条件に対応するテストが1件も実行されていない/.test(promptOf(calls, 'Implement', 2)),
    `prompt=${promptOf(calls, 'Implement', 2).slice(0, 200)}`)
}
{
  // 受け入れ条件の無いタスクは、同じ total:0 の報告でも従来どおり通す（後方互換）
  const { result, calls } = await runScenario({
    ...ONE_TASK,
    Verify: { ...PASS_VERIFY, total: 0 },
  })
  check('受け入れ条件なし: total=0 でも従来どおり承認まで進む', result.completed.length === 1, `completed=${result.completed.length}`)
  check('受け入れ条件なし: Implement にテスト先行の指示を足さない',
    !/受け入れ条件ごとに対応するテストを書いて/.test(promptOf(calls, 'Implement')), 'テスト先行の指示が入っている')
}

// 31. allowed_paths: 範囲外の変更は差し戻し、範囲外のファイルを列挙して伝える
{
  const scoped = { description: '請求の端数処理', allowed_paths: ['src/billing/**', 'test/billing/**'] }
  const { result, calls } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [scoped], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: n => (n === 1
      ? { ...PASS_VERIFY, changed_files: ['src/billing/round.ts', 'src/auth/session.ts'] }
      : { ...PASS_VERIFY, changed_files: ['src/billing/round.ts', 'test/billing/round.test.ts'] }),
    Evaluate: APPROVE_EVAL,
    Integrate: OK_INTEGRATION,
  })
  check('変更範囲: 範囲外の変更はレビュー前に差し戻す', countPhase(calls, 'Verify') === 2 && countPhase(calls, 'Evaluate') === 1,
    `Verify=${countPhase(calls, 'Verify')} Evaluate=${countPhase(calls, 'Evaluate')}`)
  check('変更範囲: 差し戻しに範囲外のファイルを列挙する',
    /src\/auth\/session\.ts/.test(promptOf(calls, 'Implement', 2)) && !/- src\/billing\/round\.ts/.test(promptOf(calls, 'Implement', 2)),
    `prompt=${promptOf(calls, 'Implement', 2).slice(0, 300)}`)
  check('変更範囲: 範囲内に直せば承認まで進む', result.completed.length === 1, `completed=${result.completed.length}`)
  check('変更範囲: 範囲外のファイルを verifyLog に残す',
    result.verifyLog[0].verify_result === 'out_of_scope' && JSON.stringify(result.verifyLog[0].out_of_scope_files) === '["src/auth/session.ts"]',
    `verifyLog=${JSON.stringify(result.verifyLog[0])}`)
}
{
  const scoped = { description: '請求の端数処理', allowed_paths: ['src/billing/**'] }
  const { result } = await runScenario({
    Orchestrate: n => (n === 1 ? { tasks: [scoped], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: { ...PASS_VERIFY, changed_files: ['src/auth/session.ts'] },
    Evaluate: APPROVE_EVAL,
  })
  check('変更範囲: 2回とも範囲外なら理由つきで人へ返す',
    result.escalated.length === 1 && /変更範囲外の変更あり\(src\/auth\/session\.ts\)/.test(result.escalated[0].reason || ''),
    `reason=${result.escalated[0] && result.escalated[0].reason}`)
}
{
  // allowed_paths の無いタスクはどこを変えても従来どおり（後方互換）
  const { result } = await runScenario({ ...ONE_TASK, Verify: { ...PASS_VERIFY, changed_files: ['src/auth/session.ts', 'infra/main.tf'] } })
  check('変更範囲なし: どこを変えても従来どおり承認まで進む', result.completed.length === 1, `completed=${result.completed.length}`)
}

// 33. 受け入れ条件ごとの判定: 評価役は条件ごとに PASS・FAIL・NOT_CHECKED と証拠を返す
{
  const withAc = { description: '返金APIを追加', acceptance_criteria: ['返金額が売上額を超えたら400を返す', '他テナントの売上は返金できない'] }
  const base = {
    Orchestrate: n => (n === 1 ? { tasks: [withAc], done: true } : { tasks: [], done: true }),
    Setup: OK_WORKSPACE,
    Implement: '実装しました',
    Verify: PASS_VERIFY,
    Integrate: OK_INTEGRATION,
  }
  const allPass = { ...APPROVE_EVAL, criteria_results: [
    { index: 1, status: 'PASS', evidence: 'test/refund.test.ts:12 で 400 を確かめている' },
    { index: 2, status: 'PASS', evidence: 'test/refund.test.ts:30 で他テナントを拒否している' },
  ] }
  {
    const { result, calls } = await runScenario({ ...base, Evaluate: allPass })
    check('条件ごとの判定: Evaluate に条件ごとの PASS・FAIL・NOT_CHECKED と証拠を求める',
      /criteria_results/.test(promptOf(calls, 'Evaluate')) && /NOT_CHECKED/.test(promptOf(calls, 'Evaluate')),
      `prompt=${promptOf(calls, 'Evaluate').slice(0, 300)}`)
    check('条件ごとの判定: 全条件が証拠つきの PASS なら承認する', result.completed.length === 1, `completed=${result.completed.length}`)
  }
  {
    // 指摘なしだけを返し、条件を確かめたかを返さない評価は承認の根拠にしない
    const { result, calls } = await runScenario({ ...base, Evaluate: APPROVE_EVAL })
    check('条件ごとの判定: 判定を返さない評価には不足を伝えて出し直させる',
      countPhase(calls, 'Evaluate') === 2 && /criteria_results/.test(promptOf(calls, 'Evaluate', 2)),
      `Evaluate=${countPhase(calls, 'Evaluate')}`)
    check('条件ごとの判定: 出し直しても判定が無ければ承認しない', result.completed.length === 0, `completed=${result.completed.length}`)
  }
  {
    const notChecked = { ...APPROVE_EVAL, criteria_results: [
      allPass.criteria_results[0],
      { index: 2, status: 'NOT_CHECKED', evidence: '他テナントのデータを作る手段が作業領域に無い' },
    ] }
    const { result } = await runScenario({ ...base, Evaluate: notChecked })
    check('条件ごとの判定: 確かめられなかった条件があれば承認せず人へ回す',
      result.completed.length === 0 && result.escalated.length === 1, `completed=${result.completed.length} escalated=${result.escalated.length}`)
    check('条件ごとの判定: 人へ回す理由に、確かめられなかった条件と理由を書く',
      /他テナントの売上は返金できない/.test(result.escalated[0]?.reason || '') && /他テナントのデータを作る手段が作業領域に無い/.test(result.escalated[0]?.reason || ''),
      `reason=${result.escalated[0]?.reason}`)
  }
  {
    const failed = { ...APPROVE_EVAL, criteria_results: [
      allPass.criteria_results[0],
      { index: 2, status: 'FAIL', evidence: '他テナントの売上を返金できてしまう（src/refund.ts:40 で tenant を見ていない）' },
    ] }
    const { calls } = await runScenario({ ...base, Evaluate: n => (n === 1 ? failed : allPass) })
    check('条件ごとの判定: FAIL の条件は、条件と証拠を添えて実装者へ差し戻す',
      countPhase(calls, 'Implement') === 2 && /他テナントの売上は返金できない/.test(promptOf(calls, 'Implement', 2)) && /src\/refund\.ts:40/.test(promptOf(calls, 'Implement', 2)),
      `prompt=${promptOf(calls, 'Implement', 2).slice(0, 400)}`)
  }
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`)
process.exit(fail > 0 ? 1 : 0)
