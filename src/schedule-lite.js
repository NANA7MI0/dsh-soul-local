/**
 * 懒触发：soul 每轮挂在请求上，顺手检查「到点了吗」，到点就放进 worker 线程跑一次。
 *
 * 为什么不用 setInterval：引擎重启会丢定时器，而且不知道上次到底跑没跑过。
 * 用「上次运行时间戳 + 每轮检查」的方式，重启后照样能接上。
 *
 * 为什么用 worker_threads：归档要同步读/解压几十 MB，扫描要读归档；放在主线程会
 * 卡住事件循环，把正在处理的请求拖慢几秒。工作线程里跑，主线程只收结果。
 *
 * 状态文件按 profile 分开：~/.dsh/dsh-soul/<profile>/archive-state.json。
 */
import fs from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'

export const CHECK_INTERVAL_MS = 60 * 60 * 1000 // 每小时最多检查一次
export const ARCHIVE_EVERY_MS = 24 * 60 * 60 * 1000 // 每天导出一次
export const SCAN_EVERY_MS = 7 * 24 * 60 * 60 * 1000 // 每周扫描一次

function statePath(home, profile) {
  return path.join(home, 'dsh-soul', profile || 'web', 'archive-state.json')
}

export function readState(home, profile) {
  try {
    return JSON.parse(fs.readFileSync(statePath(home, profile), 'utf8'))
  } catch {
    return { lastArchiveAt: 0, lastScanAt: 0, lastArchiveResult: null, lastScanResult: null }
  }
}

export function writeState(home, state, profile) {
  try {
    const file = statePath(home, profile)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(state, null, 2))
    return true
  } catch {
    return false
  }
}

/** 在 worker 线程里跑 archive/scan；主线程不阻塞。 */
function runWorker(kind, opts) {
  return new Promise(resolve => {
    let done = false
    const finish = msg => { if (done) return; done = true; resolve(msg) }
    let worker
    try {
      worker = new Worker(new URL('./archive-worker.js', import.meta.url), {
        workerData: { kind, opts },
        resourceLimits: { maxOldGenerationSizeMb: 512 },
        execArgv: [],
      })
    } catch (error) {
      finish({ ok: false, error: String(error?.message || error) })
      return
    }
    worker.once('message', msg => finish(msg))
    worker.once('error', err => finish({ ok: false, error: String(err?.message || err) }))
    worker.once('exit', code => { if (!done) finish({ ok: false, error: 'worker exit ' + code }) })
  })
}

/**
 * 装钩子。每轮调用 tick()，内部节流到每小时一次检查。
 * opts: { home, archiveOut, scanOut, profile, log }
 */
export function createScheduler(opts) {
  const home = opts.home
  const profile = opts.profile
  let lastCheck = 0
  let running = false
  const log = opts.log || (() => {})

  async function runArchive() {
    const state = readState(home, profile)
    const msg = await runWorker('archive', { archiveOut: opts.archiveOut })
    if (msg.ok) {
      state.lastArchiveAt = Date.now()
      state.lastArchiveResult = { exported: msg.result.exported, failed: msg.result.failed, at: new Date().toISOString() }
      writeState(home, state, profile)
      log('归档完成：' + msg.result.exported + ' 个新会话')
    } else {
      state.lastArchiveResult = { error: String(msg.error), at: new Date().toISOString() }
      writeState(home, state, profile)
      log('归档失败：' + msg.error)
    }
  }

  async function runScan() {
    const state = readState(home, profile)
    const msg = await runWorker('scan', { archiveOut: opts.archiveOut, scanOut: opts.scanOut })
    if (msg.ok) {
      state.lastScanAt = Date.now()
      state.lastScanResult = { total: msg.result.total, files: msg.result.files, reportPath: msg.result.reportPath, at: new Date().toISOString() }
      writeState(home, state, profile)
      log('规则扫描完成：' + msg.result.total + ' 处候选')
    } else {
      state.lastScanResult = { error: String(msg.error), at: new Date().toISOString() }
      writeState(home, state, profile)
      log('规则扫描失败：' + msg.error)
    }
  }

  /** 每轮调一次。节流 + 异步，绝不阻塞请求。 */
  function tick() {
    const now = Date.now()
    if (running) return
    if (now - lastCheck < CHECK_INTERVAL_MS) return
    lastCheck = now
    const state = readState(home, profile)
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

  return { tick, runArchive, runScan, readState: () => readState(home, profile) }
}