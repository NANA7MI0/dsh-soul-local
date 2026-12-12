#!/usr/bin/env node
/**
 * 重新应用本机对 dsh-soul 的所有改动。
 *
 * 为什么需要它：soul 从 npm 包安装，升级会覆盖 index.js 和 src/store.js。
 * 每次升级后跑一次，把这些改动重新打上：
 *   1. memory.extract 开关（只检索不抽取）
 *   2. store.js 的 SQLite pragma（busy_timeout 5000 + synchronous FULL）
 *   3. 会话归档与规则扫描工具（soul_archive / soul_scan）
 *   4. 懒触发（每轮检查一次，到点异步导出/扫描）
 *
 * 新增的 src/archive.js、src/scan-rules.js、src/schedule-lite.js 是独立文件，
 * 升级不覆盖；缺了脚本会报错，从 rollback/20261211-soul230/ 恢复。
 *
 * 用法：node reapply-soul-patches.mjs [--check]
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const N = String.fromCharCode(10)
const S = process.env.SOUL_DIR || path.join(os.homedir(), ".dsh", "profiles", "web", "node_modules", "dsh-soul")
const CHECK = process.argv.includes("--check")

if (!fs.existsSync(S)) {
  console.error("找不到 dsh-soul: " + S)
  process.exit(1)
}

const needed = ["src/archive.js", "src/scan-rules.js", "src/schedule-lite.js"]
const gone = needed.filter((f) => !fs.existsSync(path.join(S, f)))
if (gone.length) {
  console.error("缺少本机新增文件：" + gone.join(", "))
  console.error("从 /sdcard/Download/DSH-Go/rollback/20261211-soul230/ 恢复")
  process.exit(1)
}

const P1 = path.join(S, "index.js")
const P2 = path.join(S, "src", "store.js")
let index = fs.readFileSync(P1, "utf8")
let store = fs.readFileSync(P2, "utf8")
const done = []
const skip = []

/**
 * marker 是一段「只有打过补丁才存在」的短文本。
 * 不能用 newText 判定：多数补丁是在原文后面追加，newText 含整段原文，
 * 注释文字或换行差一点就整串匹配失败，于是同一处被反复追加。
 */
function patch(label, target, oldText, newText, marker) {
  if (target.includes(marker)) { skip.push(label + "（已在位）"); return target }
  if (!target.includes(oldText)) { skip.push(label + "（锚点没找到）"); return target }
  done.push(label)
  return target.replace(oldText, newText)
}

// ── 1. memory.extract 开关 ──
index = patch("extract 声明", index,
  "      cardAdmission: boolean(input.memory?.cardAdmission, false, 'memory.cardAdmission'),",
  "      cardAdmission: boolean(input.memory?.cardAdmission, false, 'memory.cardAdmission')," + N +
  "      // 本地补丁：false = 只检索不抽取（不写约束/决策/进度节点，卡片永远为空）。" + N +
  "      // 升级 dsh-soul 后此改动会被覆盖；跑 /root/tools/reapply-soul-patches.mjs 重打。" + N +
  "      extract: boolean(input.memory?.extract, true, 'memory.extract'),",
  "extract: boolean(input.memory?.extract")

index = patch("extract 判断 A", index,
  "            if (config.memory.enabled) safe(() => {",
  "            if (config.memory.enabled && config.memory.extract) safe(() => {",
  "config.memory.enabled && config.memory.extract) safe")

index = patch("extract 判断 B", index,
  "          const captured = events.length ? safe(() => capture(store, state.scope, events, { hashOf, session: sid, turn, temporal: false }))() : null",
  "          const captured = config.memory.extract && events.length ? safe(() => capture(store, state.scope, events, { hashOf, session: sid, turn, temporal: false }))() : null",
  "config.memory.extract && events.length")

index = patch("extract 判断 C", index,
  "          const last = store.latestNode(state.scope, 'progress')",
  "          const last = config.memory.extract ? store.latestNode(state.scope, 'progress') : null",
  "config.memory.extract ? store.latestNode")

// ── 1.5 projection 开关（2026-12-13 加） ──
index = patch("projection 声明", index,
  "      cardAdmission: boolean(input.memory?.cardAdmission, false, 'memory.cardAdmission'),",
  "      cardAdmission: boolean(input.memory?.cardAdmission, false, 'memory.cardAdmission')," + N +
  "      // 本地补丁：卡片注入的总开关。false = 不往系统提示写 [骨架]，但捕获与检索照常。" + N +
  "      projection: boolean(input.memory?.projection, true, 'memory.projection'),",
  "projection: boolean(input.memory?.projection")

index = patch("projection 判断", index,
  "          text: ({ agent }) => {" + N + "            if (!agent || disposed || agent.session.header?.origin === 'subagent') return ''",
  "          text: ({ agent }) => {" + N + "            if (!config.memory.projection) return ''" + N + "            if (!agent || disposed || agent.session.header?.origin === 'subagent') return ''",
  "if (!config.memory.projection) return ''")

// ── 2. store.js pragma + 索引上限 ──
store = patch("索引上限", store,
  "export const MAX_SPANS_PER_SCOPE = 20000" + N + "export const MAX_ACTIVATIONS_PER_SCOPE = 20000",
  "export const MAX_SPANS_PER_SCOPE = 60000   // 本地补丁：20000 → 60000，索引保留更久" + N + "export const MAX_ACTIVATIONS_PER_SCOPE = 60000   // 与上面同步，避免激活先被剪掉",
  "MAX_SPANS_PER_SCOPE = 60000")

store = patch("SQLite pragma", store,
  "`PRAGMA busy_timeout=200; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;`",
  "`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;`",
  "synchronous=FULL")

// ── 3. import ──
index = patch("fs/path import", index,
  "import { homedir } from 'node:os'",
  "import fs from 'node:fs'" + N + "import path from 'node:path'" + N + "import { homedir } from 'node:os'",
  "import fs from 'node:fs'")

index = patch("归档/扫描 import", index,
  "import { listTopics, expandTopic } from './src/topics.js'",
  "import { listTopics, expandTopic } from './src/topics.js'" + N +
  "import { exportAll as archiveExportAll, DEFAULT_SESSIONS_DIR, DEFAULT_OUT_DIR } from './src/archive.js'" + N +
  "import { scanArchive, renderReport } from './src/scan-rules.js'" + N +
  "import { createScheduler } from './src/schedule-lite.js'",
  "createScheduler")

// ── 4. 工具定义 ──
const DEFS = (
  "  {" + N +
  "    name: 'soul_archive'," + N +
  "    description: '导出会话归档：把 dsh 的 session.vN.jsonl.zstd 转成逐字原文的 Markdown（含用户/助手消息与时间戳），写到 /sdcard/Download/DSH-Go/sessions-export/dsh/。增量导出，已存在且更新的跳过。用于补全 soul 只抽骨架、缺原文的场景；也可以配合 grep 做精确定位。'," + N +
  "    properties: {" + N +
  "      full: str('可选：传 1 强制全量重导，忽略增量判断')," + N +
  "      sinceDays: str('可选：只导最近 N 天内更新过的会话，默认不限')," + N +
  "    }," + N +
  "    required: []," + N +
  "  }," + N +
  "  {" + N +
  "    name: 'soul_scan'," + N +
  "    description: '扫规则冲突候选：从归档里筛出「用户抱怨」「用户指出错误」「用户提到规则」三类信号，生成候选报告。只扫用户消息，按行号+文本去重。用于定期检查哪些规则被违反、哪些规则之间打架。不改规则，只出候选。'," + N +
  "    properties: {" + N +
  "      days: str('可选：只扫最近 N 天，默认 30')," + N +
  "      out: str('可选：报告写到哪个路径，默认 ~/workspace/规则候选-<日期>.md')," + N +
  "    }," + N +
  "    required: []," + N +
  "  }," + N)
index = patch("工具定义", index,
  "    required: ['query']," + N + "  }," + N + "]",
  "    required: ['query']," + N + "  }," + N + DEFS + "]",
  "name: 'soul_archive'")

// ── 5. execute 分支 ──
const BRANCH = (
  "          else if (definition.name === 'soul_archive') {" + N +
  "            const since = args.sinceDays ? Number(args.sinceDays) : 0" + N +
  "            const r = archiveExportAll({ full: args.full === '1', sinceDays: since || undefined })" + N +
  "            value = { exported: r.exported, skipped: r.skipped, failed: r.failed, outDir: DEFAULT_OUT_DIR," + N +
  "              sessionsDir: DEFAULT_SESSIONS_DIR, sample: r.files.slice(0, 3), errors: r.errors }" + N +
  "          }" + N +
  "          else if (definition.name === 'soul_scan') {" + N +
  "            const days = args.days ? Number(args.days) : 30" + N +
  "            const dir = DEFAULT_OUT_DIR" + N +
  "            const scanned = scanArchive({ dir, sinceDays: days })" + N +
  "            const report = renderReport(scanned)" + N +
  "            const target = args.out || (homedir() + '/workspace/规则候选-' + new Date().toISOString().slice(0, 10) + '.md')" + N +
  "            fs.writeFileSync(target, report)" + N +
  "            value = { files: scanned.files, total: scanned.total, reportPath: target, bytes: report.length," + N +
  "              bySignal: Object.fromEntries(Object.entries(scanned.hits).map(([k, v]) => [k, v.length])) }" + N +
  "          }" + N +
  "          else if (definition.name.startsWith('soul_')) {" + N)
index = patch("execute 分支", index,
  "          else if (definition.name.startsWith('soul_')) {",
  BRANCH,
  "soul_archive') {")

// ── 6. scheduler ──
const SCHED = (
  "  const scheduler = createScheduler({" + N +
  "    home: process.env.DSH_HOME || path.join(homedir(), '.dsh')," + N +
  "    archiveOut: DEFAULT_OUT_DIR," + N +
  "    log: (message) => { try { console.warn('[dsh-soul] ' + message) } catch {} }," + N +
  "  })" + N + N)
index = patch("scheduler 创建", index,
  "  const listen = (event, handler) => disposers.push(ctx.on(event, handler))",
  SCHED + "  const listen = (event, handler) => disposers.push(ctx.on(event, handler))",
  "const scheduler = createScheduler")

index = patch("懒触发 tick", index,
  "    listen('agent/pre-step', async (payload, next) => {" + N + "      const decision = await next()",
  "    listen('agent/pre-step', async (payload, next) => {" + N +
  "      const decision = await next()" + N +
  "      // 懒触发：每轮顺手检查一次（内部节流到每小时），到点就异步导出/扫描。" + N +
  "      if (scheduler) safe(() => scheduler.tick())()",
  "scheduler.tick()")

console.log("soul: " + S)
console.log()
if (done.length) {
  console.log("要打 " + done.length + " 处：")
  for (const d of done) console.log("  + " + d)
}
if (skip.length) {
  console.log("跳过 " + skip.length + " 处：")
  for (const s of skip) console.log("  - " + s)
}
if (!done.length) console.log()

if (CHECK || !done.length) {
  console.log()
  console.log(CHECK ? "--check 模式，未写文件" : "全部已在位，无需改动")
  process.exit(0)
}

fs.writeFileSync(P1, index)
fs.writeFileSync(P2, store)
console.log()
console.log("已写回，重启引擎后生效。")
