# dsh-soul-local

> **给 dsh-go（手机 App）用的 DSH Soul 归档增强版。**
> 基于上游 [icyaaaww/dsh-soul](https://github.com/icyaaaww/dsh-soul) v2.3.0（MIT）。
> 内部插件名仍是 `dsh-soul`，装上去会覆盖官方版——这就是本仓库的定位：**用自己的版本换掉官方版**。

## 先说清楚这是什么环境

| | |
|---|---|
| **dsh-go** | Android 手机 App，Flutter 原生界面，App 内跑一个 proot 的 Ubuntu | 
| **dsh** | DeepSeek Harness，真正的引擎，跑在 proot 里 |
| **本插件** | 一个 Cordis 插件，装在 dsh 引擎里，通过 dsh-go App 使用 |

**它不是一个独立的 App，也不是 dsh-go 的原生插件。**

装法是在 dsh 引擎的 profile 里加依赖，然后重开 dsh-go App。

**专门适配手机的地方**：

- 归档写到 `/sdcard/Download/DSH-Go/sessions-export/`——手机共享存储，用文件管理器能直接看到
- 用 Node 24 自带的 `zlib.zstdDecompressSync`，不依赖 `apt install zstd`——手机上装不上那个包
- SQLite 的 `busy_timeout` 从 200 改成 5000——手机 proot 上锁竞争激烈，200 毫秒太短会反复失败
- 懒触发不用 cron——手机上通常没有 cron 服务

这些改动对桌面版 dsh 同样有效，只是**起因是手机**。

## 为什么有这个仓库

soul 本身做得很好：它把对话抽成骨架节点、建图、按需检索，让模型不必每轮都背着全部历史。

但它有一个结构性缺口——**它抽的是骨架，不是原文**。

具体表现：

```
你问「上次那个 am 命令报什么错」，soul_recall 返回一条摘要「am 在 proot 里跑不了」
但你要的是那句原话：「error: command not found: am」
摘要丢了细节，而且分不清「早先的错误结论」和「后来的纠正」
```

上游的解法是再加一层外部工具链：把会话导成 Markdown 归档，再对归档做语义索引，再用定时任务串起来。
这套做法没问题，但它要求：

- 一个 Python 环境（上游的导出脚本是 Python）
- 一个 `zstd` 命令行（apt 装不上就得自己想办法）
- 一个 cron 或等价的外部调度器
- 一个 embedding 服务（语义索引要调 API，花钱）

**本仓库把这四样都省掉**，直接长在 soul 里。

## 加了什么

### 1. 会话归档（`soul_archive` 工具 + `src/archive.js`）

把 dsh 的 `session.vN.jsonl.zstd` 转成逐字原文的 Markdown，带 frontmatter 和每条消息的时间戳。

```
~/.dsh/sessions/--<project>--/session-<uuid>/session.v4.jsonl.zstd
  ↓  解压 + 解析 JSONL
/sdcard/Download/DSH-Go/sessions-export/dsh/20261211_标题.md
```

**没有 Python，没有 zstd 命令行**——Node 24 自带 `zlib.zstdDecompressSync`，一次解完（实测 4.2 MB → 13 MB）。

**增量导出**：已存在且比源文件更新的归档会跳过。

实测：115 个会话，导出 1 个新的、跳过 114 个，917 毫秒。

### 2. 规则冲突扫描（`soul_scan` 工具 + `src/scan-rules.js`）

规则写在 `AGENTS.md` 里，但真正暴露问题的是日常对话——用户的抱怨、明确的纠错、对规则本身的讨论。
这些信号散在上百个会话里，靠人翻翻不到；靠语义检索也抓不到「这句话说明规则没被执行」这种判断。

所以单独扫一遍，只看**用户消息**（扫全文会被 AI 的叙述淹没）：

```
① 用户明确抱怨或重复提醒     「你又」「怎么又」「不是说了吗」「说了多少遍」
② 用户指出错误              「你搞错了」「原文写…不对」「纠正一下」
③ 用户提到规则本身           「规则.md」「AGENTS.md」「[硬]」「[准]」「[做]」
```

输出一份 Markdown 报告，每条带文件路径、行号、原文。**不改规则，只出候选**，判断交给读报告的人。

实测：121 个会话，命中 135 处，3 KB 报告，291 毫秒。

### 3. 懒触发（`src/schedule-lite.js`）

归档和扫描都不该靠人记着跑，也不该依赖外部 cron。

```
每轮 agent/pre-step
  → scheduler.tick()
  → 节流：每小时最多检查一次
  → 距上次归档 > 24 小时？  跑
  → 距上次扫描 > 7 天？     跑
  → setTimeout(fn, 0)       扔到事件循环下一轮，不阻塞当前请求
```

**引擎重启不丢**：状态记在 `~/.dsh/dsh-soul/web/archive-state.json`，重启后接着算，不会重复跑。

### 4. 两个开关（本地补丁）

这两个不是本仓库的核心，但一起带上了：

```
memory.extract: false     只检索不抽取。不写约束/决策/进度节点，卡片永远为空
SQLite pragma             busy_timeout 200 → 5000、加 synchronous=FULL
                          手机 proot 上锁竞争激烈，200ms 太短会失败
```

## 装

```sh
dsh plugin --profile web add \
  "https://github.com/NANA7MI0/dsh-soul-local/releases/download/v2.3.0-local.1/dsh-soul-local-2.3.0-local.1.tgz"
```

然后**划掉 App 重开**（不是重启引擎，Cordis 插件要重开 App 才加载）。

配置里 `- id: dsh-soul` 的条目不用动，内部名没改。

## 用

```
soul_archive()                导出全部新的会话
soul_archive({ sinceDays: "2" })   只导最近两天更新的
soul_archive({ full: "1" })        强制全量重导

soul_scan()                   扫最近 30 天
soul_scan({ days: "7" })      扫最近 7 天
soul_scan({ out: "/path/x.md" })   报告写到指定位置
```

日常不用手动调——懒触发会自己跑。手动调是为了「现在就想看结果」。

## 和上游的区别

| | 上游 2.3.0 | 本仓库 |
|---|---|---|
| 会话原文归档 | 需要外部工具（Python + zstd 命令行） | 内置，纯 JS |
| 规则冲突扫描 | 需要外部 `reflector.py` + cron | 内置，懒触发 |
| 定时 | 外部 cron / 调度器 | 插件内部，引擎重启自动接上 |
| 语义索引 | 需要 embedding API | 不做，用 FTS + grep 替代 |
| 数据库路径 | `~/.dsh/dsh-soul/` | **一样**（内部名没改） |

**没做语义索引是刻意的**：纯向量检索擅长「意思相近」，不擅长「找这个词出现在哪」。
日常要查的是路径、报错原文、函数名、版本号——这些 `grep` 比向量快三个数量级，而且必中。

## 升级上游版本怎么办

上游发新版时，本仓库的三个 `src/*.js` 是独立文件，**不会被覆盖**；
但 `index.js` 里的四处改动会丢。仓库里带了 `scripts/reapply-patches.mjs`：

```sh
node scripts/reapply-patches.mjs          # 重打
node scripts/reapply-patches.mjs --check  # 只查不改
```

它会核对 11 处改动，已经在位就跳过，缺了就补上。

## 许可证

MIT，见 [LICENSE](LICENSE)。

本仓库基于 [icyaaaww/dsh-soul](https://github.com/icyaaaww/dsh-soul) v2.3.0 修改，
原作者版权声明保留在 LICENSE 中。修改部分见上；上游的 `src/` 下 32 个文件未动。
