# 本仓库相对上游的改动

基于 icyaaaww/dsh-soul v2.3.0。

## 2.3.0-local.1

### 新增

- `src/archive.js` — 会话归档导出。读 dsh 的 `session.vN.jsonl.zstd`，转成带 frontmatter 和时间戳的 Markdown。用 Node 24 的 `zlib.zstdDecompressSync`，不需要 Python 或 zstd 命令行。
- `src/scan-rules.js` — 规则冲突扫描。从归档里筛出用户抱怨、用户纠错、规则讨论三类信号，生成候选报告。
- `src/schedule-lite.js` — 懒触发。每轮检查一次（节流到每小时），归档超过 24 小时、扫描超过 7 天就异步跑。状态存 `archive-state.json`，引擎重启自动接上。
- `scripts/reapply-patches.mjs` — 上游升级后一键重打本仓库的 11 处改动。

### 改动

- `index.js` — 加 `soul_archive`、`soul_scan` 两个工具；`apply()` 里创建 scheduler 并在 `agent/pre-step` 挂 `tick()`；import `fs` / `path` 和三个新模块。
- `index.js` — 加 `memory.extract` 开关（默认 true，设 false 则只检索不抽取，卡片永远为空）。
- `src/store.js` — SQLite pragma 改成 `busy_timeout=5000`、加 `synchronous=FULL`。手机 proot 上锁竞争激烈，200ms 太短。

### 未改

- `src/` 下其余 32 个文件、`harness/`、`locale/`、`docs/`、`tests/`、`bench/` 全部保持上游原样。
- 插件内部名仍是 `dsh-soul`，数据库路径仍是 `~/.dsh/dsh-soul/<profile>/evolve.sqlite`，升级不需要迁移数据。
