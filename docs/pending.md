# 还没做的：清单与理由

本文件只收"**知道有问题、这一轮决定先不做**"的事。已修的进 `docs/decisions.md`，
设计口径进 `docs/design.md`。每一条都要能自证（跑一遍就能看见），不做"感觉可能有问题"的登记。

登记格式：**现象**（一条命令或一处代码）→ **为什么这轮不做** → **要做时从哪儿下手**。

## 一、CLI 命令面

1. ~~**`config` 裸命令退 2**~~ **已修（2027-01-01，提交 `337e507`）**：裸 `config` 与 `config --json`
   现在等价 `config show [--json]`；§6 / §15.3 已补口径，`test/config.test.mjs` 钉住同屏与未知子命令仍退 2。

2. ~~**`--help` 与 `registry` 没有互相锁住**~~ **已修（2027-01-01，`6081940` 补帮助与别名/开关用例，
   `cf5c2a3` 补双向互锁）**：帮助文案早已补上 8 个别名与 `--all/--live/--key/--no-mood/--dry-run/--at`；
   本次 `test/cli.test.mjs` 的「`--help` 与 registry 双向互锁」解析帮助的紧凑写法，断言帮助里展开的每条命令、
   每个别名与别名目标都能被 `resolve()` 解析，`registry` 注册的每条也都在帮助里；
   `TABLE`/`resolve` 经 `src/cli/index.mjs` 门面导出。

3. ~~**`plan add --at 999999d` 被接受**~~ **已修（2027-01-01，提交 `0d1ada7`）**：`parseWhen` 原先只挡 1970..9999 之外，
   999999 天落在区间内就放行（算出 4764 年）。现在相对时间有 100 年上限（`SPAN_MAX = 36500d`），
   超了 `--at`/`--since`/`--until`/`--min-gap` 四个入口退 2 并说清范围，`test/core.test.mjs` 与
   `test/cli.test.mjs` 钉住边界（36500d 过、36501d/999999d 拒）和不写盘。

4. ~~**rules 到第 21 条时是退 2 还是静默丢旧**~~ **已修（2027-01-01，提交 `fb12176`）**：上限常数叫 `RULE_LIMIT = 20`
   （`RULE_MAX = 120` 是单条 cost 上限，原文写错了名字）。域层早已由 `test/rules.test.mjs` 钉住「第 21 条拒绝、落盘仍 20 条」；
   本次 `test/cli.test.mjs` 补 CLI 层：20 条后第 21 条 `rule add` 退 2、stderr 含「上限是 20 条」并指路 `supersedes`、
   `rule ls --json` 活条仍 20，满额点名替代一条后活条仍 20。

5. ~~**`context digest --budget 0` 被接受**~~ **已修（2027-01-01，提交 `b6286c5`）**：配置侧 `digest.budget` 有 200 下界，
   命令行只走 `numberOr`（≥0）。现在 CLI 的 `--budget` 直接读 `config.SCHEMA['digest.budget']` 的 `min`/`max`
   （200..100000）并要求整数，超了/非整数/`--dry-run` 都退 2 并说清范围；`0` 不是"什么都不要"（`digest.run` 仍写 trace、
   结欠账），底层 `digest.build` 仍收 0（`test/digest.test.mjs` 钉住纯函数性质），`context sense --budget` 不动。
   `test/cli.test.mjs` 钉住 0/199/100001/200.5 退 2、200 与 100000 通过。

## 二、数据层与账本

6. ~~**`inject.total` 的预算传导没测过**~~ **已修（2027-01-01，提交 `c7dc5d8`）**：`test/host.test.mjs` 加了一条走
   `dsh/index.mjs` 真实 `agent/pre-step` 钩子的端到端用例（`AGENT_MAN_INJECT_TOTAL` / `AGENT_MAN_INJECT_SOUL`
   真配置），一组能撑满总预算的 soul + situation + recall 数据：宽预算时断言三块按 `SLOTS` 次序
   `soul → situation → recall` 出现；总预算刚好装下前两块时断言 `recall` 整块丢并点名；
   只够 soul 时断言 `situation` 与 `recall` 都丢、各自 `! ` 带数值、soul 不动；
   每条都真跑 `cost()` 复核 `cost(text) <= inject.total`。

7. ~~**`audit timeline` 把便条与日程按 `at` 入窗**~~ **已修口径（2027-01-01，提交见 log）**：定死 timeline 是
   "按 `at` 的最近发生线"，不是处境快照——窗口对五类一起生效、便条/日程进线取 intent 折叠的当前活记录；
   §5 的"按 `ttl` / `due` 截断"只约束 `note ls` / `plan ls` / 处境屏。45 天前写、下周到期的日程：
   `plan ls` 看得见，默认 `audit timeline` 看不见，`--all` 才出现。只改 docs/design.md §5/§6、
   docs/decisions.md 并补边界用例，不改运行行为。

8. **`memory/query.mjs` 没把 `clock.dayStart` 传下去**。`store` 侧的 `listShards`/`shardSpan` 已经认
   `{dayStart}`，`memory.events()` 还没有这个入参 → 日界设在 04:00 时，`event list --from 00:30` 查不到当天 01:00 的事件。
   要做：`memory.events(home, {from, to, dayStart})` 透传 + 命令层把 `config.clock.dayStart` 传进来，
   端到端用例写"凌晨 01:00 的事件用 `--from 00:30` 查得到"。

## 三、情绪与灵魂

9. **`countedIn()` 把超额行也算进 `counts`**（`src/affect/stim.mjs`）。注释说"超额的不计"，
   代码把 `{ignored: true}` 的行也数了进去，于是同一天第 4 条刺激之后 `affect why` 的"另有 N 条"会偏大。
   要做：明确 `counts` 是"计入权重的条数"还是"记下来的条数"，按口径改并用一条用例钉住。

10. **`name.md` 算不算一栏**。§13 只列 `identity/soul/dialogue/lore` 四栏，但灵魂目录里可以有 `name.md`，
    它既占注入又不进"四栏全缺"的判定。要做：在 §13 里补一句它的地位（现在实际是"有就读、不参与缺栏判定"）。

11. **情绪有两套屏上实现**：CLI 的 `affectLine`（`src/cli/registry.mjs`）与注入侧的 `affectLine`
    （`src/host/inject.mjs`），字段拼法各写一遍。§14.11 要求"一处真源"。
    要做：把"数值+标签+原因"的拼装提到 `affect` 门面里导出，两个屏幕都调它。

## 四、零件与网关

12. **零件契约的 69/75 只有约定没有用例**。骨架侧 `classify()` 认 69（依赖缺失）与 75（超时），
    yuQue 与 gateway 也真的会退这两个码，但没有一条用例从"零件退 75"一路断言到"骨架记 timeout 而不是 crash"。
    要做：假零件退 75 / 69 各一条，断言 `capture().status` 与 `failures[].why` 的措辞。

13. **gateway 的出站没有 `--describe` 之外的零件能力**：它现在能被发现、能被问一句、能判一条内容，
    但"判完还能不能发"（`authorize`/`send` 那条链）没有做成 CLI 子命令，宿主拿不到。
    要做：等真有第二个宿主要用再开，别为了对称硬造一个接口。

## 五、语雀零件（两条已查清，剩余待办见下）

14. ~~**`lastAt` 的语义**~~ **已查清并修文档（2026-11-24，`agent-man-yuQue` 提交 `acdcdf9`）**：
     `lastAt` 就是「上一次 `sync` 走完的时刻」，空跑（没有一篇要推）也算走了一趟
     （`src/sync.mjs:552/588/595`），哈希没变所以下次进去还是跳过。这不是 bug，是"上次动手"
     而不是"上次真推"；要看内容动没动，看每篇那一行的 `一致` / `内容变了`。README 原来写
     「上次真推上去的时刻」不准确，已改成实现口径。

15. ~~**令牌文件权限错误没验**~~ **已验，行为正确（2026-11-24）**：先纠一个前提——**没有
     `YUQUE_TOKEN_FILE` 这个环境变量**，只有 `YUQUE_TOKEN` 与 `--token-file` 开关（拿那个变量名去试
     会得到「缺语雀令牌」，属正确行为，别误判成 bug）。用 `--token-file` 三种坏输入实测：指到目录
     `EISDIR`、不存在 `ENOENT`、空文件，全部退 69，且 `! ` 那行分开说（「读不到令牌文件「…」（EISDIR）」
     /「是空的：里面要有一行语雀令牌」），不会把"读不动"含糊成"你没配"。`status` 完全不读令牌（离线）。
     README 已补这段。剩下的只是"没有用例钉住这三种 69"——要做时在 `test/config.test.mjs` 里加三条。
