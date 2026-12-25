// 会话历史索引与检索（从 dsh-soul 的 span 索引/检索移植过来）。
// 库：$MEOW_HOME/history.db（全局一份，跨会话/跨项目；与七层记忆的每工作区 memory.db 分开）。
// 表与 soul 旧库同名同列（span / span_ref / span_meta / span_fts），便于旧数据迁移。
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { activeHomeDir } from './home-dir.js'
import { gitContext } from './scope.js'

export const HISTORY_DB = 'history.db'

export function historyDbPath(): string {
  return join(activeHomeDir(), HISTORY_DB)
}

const CJK = /[\u3400-\u9FFF\uF900-\uFAFF]/g
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/** 与 soul 的 segment 保持一致：CJK 逐字空格切分（FTS5 unicode61 不切中文，必须自己切）。 */
export const segment = (text: unknown): string => String(text ?? '')
  .replace(CJK, (ch) => ` ${ch} `)
  .replace(/\s+/g, ' ')
  .trim()

/** 凭据脱敏（照 dsh-soul src/util.js 的 redact denylist）：写入 span 的文本先过一遍。 */
export function redactHistoryText(text: unknown): string {
  return String(text ?? '')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[REDACTED KEY]')
    .replace(/\b(?:sk-|gh[pousr]_|xox[baprs]-|AKIA)[A-Za-z0-9_\-]{12,}/g, '[REDACTED TOKEN]')
    .replace(/((?:api[_-]?key|access[_-]?token|password|passwd|secret|sessdata|authorization|cookie)\s*[=:]\s*)([^\r\n]+)/gi, '$1[REDACTED]')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[REDACTED]')
    .replace(/((?:【(?:会话令牌|访问令牌|会话密钥|密码|密钥)】|(?:会话令牌|访问令牌|会话密钥|密码|密钥)\s*[:：=])\s*)[^\r\n]+/g, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1[REDACTED]@')
}

/** 会话事件 → 可读文本（照抄 soul src/session-search.js 的 textOfEvent）。 */
export function textOfEvent(event: unknown): string {
  const e = event as { data?: { message?: { content?: unknown }; content?: unknown; text?: unknown } } | null
  const data = e?.data
  const content = data?.message?.content ?? data?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block: { text?: unknown; type?: unknown; content?: unknown }) => {
        if (typeof block?.text === 'string') return block.text
        if (block?.type === 'tool-result' && Array.isArray(block.content)) {
          return (block.content as { text?: unknown }[])
            .map((inner) => (typeof inner?.text === 'string' ? inner.text : ''))
            .join('\n')
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return typeof data?.text === 'string' ? data.text : ''
}

/** 新会话摄取的事件类型：以旧库实测 kind 为准（缺一类就断档）。 */
export const HISTORY_KINDS: ReadonlySet<string> = new Set([
  'user/message',
  'assistant/message',
  'tool/result',
  'tool/ptc-dispatch',
  'plugin:translator/request',
  'plugin:translator/result',
  'system/message',
  'command/done',
])

const SCHEMA = `
CREATE TABLE IF NOT EXISTS span(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  session TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  hash TEXT NOT NULL,
  text TEXT NOT NULL,
  bytes INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS span_hash ON span(scope, hash);
CREATE INDEX IF NOT EXISTS span_seq ON span(scope, session, seq);
CREATE TABLE IF NOT EXISTS span_ref(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  session TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  span_id INTEGER NOT NULL REFERENCES span(id) ON DELETE CASCADE,
  UNIQUE(scope, session, seq));
CREATE INDEX IF NOT EXISTS span_ref_span ON span_ref(span_id, id DESC);
CREATE INDEX IF NOT EXISTS span_ref_scope ON span_ref(scope, id DESC);
CREATE TABLE IF NOT EXISTS span_meta(
  scope TEXT NOT NULL,
  session TEXT NOT NULL,
  watermark INTEGER NOT NULL DEFAULT -1,
  PRIMARY KEY(scope, session));
CREATE VIRTUAL TABLE IF NOT EXISTS span_fts USING fts5(text, scope UNINDEXED, session UNINDEXED, seq UNINDEXED);
`

let db: DatabaseSync | null = null
let dbPath = ''

export function openHistoryDb(path: string): DatabaseSync {
  mkdirSync(join(path, '..'), { recursive: true })
  const d = new DatabaseSync(path)
  d.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;')
  d.exec(SCHEMA)
  return d
}

export function getHistoryDb(): DatabaseSync {
  const path = historyDbPath()
  if (db !== null && dbPath === path) return db
  closeHistoryDb()
  db = openHistoryDb(path)
  dbPath = path
  return db
}

export function closeHistoryDb(): void {
  if (db !== null) {
    try { db.close() } catch { /* ignore */ }
  }
  db = null
  dbPath = ''
}

/** 每个 scope 的 span 保留上限（照 soul store.js 的 MAX_SPANS_PER_SCOPE=60000），超出按 span_ref.id 剪最旧。 */
export const MAX_SPANS_PER_SCOPE = 60000
let pruneTick = 0

/** 剪枝：先删最旧的 span_ref，再回收没有 span_ref 引用的 span 与 span_fts（照 soul pruneSpans）。 */
export function pruneSpans(d: DatabaseSync, scope: string, limit = MAX_SPANS_PER_SCOPE): number {
  const n = Number((d.prepare('SELECT COUNT(*) AS n FROM span_ref WHERE scope=?').get(scope) as { n?: number } | undefined)?.n ?? 0)
  if (n <= limit) return 0
  const cutoff = (d.prepare('SELECT id FROM span_ref WHERE scope=? ORDER BY id DESC LIMIT 1 OFFSET ?').get(scope, limit) as { id?: number } | undefined)?.id
  if (cutoff === undefined) return 0
  const removed = Number(d.prepare('DELETE FROM span_ref WHERE scope=? AND id<=?').run(scope, cutoff).changes ?? 0)
  d.prepare('DELETE FROM span_fts WHERE rowid IN (SELECT id FROM span WHERE scope=? AND id NOT IN (SELECT span_id FROM span_ref WHERE scope=?))').run(scope, scope)
  d.prepare('DELETE FROM span WHERE scope=? AND id NOT IN (SELECT span_id FROM span_ref WHERE scope=?)').run(scope, scope)
  return removed
}

/** 一次事件摄取：span（按 scope+hash 去重）+ span_ref（位置映射）+ span_ft + span_meta 水位，同一事务。 */
export function ingestHistory(session: { id?: string; header?: { cwd?: string; origin?: string } }, event: { type?: string; seq?: number; data?: { source?: { kind?: string; plugin?: string }; message?: { source?: { kind?: string; plugin?: string } } } }): void {
  const t = event?.type ?? ''
  if (!HISTORY_KINDS.has(t)) return
  const sid = typeof session?.id === 'string' && session.id.length > 0 ? session.id : ''
  if (!sid) return
  if (session?.header?.origin === 'subagent') return
  if (t === 'user/message') {
    const src = event?.data?.source ?? event?.data?.message?.source
    const kind = src?.kind
    // 运行时上下文与 meow 自己的注入（首轮快照 / 关键词命中 / 反思 / 通知）不是对话内容：
    // 索引它会让人在历史里搜到自己生成的卡片（soul 只过滤 runtime-context，meow 还要过滤自己的 source）。
    if (kind === 'runtime-context') return
    if (kind === 'plugin:meow-memory') return
    if (kind === 'plugin' && src?.plugin === 'meow-memory') return
  }
  const text = redactHistoryText(textOfEvent(event)).trim()
  if (!text) return
  const seq = typeof event?.seq === 'number' && Number.isFinite(event.seq) ? event.seq : null
  if (seq === null) return
  const scope = gitContext(session).scope
  const h = sha256(text)
  const d = getHistoryDb()
  d.exec('BEGIN IMMEDIATE')
  try {
    const found = d.prepare('SELECT id FROM span WHERE scope = ? AND hash = ?').get(scope, h) as { id?: number } | undefined
    let spanId: number
    if (found !== undefined && typeof found.id === 'number') {
      spanId = found.id
    } else {
      const ins = d.prepare('INSERT INTO span(scope, session, seq, kind, hash, text, bytes) VALUES (?,?,?,?,?,?,?)').run(
        scope, sid, seq, t, h, text, Buffer.byteLength(text, 'utf8'),
      )
      spanId = Number(ins.lastInsertRowid)
      d.prepare('INSERT INTO span_fts(rowid, text, scope, session, seq) VALUES (?,?,?,?,?)').run(
        spanId, segment(text), scope, sid, seq,
      )
    }
    d.prepare(`INSERT INTO span_ref(scope, session, seq, kind, span_id) VALUES (?,?,?,?,?)
      ON CONFLICT(scope, session, seq) DO UPDATE SET kind = excluded.kind, span_id = excluded.span_id`).run(
      scope, sid, seq, t, spanId,
    )
    d.prepare(`INSERT INTO span_meta(scope, session, watermark) VALUES (?,?,?)
      ON CONFLICT(scope, session) DO UPDATE SET watermark = MAX(watermark, excluded.watermark)`).run(scope, sid, seq)
    // 每 200 次写入做一次容量剪枝（按 COUNT 判断，未超限直接返回），避免每事件全表计数。
    pruneTick += 1
    if (pruneTick >= 200) { pruneTick = 0; pruneSpans(d, scope) }
    d.exec('COMMIT')
  } catch (error) {
    try { d.exec('ROLLBACK') } catch { /* ignore */ }
    throw error
  }
}

export interface HistoryHit {
  scope: string
  session: string
  seq: number
  kind: string
  snippet: string
}

const SNIPPET_MAX = 300
const kindRank = (kind: string): number => kind === 'user/message' ? 0 : kind === 'assistant/message' ? 1 : kind === 'manual' ? 2 : 3
const snippetOf = (text: string): string => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length > SNIPPET_MAX ? s.slice(0, SNIPPET_MAX) + '…' : s
}

type RawRow = { id: number; scope: string; session: string; seq: number; kind: string; text: string }

function positionOf(d: DatabaseSync, spanId: number, preferSession: string | null): { session: string; seq: number; kind: string } {
  if (preferSession !== null) {
    const own = d.prepare('SELECT session, seq, kind FROM span_ref WHERE span_id = ? AND session = ? ORDER BY id DESC LIMIT 1')
      .get(spanId, preferSession) as { session: string; seq: number; kind: string } | undefined
    if (own !== undefined) return own
  }
  const latest = d.prepare('SELECT session, seq, kind FROM span_ref WHERE span_id = ? ORDER BY id DESC LIMIT 1')
    .get(spanId) as { session: string; seq: number; kind: string } | undefined
  return latest ?? { session: '', seq: 0, kind: '' }
}

function ftsHits(d: DatabaseSync, match: string, limit: number): RawRow[] {
  try {
    return d.prepare(`SELECT s.id, s.scope, s.session, s.seq, s.kind, s.text
      FROM span_fts JOIN span s ON s.id = span_fts.rowid
      WHERE span_fts MATCH ? ORDER BY bm25(span_fts) LIMIT ?`).all(match, limit) as RawRow[]
  } catch { return [] }
}

function likeHits(d: DatabaseSync, raw: string, limit: number): RawRow[] {
  try {
    return d.prepare(`SELECT id, scope, session, seq, kind, text FROM span
      WHERE text LIKE ? ESCAPE '\\'
      ORDER BY CASE kind WHEN 'user/message' THEN 0 WHEN 'assistant/message' THEN 1 WHEN 'manual' THEN 2 ELSE 3 END, id DESC
      LIMIT ?`).all('%' + raw.replace(/[\\%_]/g, (c) => '\\' + c) + '%', limit) as RawRow[]
  } catch { return [] }
}

/** 单条查询：FTS 短语 → 拆词 OR → LIKE 子串兜底（照 dsh-mem-search 的三级策略）。 */
function searchOne(d: DatabaseSync, raw: string, limit: number): RawRow[] {
  const term = raw.trim()
  if (!term) return []
  const phrase = '"' + segment(term).replaceAll('"', '') + '"'
  let rows = ftsHits(d, phrase, limit)
  if (rows.length === 0) {
    const parts = term.split(/\s+/).filter(Boolean)
    if (parts.length > 1) {
      rows = ftsHits(d, parts.map((p) => '"' + segment(p).replaceAll('"', '') + '"').join(' OR '), limit)
    }
  }
  if (rows.length === 0) rows = likeHits(d, term, limit)
  return rows
}

/** 多 query 合并：按命中查询数 + kind 分档排序，去重，最多 k 条。 */
export function searchHistory(queries: string[], k = 5, preferSession: string | null = null): HistoryHit[] {
  const list = (Array.isArray(queries) ? queries : [queries]).map((q) => String(q ?? '')).filter((q) => q.trim().length > 0)
  if (list.length === 0) return []
  const limit = Math.max(1, Math.min(20, Math.trunc(Number(k) || 5)))
  const d = getHistoryDb()
  const merged = new Map<number, { row: RawRow; hits: number }>()
  for (const q of list) {
    for (const row of searchOne(d, q, limit * 2)) {
      const cur = merged.get(row.id)
      if (cur === undefined) merged.set(row.id, { row, hits: 1 })
      else cur.hits += 1
    }
  }
  const ordered = [...merged.values()].sort((a, b) =>
    (b.hits - a.hits) || (kindRank(a.row.kind) - kindRank(b.row.kind)) || (b.row.seq - a.row.seq))
  return ordered.slice(0, limit).map(({ row }) => {
    const pos = positionOf(d, row.id, preferSession)
    return {
      scope: row.scope,
      session: pos.session || row.session,
      seq: pos.seq || row.seq,
      kind: pos.kind || row.kind,
      snippet: snippetOf(row.text),
    }
  })
}

/** 读原文：按 (session, seq) 经 span_ref 定位 span；不给 session 时按 seq 取最新一条。 */
export function readHistory(args: { session?: string; seq: number; from?: number; to?: number; maxChars?: number }): { ok: boolean; text: string; session?: string; seq?: number; kind?: string; error?: string } {
  const seq = Number(args?.seq)
  if (!Number.isFinite(seq)) return { ok: false, text: '', error: 'seq 无效' }
  const d = getHistoryDb()
  let row: { text: string; session: string; seq: number; kind: string } | undefined
  if (typeof args?.session === 'string' && args.session.length > 0) {
    // 明确给了 session 就必须命中这一条：命中不到不能悄悄拿别的会话同 seq 的文本冒充原文。
    row = d.prepare(`SELECT s.text, r.session, r.seq, r.kind FROM span_ref r JOIN span s ON s.id = r.span_id
      WHERE r.session = ? AND r.seq = ? LIMIT 1`).get(args.session, seq) as typeof row
    if (row === undefined) {
      return { ok: false, text: '', error: `没找到 session=${args.session} seq=${seq} 的历史片段（session 与 seq 请成对使用 memory_history 返回的值）` }
    }
  } else {
    row = d.prepare(`SELECT s.text, r.session, r.seq, r.kind FROM span_ref r JOIN span s ON s.id = r.span_id
      WHERE r.seq = ? ORDER BY r.id DESC LIMIT 1`).get(seq) as typeof row
  }
  if (row === undefined) return { ok: false, text: '', error: `没找到 seq=${seq} 的历史片段（可用 memory_history 先查 seq）` }
  const text = row.text
  const from = Math.max(0, Math.trunc(Number(args?.from) || 0))
  const to = Math.min(text.length, Number.isFinite(Number(args?.to)) && args?.to !== undefined ? Math.trunc(Number(args.to)) : text.length)
  const max = Math.max(200, Math.min(8000, Math.trunc(Number(args?.maxChars) || 2000)))
  return { ok: true, text: text.slice(from, Math.max(from, to)).slice(0, max), session: row.session, seq: row.seq, kind: row.kind }
}

/** 供「迁移脚本 / 诊断」用：库中 span 与 span_ref 行数。 */
export function historyStats(): { spans: number; refs: number; metas: number } {
  const d = getHistoryDb()
  const one = (sql: string): number => Number((d.prepare(sql).get() as { c?: number } | undefined)?.c ?? 0)
  return {
    spans: one('SELECT COUNT(*) AS c FROM span'),
    refs: one('SELECT COUNT(*) AS c FROM span_ref'),
    metas: one('SELECT COUNT(*) AS c FROM span_meta'),
  }
}
