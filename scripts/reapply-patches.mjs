#!/usr/bin/env node
/**
 * 本仓库（NANA7MI0/dsh-soul-local）对上游 dsh-soul 3.0.0 的本地改动清单。
 * 用途：上游再升级后，用它核对本地改动是否还在（只检查，不改写文件）。
 * 用法：node scripts/reapply-patches.mjs [--check]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const index = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
const store = fs.readFileSync(path.join(root, 'src', 'store.js'), 'utf8')

const checks = [
  ['index.js 顶部 fs import', index, "import fs from 'node:fs'"],
  ['index.js 顶部 path import', index, "import path from 'node:path'"],
  ['index.js 归档导入', index, "from './src/archive.js'"],
  ['index.js 扫描导入', index, "from './src/scan-rules.js'"],
  ['index.js 调度器导入', index, "createScheduler } from './src/schedule-lite.js'"],
  ['memory.extract 声明', index, "extract: boolean(input.memory?.extract, true, 'memory.extract')"],
  ['memory.projection 声明', index, "projection: boolean(input.memory?.projection, true, 'memory.projection')"],
  ['extract 判断（flush）', index, 'if (config.memory.extract && events.length) {'],
  ['extract 判断（回合收尾）', index, 'const captured = config.memory.extract && events.length ?'],
  ['extract 判断（进度）', index, "const last = config.memory.extract ? store.latestNode(state.scope, 'progress') : null"],
  ['projection 判断（提示注入）', index, 'if (!config.memory.projection) return \'\''],
  ['工具 soul_archive', index, "name: 'soul_archive'"],
  ['工具 soul_scan', index, "name: 'soul_scan'"],
  ['execute 分支 soul_archive', index, "definition.name === 'soul_archive'"],
  ['execute 分支 soul_scan', index, "definition.name === 'soul_scan'"],
  ['调度器创建', index, 'createScheduler({'],
  ['每轮 tick', index, "if (scheduler) safe('soul_scheduler', () => scheduler.tick())()"],
  ['lite 跳过新工具', index, "if (isLite && (definition.name === 'soul_archive' || definition.name === 'soul_scan')) continue"],
  ['isLite 变量', index, 'const isLite = config.mode === \'lite\''],
  ['store 索引上限', store, 'MAX_SPANS_PER_SCOPE = 60000'],
  ['store synchronous', store, 'PRAGMA synchronous=FULL'],
  ['src/archive.js', null, 'src/archive.js'],
  ['src/scan-rules.js', null, 'src/scan-rules.js'],
  ['src/schedule-lite.js', null, 'src/schedule-lite.js'],
  ['extract 判断（纠正写入）', index, "if (config.memory.enabled && config.memory.extract) safe('record_correction'"],
  ['extract 判断（Auto-Dream 调度）', index, '!config.memory.enabled || !config.memory.extract || !config.dream.enabled'],
  ['extract 判断（promote_turn）', index, 'events.length && config.memory.promote && config.memory.extract'],
  ['调度器按 profile', index, 'profile: config.profile,'],
  ['内存库不调度', index, "config.database === ':memory:' ? null : createScheduler("],
  ['src/archive-worker.js', null, 'src/archive-worker.js'],
]

let miss = 0
for (const [label, text, mark] of checks) {
  const ok = text === null ? fs.existsSync(path.join(root, mark)) : text.includes(mark)
  if (!ok) miss += 1
  console.log((ok ? 'OK   ' : 'MISS ') + label)
}
console.log(miss === 0 ? '全部本地改动在位。' : '有 ' + miss + ' 项缺失，需按 3.0.1 的改法补回。')
process.exit(miss === 0 ? 0 : 1)