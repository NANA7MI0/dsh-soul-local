// disabledLayers 配置（关 rules 层）单元测试：配置解析与热字段 + 注入/检索各条路径的层过滤。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../lib/index.js')
const {
  getDb, closeAllDbs,
  buildInjection, buildHitInjection, buildReinjection, buildProjectSectionText,
  markWritten, liveConfigReader, applyLiveConfig, registerMemoryTools,
} = mod

let passed = 0, failed = 0
function check(name, ok) {
  if (ok) passed++
  else { failed++; console.log('FAIL  ' + name) }
}

// ── 配置链路：resolveConfig（经 liveConfigReader）与热字段 ──
{
  const read1 = liveConfigReader({ disabledLayers: ['rules'] }, () => undefined, 0)
  check('patch 的 disabledLayers 被读到', JSON.stringify(read1().disabledLayers) === '["rules"]')
  const read2 = liveConfigReader({ disabledLayers: ['rules', 'bogus', 123] }, () => undefined, 0)
  check('非法层名/非字符串被过滤', JSON.stringify(read2().disabledLayers) === '["rules"]')
  const read3 = liveConfigReader({ disabledLayers: 'rules' }, () => undefined, 0)
  check('非数组兜底为空', Array.isArray(read3().disabledLayers) && read3().disabledLayers.length === 0)
  const read4 = liveConfigReader({}, () => undefined, 0)
  check('没配时默认为空数组', Array.isArray(read4().disabledLayers) && read4().disabledLayers.length === 0)

  const box = { current: { hitTopK: 2 } }
  const live = liveConfigReader({}, () => box.current, 0)
  const resolved = applyLiveConfig(structuredClone(live()), live)
  check('热字段初始为空', Array.isArray(resolved.disabledLayers) && resolved.disabledLayers.length === 0)
  box.current = { disabledLayers: ['rules'] }
  check('热字段跟随源变化', resolved.disabledLayers.includes('rules'))
}

// ── 注入与检索链路 ──
const ws = mkdtempSync(join(tmpdir(), 'meow-disabled-layers-'))
mkdirSync(join(ws, '.dsh-meow'), { recursive: true })
const db = getDb(ws, '.dsh-meow')
const now = Date.now()
const rulesGlobal = db.insert({ level: 'rules', content: '规则层：所有回复先给结论', project: '全局', importance: 2, keywords: ['X7'], created_at: now })
db.insert({ level: 'rules', content: '项目规则：先看日志再改', project: 'projX', importance: 2, keywords: ['项目规则关键词'], created_at: now })
db.insert({ level: 'fact', content: '事实：dsh 端口 3080', project: '全局', importance: 2, keywords: ['事实关键词'], created_at: now })
db.insert({ level: 'project', content: 'projX 项目概述', project: 'projX', subcategory: 'overview', created_at: now })

// 首轮快照
const injOn = buildInjection(db, ws, 'sess-inj-on', 'hi', { hitTopK: 3 }, '.dsh-meow')
const injOff = buildInjection(db, ws, 'sess-inj-off', 'hi', { hitTopK: 3, disabledLayers: ['rules'] }, '.dsh-meow')
check('首轮快照：未停用时含 rules 条目', !!injOn && injOn.text.includes('所有回复先给结论'))
check('首轮快照：停用 rules 后不含 rules 条目', !!injOff && !injOff.text.includes('所有回复先给结论'))

// 关键词命中
const hitOn = buildHitInjection(db, ws, 'sess-hit-on', 'X7 怎么配', { hitTopK: 3 }, '.dsh-meow')
const hitOff = buildHitInjection(db, ws, 'sess-hit-off', 'X7 怎么配', { hitTopK: 3, disabledLayers: ['rules'] }, '.dsh-meow')
check('关键词命中：未停用时命中全局 rules', !!hitOn && hitOn.text.includes('所有回复先给结论'))
check('关键词命中：停用 rules 后不命中', !hitOff || !hitOff.text.includes('所有回复先给结论'))

// 项目全景
const projOn = buildProjectSectionText(db, ws, 'projX', '.dsh-meow')
const projOff = buildProjectSectionText(db, ws, 'projX', '.dsh-meow', ['rules'])
check('项目全景：未停用时含项目 rules', !!projOn && projOn.includes('先看日志再改'))
check('项目全景：停用 rules 后不含项目 rules', !!projOff && !projOff.includes('先看日志再改'))
check('项目全景：停用 rules 后仍含非 rules 段', !!projOff && projOff.includes('projX 项目概述'))

// 压缩重注入：第三块（本会话写过的记忆）与项目块
markWritten(ws, 'sess-reinj-on', [rulesGlobal.id], '.dsh-meow')
markWritten(ws, 'sess-reinj-off', [rulesGlobal.id], '.dsh-meow')
const reinjOn = buildReinjection(db, ws, 'sess-reinj-on', ['projX'], { hitTopK: 3 }, '.dsh-meow')
const reinjOff = buildReinjection(db, ws, 'sess-reinj-off', ['projX'], { hitTopK: 3, disabledLayers: ['rules'] }, '.dsh-meow')
check('压缩重注入：未停用时含 rules', !!reinjOn && reinjOn.text.includes('先看日志再改'))
check('压缩重注入：停用 rules 后不含 rules', !!reinjOff && !reinjOff.text.includes('先看日志再改') && !reinjOff.text.includes('所有回复先给结论'))

// ── 工具链路 ──
function pickTools(opts) {
  const list = []
  registerMemoryTools((t) => list.push(t), '.dsh-meow', opts)
  return Object.fromEntries(list.map((t) => [t.name, t]))
}
const exec = (sid) => ({ agent: { session: { header: { id: sid, cwd: ws } } } })
const toolsOn = pickTools({})
const toolsOff = pickTools({ disabledLayers: () => ['rules'] })

const sOn = await toolsOn.memory_search.execute({ query: 'X7 规则', k: 10 }, exec('sess-s-on'))
const sOff = await toolsOff.memory_search.execute({ query: 'X7 规则', k: 10 }, exec('sess-s-off'))
const lv = (r) => (r.hits || []).map((h) => h.level)
check('memory_search 未停用：默认范围含 rules', lv(sOn).includes('rules'))
check('memory_search 停用：默认范围不含 rules', !lv(sOff).includes('rules'))
const sExp = await toolsOff.memory_search.execute({ query: 'X7 规则', level: 'rules', k: 10 }, exec('sess-s-exp'))
check('memory_search 停用：显式 level=rules 仍可查', lv(sExp).includes('rules'))

const fOn = await toolsOn.memory_find_similar.execute({ id: rulesGlobal.id, k: 10 }, exec('sess-f-on'))
const fOff = await toolsOff.memory_find_similar.execute({ id: rulesGlobal.id, k: 10 }, exec('sess-f-off'))
check('memory_find_similar 未停用：候选含 rules', (fOn.hits || []).some((h) => h.level === 'rules'))
check('memory_find_similar 停用：候选不含 rules', !(fOff.hits || []).some((h) => h.level === 'rules'))

const pOn = await toolsOn.memory_project.execute({ project: 'projX' }, exec('sess-p-on'))
const pOff = await toolsOff.memory_project.execute({ project: 'projX' }, exec('sess-p-off'))
check('memory_project 未停用：含项目 rules', String(pOn.text).includes('先看日志再改'))
check('memory_project 停用：不含项目 rules', !String(pOff.text).includes('先看日志再改'))

closeAllDbs()
rmSync(ws, { recursive: true, force: true })
console.log(`disabled-layers: ${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
