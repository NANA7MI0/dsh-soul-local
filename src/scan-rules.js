/**
 * 规则冲突扫描：从归档里粗筛「可能是规则问题」的片段。
 *
 * 为什么需要它：规则写在 AGENTS.md 里，但真正暴露问题的是日常对话——
 * 用户的抱怨、明确的纠错、对规则本身的讨论。这些信号散在上百个会话里，
 * 靠人翻翻不到。soul 的 span 索引按语义检索，抓不到「这句话说明规则没被执行」
 * 这种判断，所以要单独扫一遍。
 *
 * 只扫 User 消息：抱怨和纠错都是用户说的，扫全文会被 AI 的叙述淹没
 * （第一版没限制，2095 处命中里九成是 AI 在讲故事）。
 */
import fs from "node:fs"
import path from "node:path"

export const SIGNALS = [
  {
    id: "complain",
    label: "用户明确抱怨或重复提醒",
    patterns: [
      /你又(?:错|犯|忘|搞)|怎么又|又是这个|不是(?:说|讲)了(?:吗|嘛|多少)|说了(?:多少|好几)遍/,
      /为什么(?:还|又)(?:是|要|会)|怎么(?:还是|老是)|反复(?:说|强调)过/,
    ],
  },
  {
    id: "correct",
    label: "用户指出错误",
    patterns: [
      /(?:你|这里|这个|文档|写)(?:搞|弄|写|记|说)错|原文写[^。\n]{0,20}(?:错|不对)/,
      /不(?:对|是)[，,]?\s*(?:应该|实际|真正)|纠正(?:一下|你)/,
    ],
  },
  {
    id: "rule",
    label: "用户提到规则本身",
    patterns: [
      /(?:规则|AGENTS)\.?md|规则(?:文件|正文|细则|里写)|\[硬\]|\[准\]|\[做\]/,
    ],
  },
]

/** 从 Markdown 归档里取 User 段（"## User [" 到下个 "## "）。 */
function userBlocks(lines) {
  const out = []
  let cur = null
  for (let i = 0; i < lines.length; i++) {
    if (/^## User \[/.test(lines[i])) { cur = { lines: [] }; continue }
    if (/^## /.test(lines[i])) { if (cur) { out.push(cur); cur = null } continue }
    if (cur) cur.lines.push({ text: lines[i], idx: i })
  }
  if (cur) out.push(cur)
  return out
}

/**
 * 扫描归档目录。opts: { dir, sinceDays, perFile, maxFiles }
 * 返回 { files, hits: { complain[], correct[], rule[] }, total }
 */
export function scanArchive(opts = {}) {
  const dir = opts.dir
  if (!dir || !fs.existsSync(dir)) throw new Error("归档目录不存在: " + dir)
  const sinceMs = opts.sinceDays ? Date.now() - opts.sinceDays * 86400000 : 0
  const perFile = opts.perFile ?? 4
  const maxFiles = opts.maxFiles ?? 12

  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .filter((f) => {
      if (!sinceMs) return true
      try { return fs.statSync(path.join(dir, f)).mtimeMs >= sinceMs } catch { return false }
    })
    .sort()

  const hits = { complain: [], correct: [], rule: [] }
  for (const file of files) {
    const lines = fs.readFileSync(path.join(dir, file), "utf8").split(String.fromCharCode(10))
    for (const blk of userBlocks(lines)) {
      for (const row of blk.lines) {
        const t = row.text
        if (t.length < 6 || t.length > 500) continue
        for (const sig of SIGNALS) {
          if (!sig.patterns.some((p) => p.test(t))) continue
          hits[sig.id].push({ file, line: row.idx + 1, text: t.trim().slice(0, 300) })
          break
        }
      }
    }
  }

  // 多个 session 是同一段对话的多次延续，同一句话会被重复抓到。
  // 按「行号 + 文本前 60 字」去重，只留第一次出现。
  for (const id of Object.keys(hits)) {
    const seen = new Set()
    hits[id] = hits[id].filter((h) => {
      const key = h.line + "|" + h.text.slice(0, 60)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  const total = SIGNALS.reduce((a, s) => a + hits[s.id].length, 0)
  return { files: files.length, hits, total, perFile, maxFiles }
}

/** 渲染成 Markdown 报告。 */
export function renderReport(result) {
  const NL = String.fromCharCode(10)
  const rep = ["# 规则候选扫描 " + new Date().toISOString().slice(0, 16).replace("T", " "), ""]
  rep.push("范围：" + result.files + " 个会话，**只扫用户消息**。")
  rep.push("")
  for (const sig of SIGNALS) {
    const list = result.hits[sig.id]
    rep.push("### " + sig.label + " — " + list.length + " 处")
    rep.push("")
    if (!list.length) { rep.push("（无）"); rep.push(""); continue }
    const byFile = new Map()
    for (const h of list) {
      const arr = byFile.get(h.file) || []
      if (arr.length < result.perFile) arr.push(h)
      byFile.set(h.file, arr)
    }
    let shown = 0
    for (const [file, arr] of byFile) {
      if (shown >= result.maxFiles) break
      shown++
      for (const h of arr) {
        rep.push("**" + file + "** 第 " + h.line + " 行")
        rep.push("")
        rep.push("> " + h.text.replace(/\n/g, " "))
        rep.push("")
      }
    }
    if (byFile.size > result.maxFiles) rep.push("（还有 " + (byFile.size - result.maxFiles) + " 个文件未列出）")
    rep.push("")
  }
  rep.push("---")
  rep.push("")
  rep.push("合计 " + result.total + " 处。判断哪些是真冲突、哪些该改规则，交给读这份报告的人。")
  return rep.join(NL)
}
