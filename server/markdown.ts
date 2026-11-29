/**
 * markdown 解析工具。被数据层（同步 md → sqlite）和 HTTP 层共用。
 * 这里只负责"读懂文件"，不持有任何状态。
 */
import { existsSync, statSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readdirOrEmpty, readTextOrNull } from './fsutil.ts'

// 单文件索引上限：超出只索引前 N 个字符。按 content.length 算（UTF-16 码元），给超大文档兜底够用
const MAX_DOC_CHARS = 64 * 1024
// 单需求索引总量上限，口径同上
const MAX_REQ_CHARS = 512 * 1024

export interface Frontmatter {
  data: Record<string, string>
  body: string
}

export function parseFrontmatter(text: string): Frontmatter {
  if (!text.startsWith('---')) return { data: {}, body: text }
  const end = text.indexOf('\n---', 3)
  if (end === -1) return { data: {}, body: text }
  const raw = text.slice(3, end)
  const body = text.slice(end + 4).replace(/^\s*\n/, '')
  const data: Record<string, string> = {}
  for (const line of raw.split('\n')) {
    const m = /^(\w+):\s*(.*)$/.exec(line.trim())
    if (!m) continue
    let v = m[2].trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1)
    }
    data[m[1]] = v
  }
  return { data, body }
}


// --------------------------------------------------------------------- 正文解析

export function section(body: string, heading: string): string {
  const lines = body.split('\n')
  const start = lines.findIndex((l) => new RegExp(`^##\\s*${heading}\\s*$`).test(l))
  if (start === -1) return ''
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i
      break
    }
  }
  return lines.slice(start + 1, end).join('\n').trim()
}

function sectionAny(body: string, headings: readonly string[]): string {
  for (const h of headings) {
    const text = section(body, h)
    if (text) return text
  }
  return ''
}

/**
 * 标题别名。历史需求的中英文标题不统一（「需求」/「需求摘要」/「Requirement summary」），
 * 这里做归一化，避免解析漏项。
 */
const HEADINGS = {
  summary: ['需求', '需求摘要', '需求概述', '任务范围', 'Requirement summary', 'Summary'],
  repos: ['涉及仓库', '仓库与软链', '仓库映射', '仓库关系', '仓库', 'Repos and symlinks', 'Repos'],
  links: ['链接', '相关链接', '参考链接', '文档索引', 'Doc index', 'Links'],
  // 待办 md 的摘要段。与需求分开列：待办没有「需求」段，别名越少越不容易误命中
  todoSummary: ['摘要', '待办', 'Summary'],
} as const

function firstParagraph(text: string): string {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('-') && !l.startsWith('|') && !l.startsWith('#'))
  return line ? line.replace(/\*\*/g, '').slice(0, 160) : ''
}

// 摘要兜底：早期需求没有标准「需求」段，取 H1 之后的第一个非空段落
function fallbackSummary(body: string): string {
  const withoutH1 = body.replace(/^#\s.*$/m, '')
  for (const block of withoutH1.split(/\n\s*\n/)) {
    const text = block.trim()
    if (!text || text.startsWith('#') || text.startsWith('|') || text.startsWith('-')) continue
    return firstParagraph(text)
  }
  return ''
}

export interface RepoRef {
  short: string
  repo?: string
}

function parseRepos(body: string): RepoRef[] {
  const block = sectionAny(body, HEADINGS.repos)
  const repos: RepoRef[] = []
  for (const line of block.split('\n')) {
    if (!line.startsWith('|')) continue
    const cells = line
      .split('|')
      .map((c) => c.trim())
      .filter(Boolean)
    if (!cells.length) continue
    const [short, repo] = cells
    if (!short || /^-+$/.test(short)) continue
    if (/^(短名|short|short name|name)$/i.test(short)) continue
    repos.push({ short, repo })
  }
  return repos
}

// 目录下的可见条目（点开头的不算，它们在数据目录里是"应用自己的东西"）
function entries(dir: string): string[] {
  return readdirOrEmpty(dir).filter((e) => !e.startsWith('.'))
}

export interface DocFile {
  name: string
  content: string
  // 文件真实修改时间（毫秒）。用于排序"最近动过的需求优先"
  mtime: number
  bytes?: number
}

/**
 * 递归收集需求目录下所有 markdown。
 *
 * 排除三类：
 *   目录软链 —— 需求目录里的仓库/素材软链指向整棵代码仓或素材树，跟进去会把
 *               无关文档全索引进来。指向单个 md 文件的软链仍然收（共享文档、
 *               放在别处的稿件常这么挂）
 *   指令文件 —— AGENTS.md / CLAUDE.md 是约束 agent 的规则，不是需求内容，
 *               不管在哪一层都不收（只排根级那个是不够的）
 *   子需求目录 —— 它自己是一份需求，文件归它自己；下探会让父需求的标签栏里
 *                 冒出一堆别人的 AGENTS.md
 */
export function readDocs(dir: string, previous: DocFile[] = []): DocFile[] {
  const known = new Map(previous.map(d => [d.name, d]))
  const out: DocFile[] = []
  let total = 0
  const walk = (d: string, prefix: string): void => {
    for (const entry of entries(d)) {
      if (total >= MAX_REQ_CHARS) return
      const p = join(d, entry)
      const rel = prefix ? `${prefix}/${entry}` : entry
      try {
        const lst = lstatSync(p)
        if (lst.isDirectory()) {
          if (!isRequirementDir(p)) walk(p, rel)
          continue
        }
        if (!entry.endsWith('.md')) continue
        if (entry === 'AGENTS.md' || entry === 'CLAUDE.md') continue

        // 软链只跟到单个文件为止：stat 会解开链接，指到目录、断链、成环都在这里出局。
        // mtime/size 同样取目标文件的，目标内容改了缓存才能失效
        const st = lst.isSymbolicLink() ? statSync(p) : lst
        if (!st.isFile()) continue

        const cached = known.get(rel)
        if (cached?.mtime === st.mtimeMs && cached.bytes === st.size) {
          out.push(cached)
          total += cached.content.length
          continue
        }
        const content = readFileSync(p, 'utf8').slice(0, MAX_DOC_CHARS)
        out.push({ name: rel, content, mtime: st.mtimeMs, bytes: st.size })
        total += content.length
      } catch {
        /* 忽略读不到的条目 */
      }
    }
  }
  walk(dir, '')
  return out.length === previous.length && out.every((d, i) => d === previous[i]) ? previous : out
}

export interface ParsedRequirement {
  sourceStamp: string
  // 不透明编号，写在 requirement.md 开头。老需求可能还在 AGENTS.md 里，读的时候兜底
  id: string
  slug: string
  title: string
  // 从正文推导的摘要，用于卡片展示
  summary: string
  repos: RepoRef[]
  links: string
  docs: DocFile[]
}

/**
 * 解析一个需求目录。状态不在这里。
 *
 * 编号优先读 requirement.md 开头。老目录还写在 AGENTS.md 里时，缺了再兜底。
 * 标题、摘要、仓库、链接仍从 requirement.md 正文来。
 */
export function parseRequirement(
  dir: string,
  fallbackSlug: string,
  previous?: ParsedRequirement,
): ParsedRequirement {
  const source = statSync(join(dir, 'requirement.md'))
  const agentsPath = join(dir, 'AGENTS.md')
  const agents = existsSync(agentsPath) ? statSync(agentsPath) : null
  const sourceStamp = `${source.mtimeMs}:${source.size}:${agents?.mtimeMs}:${agents?.size}`
  const docs = readDocs(dir, previous?.docs)
  if (previous?.sourceStamp === sourceStamp) {
    return docs.length === previous.docs.length && docs.every((d, i) => d === previous.docs[i])
      ? previous
      : { ...previous, docs }
  }
  const desc = parseFrontmatter(readFileSync(join(dir, 'requirement.md'), 'utf8'))
  const identity = existsSync(agentsPath) ? parseFrontmatter(readFileSync(agentsPath, 'utf8')).data : {}

  const h1 = /^#\s+(.+)$/m.exec(desc.body)?.[1]?.trim()

  return {
    sourceStamp,
    id: desc.data.id || identity.id || '',
    slug: desc.data.slug || identity.slug || fallbackSlug,
    title: desc.data.title || h1 || fallbackSlug,
    summary: firstParagraph(sectionAny(desc.body, HEADINGS.summary)) || fallbackSummary(desc.body),
    repos: parseRepos(desc.body),
    links: sectionAny(desc.body, HEADINGS.links),
    docs,
  }
}

// 需求目录的判据：有 requirement.md。说明写在 easy-flow skill 里，不另放一份
function isRequirementDir(dir: string): boolean {
  return existsSync(join(dir, 'requirement.md')) && !lstatSync(join(dir, 'requirement.md')).isSymbolicLink()
}

// 一个需求目录：绝对路径，以及相对项目根目录的路径（后者就是它的 slug，子需求形如 parent/child）
export interface RequirementDir {
  dir: string
  slug: string
}

/**
 * 列出 root 下的需求目录，递归到任意深度。
 *
 * 判据是目录里有 requirement.md，不分层级——子需求就是需求目录里的需求目录，
 * 所以递归与只看一层用的是同一把尺子。父需求先于子需求入列（先收录再下探）。
 * 软链一律不跟：工位里的软链指向代码仓 worktree，而 worktree 里也有需求文档，
 * 跟进去会把同一个需求认成两个。
 */
export function listRequirementDirs(root: string): RequirementDir[] {
  const out: RequirementDir[] = []
  const walk = (dir: string, prefix: string): void => {
    for (const entry of entries(dir)) {
      if (entry === 'node_modules') continue
      const p = join(dir, entry)
      try {
        if (!statSync(p).isDirectory() || lstatSync(p).isSymbolicLink()) continue
      } catch {
        continue
      }
      const slug = prefix ? `${prefix}/${entry}` : entry
      if (isRequirementDir(p)) out.push({ dir: p, slug })
      walk(p, slug)
    }
  }
  if (existsSync(root)) walk(root, '')
  return out
}

/**
 * 数据目录结构：<dataDir>/<project>/<requirement>/
 *
 * 项目是虚拟概念——不一定对应代码仓，可以在这里放该项目的总规范
 * （约定为项目根目录下的 AGENTS.md，内容格式不限定）。
 */
export interface ProjectDir {
  slug: string
  root: string
}

/**
 * 列出所有项目目录。
 * 跳过下划线开头的目录（约定为存放非项目内容的收纳处，如 _inbox）；
 * 其余不含 AGENTS.md 的子目录也算项目——项目可以只放规范文件。
 */
export function listProjectDirs(dataDir: string): ProjectDir[] {
  if (!existsSync(dataDir)) return []
  return entries(dataDir)
    .filter((e) => !e.startsWith('_'))
    .map((e) => ({ slug: e, root: join(dataDir, e) }))
    .filter(({ root }) => {
      try {
        return statSync(root).isDirectory() && !lstatSync(root).isSymbolicLink()
      } catch {
        return false
      }
    })
}

/**
 * 列出 root 下"看着像需求、文件却不齐"的直接子目录。
 * 文件不齐就不会被识别成需求，只能在这里露面——仅供提示，不做任何过滤。
 * 跳过下划线开头的目录：那是约定的收纳处（如 _inbox），不是漏建的需求。
 */
export function listStrayDirs(root: string): string[] {
  if (!existsSync(root)) return []
  return entries(root)
    .filter((e) => !e.startsWith('_'))
    .filter((e) => {
      const p = join(root, e)
      try {
        return statSync(p).isDirectory() && !isRequirementDir(p)
      } catch {
        return false
      }
    })
}

// 读取项目级规范文件（约定为项目根目录的 AGENTS.md），不存在则返回 null
export function readProjectConvention(projectRoot: string): string | null {
  return readTextOrNull(join(projectRoot, 'AGENTS.md'))
}

// ------------------------------------------------------------------ 待办

/**
 * 待办目录：数据目录下的收纳目录。下划线开头，listProjectDirs 不会把它当成项目，
 * 所以待办与项目/需求在同一份数据目录里共存，互不干扰。
 */
export const TODOS_DIR = '_todos'

export interface ParsedTodo {
  // 卡片与列表用的标题：md 的 H1
  title: string
  // 卡片摘要：md「摘要」段的首段
  summary: string
}

// 解析一份待办 md。状态不在这里——状态归 sqlite 管，和需求一个规矩
export function parseTodo(text: string): ParsedTodo {
  const h1 = /^#\s+(.+)$/m.exec(text)?.[1]?.trim()
  return {
    title: h1 || '',
    summary: firstParagraph(sectionAny(text, HEADINGS.todoSummary)) || fallbackSummary(text),
  }
}

export interface TodoFile extends ParsedTodo {
  bytes?: number
  // 文件名去掉 .md 就是待办 id（T-YYYYMMDD-NNN）
  id: string
  file: string
  mtime: number
}

// 列出待办目录下的所有 md。文件名即 id，读不到内容的条目跳过
export function listTodoFiles(dataDir: string, previous: TodoFile[] = []): TodoFile[] {
  const known = new Map(previous.map(f => [f.id, f]))
  const dir = join(dataDir, TODOS_DIR)
  const out: TodoFile[] = []
  for (const entry of entries(dir)) {
    if (!entry.endsWith('.md')) continue
    const file = join(dir, entry)
    try {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) continue
      const id = entry.slice(0, -3)
      const cached = known.get(id)
      out.push(cached?.mtime === st.mtimeMs && cached.bytes === st.size
        ? cached
        : { id, file, ...parseTodo(readFileSync(file, 'utf8')), mtime: st.mtimeMs, bytes: st.size })
    } catch {
      /* 读不到的条目当它不存在 */
    }
  }
  return out
}

/**
 * 项目显示名：项目根 AGENTS.md 的 frontmatter name，缺省用目录名。
 * 显示名归 md 管（与状态无关），读它的地方不止一处，写法必须一致。
 */
export function projectDisplayName(convention: string | null, slug: string): string {
  return (convention && parseFrontmatter(convention).data.name) || slug
}
