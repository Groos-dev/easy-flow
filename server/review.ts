import { SessionState } from '../src/shared/domain.ts'
import { t as tr } from "../src/shared/i18n.ts"
import { execFile } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { Worktree } from './db.ts'
import { AppServer } from './codex.ts'
import { parseFrontmatter } from './markdown.ts'

const exec = promisify(execFile)

interface ReviewInput {
  worktree: Worktree
  requirementPath: string
  context: string
  title: string
  base?: string
  recheck?: string
  model?: string
  getSession: () => string | undefined
  onSessionResolved: (id: string) => void
}

interface ReviewRound {
  number: number
  kind: string
  worktree: string
  base: string
  head: string
  status: string
  session: string
  creationRequested: string
  conclusion: string
  dispositions: string
}

interface LegacyReport {
  path: string
  number: number
  requirement: string
  worktree: string
  base: string
  status: string
  session: string
  creationRequested: string
}

const REVIEW_FILE = 'review.md'
const ROUND_HEADING = /^## Round (\d+) · (Review|Recheck) · (\S+)\s*$/gm
const LOG_HEADING = '### Execution log'
const DISPOSITIONS_HEADING = '### Dispositions'

function parseRounds(text: string): ReviewRound[] {
  const headings = [...text.matchAll(ROUND_HEADING)]
  return headings.map((heading, index) => {
    const start = heading.index! + heading[0].length
    const end = index + 1 < headings.length ? headings[index + 1].index! : text.length
    const block = text.slice(start, end)
    const split = block.indexOf('\n\n')
    const meta = new Map<string, string>()
    for (const line of (split === -1 ? block : block.slice(0, split)).split('\n')) {
      const match = /^- (\w+):\s*(.*)$/.exec(line.trim())
      if (match) meta.set(match[1], match[2])
    }
    const body = split === -1 ? '' : block.slice(split + 2)
    const logAt = body.indexOf(LOG_HEADING)
    const beforeLog = logAt === -1 ? body : body.slice(0, logAt)
    const afterLog = logAt === -1 ? '' : body.slice(logAt)
    return {
      number: Number(heading[1]),
      kind: heading[2],
      worktree: heading[3],
      base: meta.get('base') ?? '',
      head: meta.get('head') ?? '',
      status: meta.get('status') ?? '',
      session: meta.get('session') ?? '',
      creationRequested: meta.get('creation_requested') ?? '',
      conclusion: (beforeLog.match(/### Conclusion\s*\n?([\s\S]*)/)?.[1] ?? '').trim(),
      dispositions: (afterLog.match(/### Dispositions\s*\n?([\s\S]*)/)?.[1] ?? '').trim(),
    }
  })
}

function readLegacyReports(reviewDir: string): LegacyReport[] {
  return readdirSync(reviewDir).flatMap((name) => {
    const match = /^(\d+)-(?:review|recheck)\.md$/.exec(name)
    if (!match) return []
    const path = join(reviewDir, name)
    const text = readFileSync(path, 'utf8')
    const { data } = parseFrontmatter(text)
    return [{
      path,
      number: Number(match[1]),
      requirement: data.requirement ?? '',
      worktree: data.worktree ?? '',
      base: data.base ?? '',
      status: data.status ?? '',
      session: data.session ?? '',
      creationRequested: data.creation_requested ?? '',
    }]
  }).sort((a, b) => b.number - a.number)
}

function renderPrevious(round: ReviewRound) {
  return [
    `## Round ${String(round.number).padStart(2, '0')} · ${round.kind} · ${round.worktree}`,
    `- worktree: ${round.worktree}`,
    `- base: ${round.base}`,
    `- head: ${round.head}`,
    `- status: ${round.status}`,
    `- session: ${round.session}`,
    `- creation_requested: ${round.creationRequested}`,
    '',
    '### Conclusion',
    '',
    round.conclusion,
    '',
    DISPOSITIONS_HEADING,
    '',
    round.dispositions,
    '',
  ].join('\n')
}

/**
 * 在独立 Codex 会话中评审工作区，把每轮结论与运行日志追加到需求目录的 review.md。
 */
export async function reviewWorktree(input: ReviewInput) {
  const reviewDir = join(input.requirementPath, 'docs', 'review')
  mkdirSync(reviewDir, { recursive: true })
  const lockPath = join(reviewDir, '.review.lock')
  writeFileSync(lockPath, `${process.pid}\n`, { flag: 'wx' })
  try {
    return await runReview(input, reviewDir)
  } finally {
    rmSync(lockPath)
  }
}

async function runReview(input: ReviewInput, reviewDir: string) {
  const { worktree } = input
  const git = async (args: string[], cwd = worktree.path) => (
    await exec('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  ).stdout.trim()
  const reviewPath = join(reviewDir, REVIEW_FILE)
  const rounds = parseRounds(existsSync(reviewPath) ? readFileSync(reviewPath, 'utf8') : '')
  const legacy = readLegacyReports(reviewDir)
  let previous = ''
  let previousPath = ''
  let baseRef = input.base
  if (input.recheck) {
    previousPath = realpathSync(input.recheck)
    if (existsSync(reviewPath) && previousPath === realpathSync(reviewPath)) {
      const mine = rounds.filter((round) => round.worktree === worktree.id)
      const latest = mine[mine.length - 1]
      if (!latest || !['completed', SessionState.Failed].includes(latest.status) || !latest.base || !latest.session) {
        throw new Error(tr("Recheck requires a finished report with a session for the same worktree"))
      }
      baseRef = latest.base
      previous = renderPrevious(latest)
    } else {
      if (dirname(previousPath) !== realpathSync(reviewDir)) {
        throw new Error(tr("Recheck report must belong to this requirement"))
      }
      previous = readFileSync(previousPath, 'utf8')
      const { data } = parseFrontmatter(previous)
      if (data.requirement !== worktree.requirementId || data.worktree !== worktree.id ||
        !['completed', SessionState.Failed].includes(data.status) || !data.base || !data.session) {
        throw new Error(tr("Recheck requires a finished report with a session for the same worktree"))
      }
      baseRef = data.base
    }
  }
  let sessionId = input.getSession() ?? ''
  if (!sessionId) {
    let hasUnresolvedHistory = false
    const history = [
      ...rounds.map((round) => ({
        number: round.number,
        worktree: round.worktree,
        session: round.session,
        status: round.status,
        creationRequested: round.creationRequested,
        report: undefined as LegacyReport | undefined,
      })),
      ...legacy.map((report) => ({
        number: report.number,
        worktree: report.worktree,
        session: report.session,
        status: report.status,
        creationRequested: report.creationRequested,
        report,
      })),
    ].sort((a, b) => b.number - a.number)
    for (const entry of history) {
      if (entry.report && (!entry.report.requirement || !entry.report.worktree)) {
        throw new Error(tr("Review report is missing ownership: {0}", [entry.report.path]))
      }
      if (entry.worktree !== worktree.id) continue
      if (entry.session) {
        sessionId = entry.session
        break
      }
      if (entry.status !== SessionState.Failed || entry.creationRequested !== 'false') hasUnresolvedHistory = true
    }
    if (!sessionId && hasUnresolvedHistory) throw new Error(tr("Cannot determine the existing reviewer for {0}", [worktree.id]))
  }
  const existingSessionId = sessionId
  if (sessionId) input.onSessionResolved(sessionId)
  if (baseRef === undefined) {
    const mainHead = await git(['rev-parse', 'HEAD'], worktree.main)
    baseRef = await git(['merge-base', 'HEAD', mainHead])
  }
  const base = await git(['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`])
  const head = await git(['rev-parse', 'HEAD'])
  const diff = await git(['diff', '--stat', base, '--'])
  const untracked = await git(['ls-files', '--others', '--exclude-standard'])
  const roundNumber = Math.max(0, ...rounds.map((round) => round.number), ...legacy.map((report) => report.number)) + 1
  const kind = input.recheck ? 'Recheck' : 'Review'
  let creationRequested = false
  const placeholder = tr("Review is running; findings are pending.")
  const renderRound = (status: string, conclusion: string) => [
    `## Round ${String(roundNumber).padStart(2, '0')} · ${kind} · ${worktree.id}`,
    `- worktree: ${worktree.id}`,
    `- base: ${base}`,
    `- head: ${head}`,
    `- status: ${status}`,
    `- session: ${sessionId}`,
    `- creation_requested: ${creationRequested}`,
    '',
    '### Conclusion',
    '',
    conclusion,
    '',
  ].join('\n')
  const prompt = [
    tr("You are the independent code reviewer. Review only; the original coding session will read your results and make fixes."),
    tr("Produce the report only. Do not call easy-flow review or modify code, requirement documents, or board state."),
    tr("Review simplicity, architecture, redundancy, dead code, and correctness."),
    tr("Use the requirement, acceptance criteria, and confirmed decisions. Read the documents below, complete files, and relevant call chains."),
    tr("Check code evidence independently, distinguish confirmed defects from uncertainties, and limit proposed fixes to the agreed scope."),
    tr("Write the Markdown report in English, including acceptance coverage, findings ordered by severity, open questions, and verification results."),
    tr("Keep conclusion headings at level 3 or deeper; each round is a level-2 section."),
    tr("Number findings F-1, F-2, etc. Include file_path:line_number, evidence, impact, and the smallest appropriate fix."),
    tr("If no defects are found, state that and the verified scope. Mark checks not run as unverified."),
    ...(previous ? [tr("This is a recheck after fixes. Verify every previous finding and its disposition evidence, and check for regressions caused by fixes.")] : []),
    '',
    input.context,
    '',
    tr("Requirement directory: {0}", [input.requirementPath]),
    tr("Workspace: {0} {1}", [worktree.id, worktree.path]),
    tr("Fixed baseline: {0}", [base]),
    tr("Reviewed HEAD: {0}", [head]),
    tr("Use git diff {0} -- to inspect committed and uncommitted changes, and read untracked files separately.", [base]),
    '',
    tr("## Change summary"),
    diff || tr("No tracked-file changes."),
    '',
    tr("## Untracked files"),
    untracked || tr("None"),
    ...(previous ? ['', tr("## Previous report and dispositions ({0})", [previousPath]), previous] : []),
  ].join('\n')
  if (!existsSync(reviewPath)) {
    writeFileSync(reviewPath, `---\nrequirement: ${worktree.requirementId}\n---\n\n# Review log\n`)
  }
  let content = readFileSync(reviewPath, 'utf8')
  if (!content.endsWith('\n')) content += '\n'
  if (!content.endsWith('\n\n')) content += '\n'
  const roundStart = content.length
  writeFileSync(reviewPath, `${content}${renderRound('running', placeholder)}\n${LOG_HEADING}\n\n`)
  const save = (status: string, conclusion: string) => {
    const current = readFileSync(reviewPath, 'utf8')
    const prefix = current.slice(0, roundStart)
    const tail = current.slice(roundStart)
    const logAt = tail.indexOf(LOG_HEADING)
    let log = logAt === -1 ? `${LOG_HEADING}\n\n` : tail.slice(logAt)
    const dispositionsAt = log.indexOf(DISPOSITIONS_HEADING)
    if (dispositionsAt !== -1) log = log.slice(0, dispositionsAt)
    if (!log.endsWith('\n')) log += '\n'
    const trailer = status === 'running'
      ? ''
      : `\n${DISPOSITIONS_HEADING}\n\n${tr("The original coding session appends finding IDs, dispositions, and verification evidence here.")}\n`
    const next = `${prefix}${renderRound(status, conclusion)}\n${log}${trailer}`
    writeFileSync(`${reviewPath}.tmp`, next)
    renameSync(`${reviewPath}.tmp`, reviewPath)
  }
  let error = ''
  let server: AppServer | undefined
  try {
    server = await AppServer.start((text) => appendFileSync(reviewPath, text))
    if (!existingSessionId) {
      // 请求前落盘，断连后保留“可能已创建”的事实。
      creationRequested = true
      save('running', placeholder)
    }
    const started = await server.call(sessionId ? 'thread/resume' : 'thread/start', {
      cwd: worktree.path,
      runtimeWorkspaceRoots: [worktree.path],
      sandbox: 'read-only',
      approvalPolicy: 'never',
      ...(sessionId ? { threadId: sessionId } : {
        ephemeral: false,
        threadSource: 'easy-flow-review',
      }),
      ...(input.model ? { model: input.model } : {}),
    }) as { thread: { id: string } }
    if (existingSessionId && started.thread.id !== existingSessionId) {
      throw new Error(tr("Codex resumed a different reviewer session"))
    }
    sessionId = started.thread.id
    if (!existingSessionId) {
      input.onSessionResolved(sessionId)
      save('running', placeholder)
    }
    await server.call('thread/name/set', { threadId: sessionId, name: input.title })
    const result = (await server.runTurn(sessionId, prompt, (event) => {
      appendFileSync(reviewPath, `${JSON.stringify(event)}\n`)
    })).trim()
    if (!result) throw new Error(tr("Codex returned no review conclusion"))
    save('completed', result)
  } catch (err) {
    error = err instanceof Error ? err.message : String(err)
    save(SessionState.Failed, tr("### Execution failed\n\n{0}\n\nNo valid review conclusions were obtained in this round.", [error]))
  } finally {
    server?.close()
  }
  return { ok: !error, reportPath: reviewPath, logPath: reviewPath, sessionId, ...(error ? { error: `${error}; report: ${reviewPath}` } : {}) }
}
