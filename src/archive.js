/**
 * 会话归档导出：把 dsh 的 session.vN.jsonl.zstd 转成可读的 Markdown。
 *
 * 为什么放在 soul 里：归档是记忆的原始层——soul 的 span 索引是抽取后的
 * 骨架，抽取会丢上下文（工具调用、推理过程、时间戳）。归档案是逐字原文，
 * 出问题时可以拿它当唯一真相。
 *
 * Node 24 自带 zlib.zstdDecompressSync，不需要外部 zstd 命令或 python。
 * dsh 的 .zstd 是多帧拼接，但 zstdDecompressSync 能一次解完（实测 4.2MB→13MB）。
 */
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import zlib from "node:zlib"

export const DEFAULT_SESSIONS_DIR = path.join(os.homedir(), ".dsh", "sessions")
// 默认写在本机 rootfs 内，不落共享存储（/sdcard 是任何 App 都能读的公共目录）。
// 需要换位置时设环境变量 SOUL_ARCHIVE_DIR。
export const DEFAULT_OUT_DIR = process.env.SOUL_ARCHIVE_DIR || path.join(os.homedir(), ".dsh", "sessions-export", "dsh")

/** 版本号最大的那个世代文件；同世代取 mtime 最新的。 */
function pickGeneration(dir) {
  let best = null
  for (const name of fs.readdirSync(dir)) {
    const m = /^session(?:\.v([1-9][0-9]*))?\.jsonl(?:\.zstd)?$/.exec(name)
    if (!m) continue
    const ver = m[1] ? Number(m[1]) : 0
    const full = path.join(dir, name)
    const st = fs.statSync(full)
    if (!best || ver > best.ver || (ver === best.ver && st.mtimeMs > best.mtimeMs)) {
      best = { file: full, ver, mtimeMs: st.mtimeMs }
    }
  }
  return best
}

function readText(file) {
  const buf = fs.readFileSync(file)
  if (file.endsWith(".zstd")) return zlib.zstdDecompressSync(buf).toString("utf8")
  return buf.toString("utf8")
}

function contentText(content) {
  if (!Array.isArray(content)) return ""
  return content
    .filter((c) => c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join(String.fromCharCode(10))
    .trim()
}

function stamp(ms) {
  const d = new Date(ms)
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0")
}

function dayKey(ms) {
  const d = new Date(ms)
  return d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0")
}

/** 安全文件名：去掉会破坏路径的字符，最长 40 字。 */
function safeName(title) {
  return String(title || "未命名")
    .replace(/[\\/:*?"<>|\n\r\t]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 40)
}

/**
 * 解析一个会话文件，返回 { id, title, createdAt, cwd, preset, messages[], models }。
 * 只读一次，不落盘。
 */
export function parseSession(file) {
  const lines = readText(file).split(String.fromCharCode(10)).filter(Boolean)
  let head = null
  let title = ""
  const messages = []
  const models = new Set()

  for (const line of lines) {
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (ev.type === "session") { head = ev; continue }
    if (ev.type === "session/title") { if (!title) title = ev.data?.title || ""; continue }
    if (ev.type === "request/header") {
      const m = ev.data?.model || ev.data?.modelId
      if (m) models.add(String(m))
      continue
    }
    if (ev.type === "user/message") {
      const text = contentText(ev.data?.content)
      if (text) messages.push({ role: "user", time: ev.time, text })
      continue
    }
    if (ev.type === "assistant/message") {
      const text = contentText(ev.data?.message?.content)
      if (text) messages.push({ role: "assistant", time: ev.time, text })
      continue
    }
  }

  if (!head) return null
  return {
    id: head.id,
    title: title || "未命名",
    createdAt: head.createdAt || (messages[0]?.time ?? Date.now()),
    cwd: head.cwd || "",
    preset: head.agentPreset || "",
    messages,
    models: [...models],
  }
}

/** 渲染成 Markdown，带 frontmatter。 */
export function renderMarkdown(session) {
  const NL = String.fromCharCode(10)
  const lines = [
    "---",
    "source: dsh",
    "session_id: " + JSON.stringify(session.id),
    "title: " + JSON.stringify(session.title),
    "date: " + JSON.stringify(new Date(session.createdAt).toISOString().slice(0, 10)),
    "message_count: " + session.messages.length,
    "project_directory: " + JSON.stringify(session.cwd),
    "agent_preset: " + JSON.stringify(session.preset),
    "models_used: " + JSON.stringify(session.models),
    "---",
    "",
    "# " + session.title,
    "",
  ]
  for (const m of session.messages) {
    const who = m.role === "user" ? "User" : "Assistant"
    lines.push("## " + who + " [" + stamp(m.time) + "]")
    lines.push("")
    lines.push(m.text)
    lines.push("")
  }
  return lines.join(NL)
}

/**
 * 导出全部会话。opts: { sessionsDir, outDir, full, sinceDays, onProgress }
 * 返回 { exported, skipped, failed, files[] }
 */
export function exportAll(opts = {}) {
  const sessionsDir = opts.sessionsDir || DEFAULT_SESSIONS_DIR
  const outDir = opts.outDir || DEFAULT_OUT_DIR
  const sinceMs = opts.sinceDays ? Date.now() - opts.sinceDays * 86400000 : 0

  if (!fs.existsSync(sessionsDir)) throw new Error("会话目录不存在: " + sessionsDir)
  fs.mkdirSync(outDir, { recursive: true })

  const result = { exported: 0, skipped: 0, failed: 0, files: [], errors: [] }
  const dirs = fs
    .readdirSync(sessionsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .flatMap((e) => {
      const sub = path.join(sessionsDir, e.name)
      return fs
        .readdirSync(sub, { withFileTypes: true })
        .filter((x) => x.isDirectory() && x.name.startsWith("session-"))
        .map((x) => path.join(sub, x.name))
    })

  for (const dir of dirs) {
    const pick = pickGeneration(dir)
    if (!pick) { result.skipped++; continue }
    if (sinceMs && pick.mtimeMs < sinceMs) { result.skipped++; continue }
    try {
      const parsed = parseSession(pick.file)
      if (!parsed || !parsed.messages.length) { result.skipped++; continue }
      const name = dayKey(parsed.createdAt) + "_" + safeName(parsed.title) + ".md"
      const target = path.join(outDir, name)
      // 已存在且更新更晚就跳过（增量）
      if (!opts.full && fs.existsSync(target) && fs.statSync(target).mtimeMs >= pick.mtimeMs) {
        result.skipped++
        continue
      }
      fs.writeFileSync(target, renderMarkdown(parsed))
      result.exported++
      result.files.push(target)
      if (opts.onProgress) opts.onProgress({ name, size: fs.statSync(target).size })
    } catch (error) {
      result.failed++
      if (result.errors.length < 5) result.errors.push(path.basename(dir) + ": " + (error?.message || error))
    }
  }
  return result
}
