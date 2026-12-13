# 本仓库相对上游的改动

基于 icyaaaww/dsh-soul v2.3.0。

## 2.3.2

### 修复

- 引擎升级到 0.3.0-rc.1 后插件不再加载：`engines.dsh` 的范围原本把 0.3.0 排除在外，现在改成 `^0.3.0-rc.1`。
- 包名从 `dsh-soul-local` 改回 `dsh-soul`，与目录名和 loader 的装配名一致。
- 灵魂探针派子代理在新引擎上直接报「本地派发不可用」：provider 的接口从 `prepareContinuable` 方法改成了 `continuable` 标记，现在两种都认。

## 2.3.1

### 新增

- `memory.projection` 开关。关掉之后不再往系统提示写 `[骨架]` 那段，捕获和检索照常。长上下文里那几行约束容易被忽略，占的位置不如留给实际内容。

### 调整

- `MAX_SPANS_PER_SCOPE` 和 `MAX_ACTIVATIONS_PER_SCOPE` 从 20000 提到 60000。索引留得更久，老会话的关键词还能搜到。

## 2.3.0-local.1

### 新增

- `src/archive.js` — 会话归档导出。读 dsh 的 `session.vN.jsonl.zstd`，转成带 frontmatter 和时间戳的 Markdown。用 Node 24 的 `zlib.zstdDecompressSync`，不需要 Python 或 zstd 命令行。
- `src/scan-rules.js` — 规则冲突扫描。从归档里筛出用户抱怨、用户纠错、规则讨论三类信号，生成候选报告。
- `src/schedule-lite.js` — 懒触发。每轮检查一次（节流到每小时），归档超过 24 小时、扫描超过 7 天就异步跑。状态存 `archive-state.json`，引擎重启自动接上。
- `scripts/reapply-patches.mjs` — 上游升级后一键重打本仓库的改动。
