// 会话历史索引（history.ts）单元测试：摄取/去重/位置映射/检索/读原文/scope 对齐。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'meow-history-'))
process.env.MEOW_MEMORY_HOME = home
process.env.DSH_HOME = join(home, 'dsh')

const mod = await import('../lib/index.js')
const { ingestHistory, searchHistory, readHistory, historyStats, segment, gitContext, closeHistoryDb, historyDbPath } = mod

let passed = 0, failed = 0
function check(name, ok) {
  if (ok) { passed++ } else { failed++; console.log('FAIL  ' + name) }
}

const session = { id: 'sess-A', header: { cwd: '/root/workspace/dsh-meow-memory' } }
const userMsg = (seq, text) => ({ type: 'user/message', seq, data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text }] } } })
const asstMsg = (seq, text) => ({ type: 'assistant/message', seq, data: { message: { content: [{ type: 'text', text }] } } })

check('historyDbPath 跟随 MEOW_MEMORY_HOME', historyDbPath() === join(home, 'history.db'))

ingestHistory(session, userMsg(1, '用 reasoning_offload 测试历史检索'))
let st = historyStats()
check('第一次摄取写入 1 条 span + 1 ref', st.spans === 1 && st.refs === 1)

// runtime-context 注入快照不索引
ingestHistory(session, { type: 'user/message', seq: 2, data: { source: { kind: 'runtime-context' }, message: { content: [{ type: 'text', text: '这是记忆快照不该被索引' }] } } })
st = historyStats()
check('runtime-context 被跳过', st.spans === 1 && st.refs === 1)

// 同文本去重：span 不增，span_ref 增（位置映射）
ingestHistory(session, asstMsg(3, '用 reasoning_offload 测试历史检索'))
st = historyStats()
check('同文本去重：span 不增、span_ref 新增', st.spans === 1 && st.refs === 2)

// subagent 会话跳过
ingestHistory({ id: 'sub-1', header: { cwd: '/root/workspace/dsh-meow-memory', origin: 'subagent' } }, asstMsg(1, '子代理的话不该进索引'))
st = historyStats()
check('subagent 会话被跳过', st.spans === 1)

// 第二条不同文本
ingestHistory(session, asstMsg(4, '已经处理了 reasoning_offload 的问题并写了测试'))
st = historyStats()
check('第二条文本写入', st.spans === 2 && st.refs === 3)

// segment：CJK 逐字空格切分
check('segment 逐字切分', segment('软链测试') === '软 链 测 试')

// 检索：FTS（中文经 segment）+ 命中
let hits = searchHistory(['reasoning_offload'], 5)
check('searchHistory 命中', hits.length === 2 && hits.every(h => h.snippet.includes('reasoning_offload')))
hits = searchHistory(['软链'], 5)
check('不存在的中文词不命中', hits.length === 0)

// 读原文（经 span_ref 定位）
const h = searchHistory(['已经处理了'], 1)[0]
const rd = readHistory({ session: h.session, seq: h.seq, maxChars: 100 })
check('readHistory 读回原文', rd.ok && rd.text.includes('已经处理了'))
const rd2 = readHistory({ seq: 999999 })
check('readHistory 未找到返回 ok=false', rd2.ok === false)

// seq 命中位置：同文本的第 2 个位置也应有 ref（session 相同，seq=3）
const rd3 = readHistory({ session: 'sess-A', seq: 3 })
check('按 seq=3 定位到去重后的同一 span', rd3.ok && rd3.text.includes('reasoning_offload'))

// gitContext：git 目录 / 子目录 scope 一致；不存在目录按 cwd 归一化
const g1 = gitContext({ id: 'x', header: { cwd: '/root/workspace/dsh-meow-memory' } })
const g2 = gitContext({ id: 'x', header: { cwd: '/root/workspace/dsh-meow-memory/src' } })
check('子目录与仓库根 scope 一致', g1.scope === g2.scope && g1.scope.startsWith('project:'))
const g3 = gitContext({ id: 'x', header: { cwd: '' } })
check('无 cwd 回退 session scope', g3.scope === 'session:x')

closeHistoryDb()
rmSync(home, { recursive: true, force: true })
console.log(`history: ${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
