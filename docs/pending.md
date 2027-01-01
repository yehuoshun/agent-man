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

8. ~~**`memory/query.mjs` 没把 `clock.dayStart` 传下去**~~ **已查清（2027-01-01）：bug 已不存在**。这条写于
   `memory.events()` 还用 `listShards({from,to})` 做分片粗筛的年代；灵魂分域改造后读法改成
   `privateDataShards()` 全量读分片、按 `at` 精筛，日界粗筛整条路径消失——日界 04:00 时
   `event ls --since 00:30` 实测查得到凌晨 01:00 的事件（探针验证）。已补端到端用例钉住
   （分片落前一天、`--since` 跨日界仍查得到）。

## 三、情绪与灵魂

9. ~~**`countedIn()` 把超额行也算进 `counts`**~~ **已查清（2027-01-01）：描述的 bug 已修在先，划掉**。这条写于
   `343a36c`（pending 清单初建），当时的 `countedIn()` 确实把超额行一路数进去、`counts` 也不封顶，
   同一小时第 7 条刺激会把"已计入"报到 8 条。随后的 `20de24d` 两头都修掉了：`countedIn()` 数到上限
   提前返回，`record()` 回 `counts = Math.min(used + 1, AFFECT_STIM_PER_HOUR)`——口径就是
   "计入权重的条数"，且已有用例钉住（`test/affect.test.mjs`「同类刺激超额的那几条不算进 counts」
   断言 `[1,2,3,3,3]` 并与 `snapshot().ignored` 对账；`test/cli.test.mjs`「第 4 次超额」钉住屏上措辞）。
   `affect why` 的"另有 N 条"走重放侧自记的 `ignored`（`state.mjs` 的 `quota` 只数计入的行），不偏大。
   顺带发现一处真分叉（clear 与配额），记为下面第 16 条。

10. ~~**`name.md` 算不算一栏**~~ **已查清（2027-01-01）：地位已由 `840b3d8` 写进 §13，划掉**。这条写于
    pending 初建（`343a36c`），当时 §13 确实只有一句"四栏全缺"加目录列表，没说 `name.md` 的地位；
    随后的"灵魂改成身份卡"（`840b3d8`）把表格补全了——`name` 是一栏（"进注入、计入 soul 槽位"），
    `soul check` 要求 `name / identity.md / soul.md / dialogue.md` 四样齐全（与 `src/soul/card.mjs`
    的 `COLUMNS` 与逐栏报错对齐）。顺带把 §13 里残留的旧措辞"四栏**全缺**才退 2"改成"四栏没齐
    （缺任何一栏都退 2）"，与代码"缺一栏就报错"对上。

11. ~~**情绪有两套屏上实现**~~ **已合一（2027-01-01）**：`affect` 门面的 `label.mjs` 新增 `moodLine(snapshot)`
    （affect 目录已满 5 个文件，不再加新文件；`reasonOf` 本来就住这里），交出 `head / line / withWhy`
    三段——CLI 屏（`src/cli/registry.mjs`）整行印 `withWhy`，注入侧（`src/host/inject.mjs`）取三段
    自己接调制规则、按 80-cost 降级，两屏输出逐字不变（cli.test.mjs / host.test.mjs 原有用例原样全绿），
    三段形状有 `test/affect.test.mjs` 的用例钉住。宿主 `runtime.mjs` 还有一份**裸数字**行
    （`[affect · owner]` 段用，无 mood/原因）：改它等于改注入内容，超出本条的"两套屏"范围，没动——
    要合就先在 design §14.6 定死那一段该长什么样。

16. **`affect clear` 之后同小时配额两侧口径分叉**（`src/affect/stim.mjs` 的 `countedIn()` 对
    `src/affect/state.mjs` `replay()` 的 `quota.clear()`）。重放侧 `clear` 会清空配额——清空后
    同一小时里的刺激重新计入；写侧 `countedIn()` 只按 epoch 小时桶数行、不认 `clear`，于是清空后
    同小时的第 4 条刺激写侧标 `ignored=true`（屏上还说"已计入 3 条"），重放却真把它算进数值。
    design §14 对"clear 是否重置当小时配额"没有规定。要做：先在 design 定死口径（清空重置 or
    配额不随 clear 重置），再让 `countedIn()` 与 `replay()` 取同一个口径，并用一条
    "clear 后同小时第 4 条"的用例钉住。

## 四、零件与网关

12. ~~**零件契约的 69/75 只有约定没有用例**~~ **已补（2027-01-01）**：`test/parts.test.mjs` 新增两条——
    真零件退 75 → `capture().status='timeout'`、退 69 → `'missing'`（都不折成 crash）；以及
    sense 级（真 capture + 假 describe）断言 `failures[].why` 的措辞：75 说「超时（超过 Nms）」、
    69 说「起不来」，进 `failures` 不进 `dropped`。classify 级原本就有一条用例认 64/75/69，
    现在从退出码到屏上话术每一环都有用例钉住。顺带核实：`sense.mjs whyOf` 对 crash（真崩）
    也说「起不来」，与 call.mjs「崩了/没装好」两句话的口径有出入——真崩的零件同样攒冷却、
    去向一致，只是屏上少一句区分，先不改（要改连着 whyOf 的三条调用一起说）。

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
