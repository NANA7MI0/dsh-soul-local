#!/usr/bin/env node
// 一次性迁移：把 dsh-soul 的 span 索引（span / span_ref / span_meta）搬进 meow-memory 的 history.db。
// 幂等：可重复执行；已存在的 (scope, hash) 不再重复写 span；span_ref / span_meta 用 upsert。
// 用法：node scripts/migrate-soul-history.mjs [--verify] [--home <目录>]   （--verify 只对账不写；--home 指定 meow 全局目录）
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

const CJK = /[\u3400-\u9FFF\uF900-\uFAFF]/g
const segment = (text) => String(text ?? '').replace(CJK, (ch) => ` ${ch} `).replace(/\s+/g, ' ').trim()

// 目录解析链与 meow-memory 的 src/home-dir.ts 对齐：
// 显式 --home 参数 > MEOW_MEMORY_HOME 环境变量 > 稳定位置指针 > 平台默认（~/.dsh-meow）。
// 主程序还有「设置页 homeDir 配置」一层（存在 profile 配置里），脚本读不到时用 --home 显式指。
function dshHomeDir() {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
}

/** 合法目标：绝对路径、不是盘根、不是用户主目录本身。非法返回 null。 */
function sanitizeHome(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  if (!/^(?:[a-zA-Z]:[\\/]|\/|\\\\)/.test(value.trim())) return null
  const r = resolve(value.trim())
  if (r === dirname(r) || r === resolve(homedir())) return null
  return r
}

function meowHome() {
  const fromArg = process.argv.indexOf('--home')
  if (fromArg >= 0) {
    const explicit = sanitizeHome(process.argv[fromArg + 1] ?? '')
    if (explicit) return explicit
    console.error('--home 给了非法路径，忽略，回落到环境变量/指针/默认')
  }
  const envHome = sanitizeHome(process.env.MEOW_MEMORY_HOME ?? '')
  if (envHome) return envHome
  try {
    const ptr = JSON.parse(readFileSync(join(dshHomeDir(), 'storages', 'meow-memory-home.json'), 'utf8'))
    const pointer = sanitizeHome(typeof ptr?.homeDir === 'string' ? ptr.homeDir : '')
    if (pointer && existsSync(pointer)) return pointer
  } catch { /* no pointer */ }
  return join(homedir(), '.dsh-meow')
}

const SOUL_DB = process.env.SOUL_DB?.trim() || join(dshHomeDir(), 'dsh-soul', 'web', 'evolve.sqlite')
const HISTORY_DB = join(meowHome(), 'history.db')
const verifyOnly = process.argv.includes('--verify')

if (!existsSync(SOUL_DB)) { console.error('找不到 soul 库：' + SOUL_DB); process.exit(1) }
const src = new DatabaseSync(SOUL_DB, { readOnly: true })

const count = (db, table) => Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()?.c ?? 0)
const sumBytes = (db) => Number(db.prepare('SELECT SUM(bytes) AS s FROM span').get()?.s ?? 0)

if (verifyOnly) {
  if (!existsSync(HISTORY_DB)) { console.log('history.db 不存在（' + HISTORY_DB + '）'); src.close(); process.exit(0) }
  const dst0 = new DatabaseSync(HISTORY_DB)
  console.log('[verify] 源:', count(src, 'span'), 'span /', count(src, 'span_ref'), 'ref /', count(src, 'span_meta'), 'meta /', sumBytes(src), 'bytes')
  console.log('[verify] 目标:', count(dst0, 'span'), 'span /', count(dst0, 'span_ref'), 'ref /', count(dst0, 'span_meta'), 'meta /', sumBytes(dst0), 'bytes')
  console.log('[verify] 目标 FTS 行数:', count(dst0, 'span_fts'))
  dst0.close(); src.close(); process.exit(0)
}

mkdirSync(join(HISTORY_DB, '..'), { recursive: true })
const dst = new DatabaseSync(HISTORY_DB)
dst.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;')
dst.exec(`
CREATE TABLE IF NOT EXISTS span(id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT '', hash TEXT NOT NULL, text TEXT NOT NULL, bytes INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS span_hash ON span(scope, hash);
CREATE INDEX IF NOT EXISTS span_seq ON span(scope, session, seq);
CREATE TABLE IF NOT EXISTS span_ref(id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT '', span_id INTEGER NOT NULL REFERENCES span(id) ON DELETE CASCADE, UNIQUE(scope, session, seq));
CREATE INDEX IF NOT EXISTS span_ref_span ON span_ref(span_id, id DESC);
CREATE INDEX IF NOT EXISTS span_ref_scope ON span_ref(scope, id DESC);
CREATE TABLE IF NOT EXISTS span_meta(scope TEXT NOT NULL, session TEXT NOT NULL, watermark INTEGER NOT NULL DEFAULT -1, PRIMARY KEY(scope, session));
CREATE VIRTUAL TABLE IF NOT EXISTS span_fts USING fts5(text, scope UNINDEXED, session UNINDEXED, seq UNINDEXED);
`)

const srcSpans = count(src, 'span')
const srcRefs = count(src, 'span_ref')
const srcMetas = count(src, 'span_meta')
const srcBytes = sumBytes(src)
console.log('源:', srcSpans, 'span /', srcRefs, 'ref /', srcMetas, 'meta /', srcBytes, 'bytes')

const findSpan = dst.prepare('SELECT id FROM span WHERE scope = ? AND hash = ?')
const insSpan = dst.prepare('INSERT INTO span(scope, session, seq, kind, hash, text, bytes) VALUES (?,?,?,?,?,?,?)')
const insFts = dst.prepare('INSERT INTO span_fts(rowid, text, scope, session, seq) VALUES (?,?,?,?,?)')
const upsertRef = dst.prepare('INSERT OR IGNORE INTO span_ref(scope, session, seq, kind, span_id) VALUES (?,?,?,?,?)')
const upsertMeta = dst.prepare('INSERT INTO span_meta(scope, session, watermark) VALUES (?,?,?) ON CONFLICT(scope, session) DO UPDATE SET watermark = MAX(watermark, excluded.watermark)')

const idMap = new Map()
let added = 0, skipped = 0
const BATCH = 2000
let i = 0
const t0 = Date.now()
dst.exec('BEGIN IMMEDIATE')
try {
  for (const row of src.prepare('SELECT id, scope, session, seq, kind, hash, text, bytes FROM span ORDER BY id').iterate()) {
    let id = findSpan.get(row.scope, row.hash)?.id
    if (id === undefined) {
      const r = insSpan.run(row.scope, row.session, row.seq, row.kind ?? '', row.hash, row.text, row.bytes ?? Buffer.byteLength(row.text, 'utf8'))
      id = Number(r.lastInsertRowid)
      insFts.run(id, segment(row.text), row.scope, row.session, row.seq)
      added++
    } else skipped++
    idMap.set(row.id, id)
    i++
    if (i % BATCH === 0) { dst.exec('COMMIT'); dst.exec('BEGIN IMMEDIATE'); if (i % 10000 === 0) console.log('span 进度', i, '/', srcSpans) }
  }
  dst.exec('COMMIT')
} catch (e) { try { dst.exec('ROLLBACK') } catch {} throw e }
console.log('span 写入完成：新增', added, '已存在', skipped, '用时', ((Date.now() - t0) / 1000).toFixed(1), '秒')

const t1 = Date.now()
let refs = 0
dst.exec('BEGIN IMMEDIATE')
try {
  let k = 0
  for (const r of src.prepare('SELECT scope, session, seq, kind, span_id FROM span_ref ORDER BY id').iterate()) {
    const nid = idMap.get(r.span_id)
    if (nid === undefined) continue
    upsertRef.run(r.scope, r.session, r.seq, r.kind ?? '', nid)
    refs++
    if (++k % BATCH === 0) { dst.exec('COMMIT'); dst.exec('BEGIN IMMEDIATE') }
  }
  for (const m of src.prepare('SELECT scope, session, watermark FROM span_meta').iterate()) {
    upsertMeta.run(m.scope, m.session, m.watermark)
  }
  dst.exec('COMMIT')
} catch (e) { try { dst.exec('ROLLBACK') } catch {} throw e }
console.log('span_ref', refs, '行 / span_meta 已复制，用时', ((Date.now() - t1) / 1000).toFixed(1), '秒')

console.log('[verify] 目标:', count(dst, 'span'), 'span /', count(dst, 'span_ref'), 'ref /', count(dst, 'span_meta'), 'meta /', sumBytes(dst), 'bytes / fts', count(dst, 'span_fts'))
dst.close(); src.close()
