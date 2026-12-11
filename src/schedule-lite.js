/**
 * 懒触发：soul 每轮挂在请求上，顺手检查「到点了吗」，到点就异步跑一次。
 *
 * 为什么不用 setInterval：引擎重启会丢定时器，而且不知道上次到底跑没跑过。
 * 用「上次运行时间戳 + 每轮检查」的方式，重启后照样能接上。
 *
 * 为什么用 setTimeout(fn, 0) 而不是 await：导出要读几十 MB、跑一秒以上，
 * 卡在请求路径上会让用户等。扔到事件循环下一轮，失败也不影响当前请求。
 */
import fs from "node:fs"
import path from "node:path"
import os from "node:os"

export const CHECK_INTERVAL_MS = 60 * 60 * 1000 // 每小时最多检查一次
export const ARCHIVE_EVERY_MS = 24 * 60 * 60 * 1000 // 每天导出一次
export const SCAN_EVERY_MS = 7 * 24 * 60 * 60 * 1000 // 每周扫描一次

function statePath(home) {
  return path.join(home, "dsh-soul", "web", "archive-state.json")
}

export function readState(home) {
  try {
    return JSON.parse(fs.readFileSync(statePath(home), "utf8"))
  } catch {
    return { lastArchiveAt: 0, lastScanAt: 0, lastArchiveResult: null, lastScanResult: null }
  }
}

export function writeState(home, state) {
  try {
    const file = statePath(home)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(state, null, 2))
    return true
  } catch {
    return false
  }
}

/**
 * 装钩子。每轮调用 tick()，内部节流到每小时一次检查。
 * opts: { home, archiveOut, scanOut, log }
 */
export function createScheduler(opts) {
  const home = opts.home
  let lastCheck = 0
  let running = false
  const log = opts.log || (() => {})

  async function runArchive() {
    const { exportAll } = await import("./archive.js")
    const state = readState(home)
    try {
      const r = exportAll({ outDir: opts.archiveOut, sinceDays: 2 })
      state.lastArchiveAt = Date.now()
      state.lastArchiveResult = { exported: r.exported, failed: r.failed, at: new Date().toISOString() }
      writeState(home, state)
      log("归档完成：" + r.exported + " 个新会话")
    } catch (error) {
      state.lastArchiveResult = { error: String(error?.message || error), at: new Date().toISOString() }
      writeState(home, state)
      log("归档失败：" + (error?.message || error))
    }
  }

  async function runScan() {
    const { scanArchive, renderReport } = await import("./scan-rules.js")
    const state = readState(home)
    try {
      const s = scanArchive({ dir: opts.archiveOut, sinceDays: 7 })
      const report = renderReport(s)
      // 报告写到用户工作区（~/workspace），不是 DSH_HOME 下面
      const target = opts.scanOut || path.join(os.homedir(), "workspace", "规则候选-" + new Date().toISOString().slice(0, 10) + ".md")
      fs.writeFileSync(target, report)
      state.lastScanAt = Date.now()
      state.lastScanResult = { total: s.total, files: s.files, reportPath: target, at: new Date().toISOString() }
      writeState(home, state)
      log("规则扫描完成：" + s.total + " 处候选")
    } catch (error) {
      state.lastScanResult = { error: String(error?.message || error), at: new Date().toISOString() }
      writeState(home, state)
      log("规则扫描失败：" + (error?.message || error))
    }
  }

  /** 每轮调一次。节流 + 异步，绝不阻塞请求。 */
  function tick() {
    const now = Date.now()
    if (running) return
    if (now - lastCheck < CHECK_INTERVAL_MS) return
    lastCheck = now
    const state = readState(home)
    const needArchive = now - (state.lastArchiveAt || 0) > ARCHIVE_EVERY_MS
    const needScan = now - (state.lastScanAt || 0) > SCAN_EVERY_MS
    if (!needArchive && !needScan) return
    running = true
    setTimeout(async () => {
      try {
        if (needArchive) await runArchive()
        if (needScan) await runScan()
      } finally {
        running = false
      }
    }, 0)
  }

  return { tick, runArchive, runScan, readState: () => readState(home) }
}
