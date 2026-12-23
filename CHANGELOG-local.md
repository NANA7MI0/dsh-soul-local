# 本仓库相对上游的改动

基于 icyaaaww/dsh-soul：2.3.x 阶段基于 v2.3.0；3.0.1 起基于 v3.0.0（含 main 上的 PR #11）。

## 3.0.1 — 并回上游 3.0.0 新基线（2026-12-23）

本仓库把本地改动并进上游 3.0.0（main `7b58466`）：等价的用上游实现，部分重叠的保留本地或合并，上游没有的按 3.0.0 结构重打。

### 保留并按 3.0.0 重打

- `src/archive.js` + `soul_archive` 工具：会话原文归档导出（默认 `~/.dsh/sessions-export/dsh/`，`SOUL_ARCHIVE_DIR` 可改）。
- `src/scan-rules.js` + `soul_scan` 工具：规则冲突候选扫描（用户抱怨 / 纠错 / 提到规则三类信号）。
- `src/schedule-lite.js` + 每轮 `agent/pre-step` tick：懒触发（每小时最多检查一次；归档 24 小时、扫描 7 天）。与上游 Auto-Dream 并存，各管各的。
- `memory.extract` 开关（默认 true；false = 只检索不抽取）。
- `memory.projection` 开关（默认 true；false = 不往系统提示写记忆段，`dsh-soul:l0` 与 legacy 的 `dsh-soul:memory` 都返回空，捕获与检索照常）。
- 索引上限 `MAX_SPANS_PER_SCOPE` / `MAX_ACTIVATIONS_PER_SCOPE` 20000 → 60000；SQLite 加 `PRAGMA synchronous=FULL`。
- `mode: lite` 下不注册 `soul_archive` / `soul_scan`（上游测试要求 lite 只保留最小工具集），懒触发 tick 仍会跑。

### 改用上游实现（本地补丁不再需要）

- `engines.dsh` 兼容范围、包名 `dsh-soul`、`host-runner` 的 `continuable` 兼容、`busy_timeout=5000`。
- 上游 3.0.0 自带：L0/L1/L2 渐进披露、双语检索与 4 视图 PPR、双时态与墓碑、MemRL/FadeMem、Auto-Dream、演化 2.0、`/soul` 控制面、`MEMORY.md` 镜像、Schema v9→v10 迁移。

### 审查后修（同日）

- `memory.extract` 补齐三处遗漏：纠正写入（`recordCorrection`）、Auto-Dream 调度、`promote_turn`。
- 懒触发的归档/扫描改在 `worker_threads`（`src/archive-worker.js`）里跑，不再阻塞事件循环；状态文件按 profile 分目录（`dsh-soul/<profile>/archive-state.json`）；内存库（`:memory:`）不启动调度。
- 回滚用数据库备份经 `REINDEX` 修复并通过 `PRAGMA integrity_check`；`rollback.sh` 增加「引擎仍在运行就拒绝」的检测。

### 测试

- 上游 `npm test`：330 项，327 通过，0 失败，3 跳过（需宿主包的 3 项跳过）。
- 更新了 `tests/plugin.test.mjs` 两处工具清单断言（多了 `soul_archive` / `soul_scan`）。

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
