// 懒触发的后台工作线程：把读/解压/扫描放到 worker_threads 里，避免卡住引擎主事件循环。
import { parentPort, workerData } from 'node:worker_threads'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const { kind, opts } = workerData || {}

try {
  if (kind === 'archive') {
    const { exportAll } = await import('./archive.js')
    const r = exportAll({ outDir: opts.archiveOut, sinceDays: 2 })
    parentPort.postMessage({ ok: true, result: { exported: r.exported, failed: r.failed } })
  } else if (kind === 'scan') {
    const { scanArchive, renderReport } = await import('./scan-rules.js')
    const s = scanArchive({ dir: opts.archiveOut, sinceDays: 7 })
    const report = renderReport(s)
    const target = opts.scanOut || path.join(os.homedir(), 'workspace', '规则候选-' + new Date().toISOString().slice(0, 10) + '.md')
    fs.writeFileSync(target, report)
    parentPort.postMessage({ ok: true, result: { total: s.total, files: s.files, reportPath: target } })
  } else {
    parentPort.postMessage({ ok: false, error: 'unknown kind: ' + String(kind) })
  }
} catch (error) {
  parentPort.postMessage({ ok: false, error: String(error?.message || error) })
}