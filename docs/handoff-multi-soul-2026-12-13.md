# 多灵魂运行改造交接

> 2026-12-13 下班暂停快照。本分支尚未完成，**不要合并 main，也不要把当前状态当作可用的端到端隔离版本**。

## 当前位置

- 仓库：`code/agent-man`
- 工作分支：`feat/multi-soul-runtime`
- 基线：`main` = `fb81160`
- 已完成并推送的核心提交：`22991f8 核心: 增加多灵魂隔离分享与运行控制(让独立主体只能经显式来信交流)`
- 下一提交包含 core 被暂停时留下的 **owner-aware 旧域适配半成品（WIP）**，仅为防止工作丢失而保存；它未经审查，也没有完成既定验收。

## 已完成

1. `docs/design.md` §17 已定义灵魂隔离、显式分享、来信路由与运行状态机。
2. `src/soul/scope.mjs`、`share.mjs` 与 `src/runtime/*` 已实现核心机制。
3. 独立审查进行了三轮，累计六项问题均关闭：同刻 kill/resume、stop 绕过、越权 revoke、originalAt 跨日/跨月定位、stop→pause→continue 绕过、affect 分享时间错误。
4. 已提交核心在第三轮审查时实测：588 tests，587 pass，0 fail，1 Windows skip；`git diff --check` 通过。
5. t8 宿主接线前发现真实阻断：旧 memory/intent/self/affect/digest/recall/context 仍只接受 root `home`；不能简单替换 `scopedHome`，否则配置、claim、schema、self 路径及 default 回退会错位。

## 暂停时的 WIP

修改文件：

- `src/soul/scope.mjs`：新增 `contextOf`、私有数据/affect 路径与分片适配；修正 `readableSelf` 指向 `self/self.md`。
- `src/soul/index.mjs`：导出新适配接口。
- `src/memory/query.mjs`、`rules.mjs`、`self.mjs`、`shape.mjs`、`write.mjs`：开始改为接收 `{ home, owner }` 并使用 scope 路径。

已知注意事项：

- `src/memory/self.mjs` 的 `selfFile(..., {write:true})` 当前直接调用 `privateFile(..., 'self')`，但 `privateFile` 不接受 `self` kind；暂停前 core 最后报告准备改为走 `writableSelf` 并移除无用的 `privateFile` import。**接续时先核实并修正，不要假设已修。**
- WIP 全量测试有 30 项失败：事件/记忆写入位置与旧读取预期不一致、缺 home 错误文案变化等。先恢复旧字符串调用的完全兼容，再推进新 owner 能力；不要通过删除或放宽旧测试来消红。
- WIP 中 `privateDataShards` 对 default 的语义是「同分片名存在时新 scope 覆盖旧分片，其余旧分片补充读取」；需要对照 design §17.8 再确认这是否准确表达「scope 文件存在则不合并旧文件」，并补边界测试。
- 当前改造尚未覆盖 t9 约定的 intent/affect/digest/recall/mind 全域，也没有新增 `test/multi-soul-domains.test.mjs`。
- 暂停时全量测试另跑一次，结果记录在本文件的「暂停验证」；无论如何都不能代替完成后的回归。

## 尚未完成

- t9：owner-aware 旧域核心适配，保持旧字符串 `home` 调用兼容。
- t8：真实 CLI 与 `dsh/index.mjs` 接线。`AGENT_MAN_SOUL` 显式选择 owner；只注入当前 owner、获授权 shared/inbox；kill 后不得唤醒。
- 新 CLI 的 share/mail/inbox/runtime/conversation 入口及行为测试。
- default 只读兼容：不迁移、不复制、不向其他灵魂广播；新私有写入只落 scope。
- 两个灵魂的负向隔离、跨月 recall/digest、旧调用兼容回归。
- OCR delegate 规则审查、全量隐私扫描、最终验收、合并 main。

## 接续顺序

1. 切到 `feat/multi-soul-runtime`，阅读本文件和 `docs/design.md` §17；先跑 `git status -sb`、`git log --oneline -3`。
2. 先修上述 self 写路径问题，再完成 t9 的核心适配；不要通过把 `home` 替换成 `soul/<owner>/private` 绕过核心接口。
3. 新增 `test/multi-soul-domains.test.mjs`，至少覆盖双灵魂隔离、default 回退与写分叉、root 配置/claim/schema/id 唯一、共享不复制、跨日/跨月 recall/digest、旧 home 调用兼容。
4. `node --test test/multi-soul-domains.test.mjs`、`node --test`、`git diff --check` 全绿后，先提交并推送核心适配，再恢复 t8。
5. t8 完成后先保留未提交 diff，执行 `ocr delegate preview` 和 `ocr delegate rule <文件…>`，逐条判真伪；只修属实问题并复审。默认不调 LLM，「LLM 意见未产出」必须列入未覆盖项。
6. 合入 main 前做整支 diff 隐私扫描；全部验收通过才合并，不能带 WIP 直接合并。

## 暂停验证

- 已提交核心 `22991f8`：588 tests / 587 pass / 0 fail / 1 skipped。
- WIP 保存前全量测试：**588 tests / 557 pass / 30 fail / 1 skipped**。失败主要来自旧调用把数据写进 default scope、测试仍读旧根，以及缺 home 的错误文案改变；这证实当前兼容性尚未完成，不是可直接发布的版本。
- 审查：核心已通过第三轮；WIP 未审，CLI/DSH 未接。
- 团队已停止并归档为 `multi-soul-runtime`，没有遗留后台成员继续改文件。
