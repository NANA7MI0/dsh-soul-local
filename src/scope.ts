// 从 dsh-soul 的 src/util.js 移植的 git 上下文与 scope 计算（逐字对齐，勿改语义）。
// scope = project:<sha256(normalizePath(git 根)>，子目录 / worktree / 软链都统一到主检出。
// 与旧库 4 个 scope 必须逐字一致：迁移来的 span 与新摄取的 span 才能落在同一个 scope。
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'

export const hash = (value: unknown): string => createHash('sha256').update(String(value)).digest('hex')

function normalizePath(p: string): string {
  const s = p.replaceAll('\\', '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

export interface GitContext {
  scope: string
  legacyScopes: string[]
  branch: string
  gitSha: string | null
  repoRoot: string | null
}

const GIT_CACHE_TTL_MS = 60_000
const GIT_CACHE_MAX = 128
const gitCache = new Map<string, { expiresAt: number; value: GitContext }>()

function readGitHead(gitDir: string, commonDir: string | null): { branch: string; gitSha: string | null } {
  let head = ''
  try { head = readFileSync(resolve(gitDir, 'HEAD'), 'utf8').trim() } catch { return { branch: '*', gitSha: null } }
  if (!head) return { branch: '*', gitSha: null }
  if (head.startsWith('ref:')) {
    const ref = head.slice(4).trim()
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : (ref || '*')
    let sha: string | null = null
    for (const base of [gitDir, commonDir]) {
      if (!base) continue
      try {
        const raw = readFileSync(resolve(base, ref), 'utf8').trim()
        if (/^[0-9a-f]{7,40}$/i.test(raw)) { sha = raw.slice(0, 12); break }
      } catch { /* try next */ }
    }
    if (!sha && commonDir) {
      try {
        const packed = readFileSync(resolve(commonDir, 'packed-refs'), 'utf8')
        for (const line of packed.split(/\r?\n/)) {
          if (!line || line.startsWith('#') || line.startsWith('^')) continue
          const sp = line.indexOf(' ')
          if (sp > 0 && line.slice(sp + 1).trim() === ref) {
            const candidate = line.slice(0, sp).trim()
            if (/^[0-9a-f]{7,40}$/i.test(candidate)) { sha = candidate.slice(0, 12); break }
          }
        }
      } catch { /* no packed-refs */ }
    }
    return { branch, gitSha: sha }
  }
  if (/^[0-9a-f]{7,40}$/i.test(head)) return { branch: 'HEAD', gitSha: head.slice(0, 12) }
  return { branch: '*', gitSha: null }
}

export function isAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('/') || p.startsWith('\\\\')
}

/** 与 soul util.js 的 gitContext 同语义（60 秒缓存、worktree 安全、无 cwd → session:<id>）。 */
export function gitContext(input: unknown, opts: { fresh?: boolean } = {}): GitContext {
  const o = (typeof input === 'object' && input !== null ? input : {}) as {
    header?: { cwd?: unknown }; cwd?: unknown; id?: unknown
  }
  const cwdRaw = typeof input === 'string' ? input : (o?.header?.cwd ?? o?.cwd)
  const cwd = typeof cwdRaw === 'string' ? cwdRaw : ''
  if (!cwd || !isAbsolutePath(cwd)) {
    const sid = typeof input === 'object' && input !== null ? String(o?.id ?? 'unknown') : 'unknown'
    return { scope: `session:${sid}`, legacyScopes: [], branch: '*', gitSha: null, repoRoot: null }
  }
  const cacheKey = normalizePath(cwd)
  const ts = Date.now()
  if (!opts.fresh) {
    const cached = gitCache.get(cacheKey)
    if (cached && cached.expiresAt > ts) return cached.value
  }
  let canonical = cwd
  try { canonical = realpathSync.native(cwd) } catch { canonical = cwd }
  let dir = canonical
  let gitDir: string | null = null
  let commonDir: string | null = null
  let repoRoot: string | null = null
  for (;;) {
    const dotGit = resolve(dir, '.git')
    let st: ReturnType<typeof statSync> | null = null
    try { st = statSync(dotGit) } catch { st = null }
    if (st) {
      if (st.isDirectory()) {
        gitDir = dotGit; commonDir = dotGit; repoRoot = dir
      } else if (st.isFile()) {
        try {
          const text = readFileSync(dotGit, 'utf8')
          const match = text.match(/^\s*gitdir:\s*(.+?)\s*$/m)
          if (match) {
            let resolvedGitDir = resolve(dir, match[1])
            try { resolvedGitDir = realpathSync.native(resolvedGitDir) } catch { /* keep */ }
            gitDir = resolvedGitDir
            repoRoot = dir
            let resolvedCommon = resolvedGitDir
            try {
              const rel = readFileSync(resolve(resolvedGitDir, 'commondir'), 'utf8').trim()
              if (rel) resolvedCommon = resolve(resolvedGitDir, rel)
            } catch { /* no commondir */ }
            try { resolvedCommon = realpathSync.native(resolvedCommon) } catch { /* keep */ }
            commonDir = resolvedCommon
          }
        } catch { /* unreadable .git file */ }
      }
      break
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  let scope: string
  if (commonDir) {
    const target = basename(commonDir).toLowerCase() === '.git' ? dirname(commonDir) : commonDir
    scope = `project:${hash(normalizePath(target))}`
  } else {
    scope = `project:${hash(normalizePath(canonical))}`
  }
  const legacySet = new Set<string>()
  const rawScope = `project:${hash(normalizePath(cwd))}`
  const canonScope = `project:${hash(normalizePath(canonical))}`
  if (rawScope !== scope) legacySet.add(rawScope)
  if (canonScope !== scope) legacySet.add(canonScope)
  const { branch, gitSha } = gitDir ? readGitHead(gitDir, commonDir) : { branch: '*', gitSha: null }
  const value: GitContext = { scope, legacyScopes: [...legacySet], branch, gitSha, repoRoot }
  if (gitCache.size >= GIT_CACHE_MAX) gitCache.clear()
  gitCache.set(cacheKey, { expiresAt: ts + GIT_CACHE_TTL_MS, value })
  return value
}

export function projectScope(session: unknown): string {
  return gitContext(session).scope
}
