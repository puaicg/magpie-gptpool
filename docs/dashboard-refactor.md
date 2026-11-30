# 账号管理看板重构说明

本次重构把「账号管理看板」从 5 个 tab 收敛为 4 个，并把巡检从「只探不登录」升级为**有边界的智能恢复**。目标有两个：看板更好读，账号资源尽量复用。

## 1. 改前 / 改后

| 维度 | 改前 | 改后 |
| --- | --- | --- |
| 导航 | 总览 / 图片 / 运行 / 日志 / 设置（5 个） | **总览 / 图片资源 / 运行日志 / 设置**（4 个），右侧常驻「+ 导入账号」 |
| 调用趋势 | 每个周期两根并排柱（成功、失败） | 每个周期**一根堆叠柱**：成功在下、失败在上，柱顶标总次数 |
| 失败原因 | Top 5 横向条 | **环形饼图 + 图例**（次数 + 百分比，Top 5 + 其他） |
| 额度与失效 | 「额度统计」与「失效账号分类」两个独立区块 | 合并为一个区块：6 张额度卡 + 账号构成分段条 + 可恢复资源 + 失效 chips |
| 账号操作 | 检测额度 / 刷新授权 / 移除 | **刷新 / 仅查额度 / 移除**；批量栏新增「刷新（授权+额度）」 |
| 运行与日志 | 两个 tab，各有一套表格 | 合并为「运行日志」：上方运行指标，下方一条统一时间轴 + 可展开明细 |
| 巡检 | 只查额度，不登录；固定每轮 2 个 | 按恢复价值排序 + 容量自适应 + 401 重登 + `refresh_token` 续期 + 三振判死 + 系统性熔断 + 24h 慢速复活 |
| 设置 | 巡检塞在「调度策略」里 | 独立「定时巡检」卡片：范围 / 预算 / 覆盖率 / 立即巡检 / 最近结果 |

## 2. 页面结构

### 总览

```
号池总览（全部刷新 / 全部仅查额度 / 同步 Providers / 刷新列表 + 检测代理）
额度与账号健康
├─ 6 张额度卡（当前账号 / 可用 / 限流 / 剩余额度 / 成功 / 失败）
├─ 账号构成分段条（可用 / 限流 / 待检测 / 待处理 / 失效）
├─ 可恢复资源（额度待重置 · 授权待续期 · 判死待复活）
└─ 失效分类 chips（登录失效 / 从未成功 / 三天未成功 / 已标记 / 额度连续失败）
调用趋势（单柱堆叠 + 按日/周/月/年）
失败原因（环形饼图 + 图例）
账号列表（搜索 / 分组 / 排序 / 批量栏 / 行内操作）
```

- 构成条按 `quotaStats` 的真实分类占比画；点失效 chip 仍会按 `deadReason` 全选该类账号。
- 「可恢复资源」把 `limited + needsRenew + deadBreakdown.quota` 直接摆出来，是复用率最直观的数字。
- 趋势柱的 tooltip 会拆成「生图 / 文本」，避免文本全成功、生图全失败的日子看起来一切正常。

### 运行日志

- 上半：6 张运行指标卡、额度预警、活跃账号 Top 20、导入批次。
- 下半：**统一时间轴**，列 = 时间 / 类型 / 账号 / 结果 / 耗时 / 摘要。

| 类型 | 来源 | 结果 |
| --- | --- | --- |
| 图片请求 | `api/requests` 中 `kind=image` | 成功 / 失败 |
| 文本请求 | `api/requests` 中 `kind=text` | 成功 / 失败 |
| 池事件 | `api/logs`（sweep / policy / parked / released） | 完成 / 异常 |
| 清理 | `api/images/cleanup-log` | 完成 / 失败 |
| 生图错误 | `api/image-errors` | 失败 |

- 类型筛选、只看失败都在本地做，不重新请求。
- 实时开关只把请求增量按 `seq` 去重后并入时间轴；池事件 / 清理 / 错误需要点「刷新」，避免每 2 秒打 4 个接口。
- 清理日志与生图错误日志的原表、原清空按钮整体收进 `<details>`，信息不丢。

### 设置

- 图片回复格式 / 自动清理 / 立即清理保持不变。
- 新增独立 **定时巡检** 卡片：
  - 启用、间隔（分钟）、每轮查额度、每轮续期
  - 授权处理：`只查额度` / `额度异常时重登` / `额外续期过期授权`
  - 自动扩容 + 上限、判死复活小时数
  - 覆盖率：待检 N 个 · 每轮 M 个 · 约 X 小时轮完 · 推荐上限
  - 立即巡检 / 应用推荐值 / 保存巡检设置 / 最近一次结果
- 「调度策略」只保留权重、并发、轮转，不再夹带巡检字段。

## 3. 智能恢复层

### 3.1 恢复价值排序

`accountsNeedingQuotaRefresh` 不再按池子顺序取前 N 个，而是先排序：

| 优先级 | 条件 | 理由 |
| --- | --- | --- |
| P0 | 额度 0 且重置时间已过（或未知） | 探测一次就可能立刻归队 |
| P1 | 从未检测 / 额度未知 | 没快照就无法正确加权 |
| P2 | `quotaErrorStreak` 1–2 | 决定「救回」还是「第 3 次判死」 |
| P3 | 快照超过 `staleAfterMinutes` | 防止拿过期额度分活 |
| P4 | `quotaDeadAt` 超过 `deadRetryHours` | 慢速复活，每轮最多 1 个 |

同优先级按 `quotaCheckedAt` 升序，保证公平轮转。

### 3.2 容量自适应

```
eligible = 当前满足 P0–P4 的账号数
required = ceil(eligible × intervalMinutes / staleAfterMinutes)
perRound = autoScale ? clamp(max(limit, required), limit, maxLimit) : limit
etaHours = eligible × intervalMinutes / (perRound × 60)
```

设置页会显示 ETA；`etaHours > staleAfterMinutes/60 × 1.5` 时标红，并给出推荐上限。

### 3.3 授权续期通道

- `authMode=off`：只查额度，不登录。
- `authMode=on_error`：探测遇 401/unauthorized 时同轮重登一次再重查。
- `authMode=refresh`（默认）：额外挑「本地 token 已过期/未知 + 有 `refresh_token`」的号，每轮最多 `authLimit` 个，主动续期后补探额度。

边界：

- 只走 `refresh_token`（一次 HTTPS），`renewAccount(..., { allowPassword: false })`，**绝不跑密码 / TOTP / MFA**。
- 没有 `refresh_token` 的号留在「需续期」，由人工「刷新」处理。
- 续期失败只记 `quotaError`，**不计三振**——账号不是废了，只是需要人工重新授权。
- 这解决了「额度 0 + token 过期」的双锁账号：配额通道跳过它、请求链路又因额度 0 不选它，不主动续期就永久闲置。

### 3.4 三振判死 + 系统性熔断

- 判死条件：同一个错误码连续 **3 次**（`QUOTA_DEAD_STREAK`），且错误可归因于账号（401 / unauthorized / reauth_* / mfa_verify_failed / banned / forbidden）。网络、超时、5xx、`invalid_grant` 不计数。
- 巡检探测时 `countStrike:false`，只记错误码；一轮结束后统一判定，避免「边探边杀」。
- 同一错误码在 30 分钟内涉及 **≥3 个不同账号** → 判为上游系统性故障，本轮不计判死，记 `sweep.guard` 事件。
- 手动刷新仍即时计票（用户主动操作，语义不同）。
- 成功查额度或 429 限流 → 清空 streak 与 `quotaDeadAt`，账号复活。

### 3.5 判死慢速复活

- `deadRetryHours`（默认 24，0=关）：`quotaDeadAt` 超过该时长的号进入 P4，每轮最多 1 个，只探额度不登录。
- 成功 → 自动复活；失败 → 继续等下一个 24h。
- `auth` / `never` / `stale` / `marked` 不走这条通道。

## 4. 两个技术问题的明确回答

### Q1：刷新额度时能否同步刷新授权？能否合并为一个操作？

**能，而且已经合并。**

服务端是同一条链路 `POST /api/accounts/refresh`：

- 不带 `quotaOnly`：先验证 Token，过期就重新登录（密码 + 2FA），再查一次生图额度。
- 带 `quotaOnly`：只查额度。

前端现在提供两个动作：

- **刷新（授权+额度）**：按账号状态智能分流。本地 Token 有效的号只发 `quotaOnly`（省掉一次 `/codex/models` 验证）；过期/未知的号才发完整刷新，真正续期后再查额度。
- **仅查额度**：只发 `quotaOnly`，最低成本。探测中被 401 打回时，`probeAccountImageQuota` 仍会自动重登一次。

差异只在「是否主动做 Token 预验证/续期」；两条路都能救回被上游吊销的 token。

### Q2：定时巡检能否在同一流程里刷新授权？若不能，是否需要单独的刷新授权功能？

**原设计不能，新方案可以，但只走 `refresh_token`。**

- 原设计：巡检只挑 token 仍有效的号，且 `refreshExpiredQuotas` 显式 `reauthenticate: null`，不登录、不触发 MFA。
- 新方案分两层：
  1. 额度探测遇 401 → 同轮重登一次再重查；
  2. 主动续期通道：只对「本地过期 + 有 `refresh_token`」的号，每轮少量，`allowPassword:false`。
- 仍不做：对只有密码的号批量后台登录（会真实触发 MFA、拖慢串行队列、增加风控）。这类号显示「需续期」，由人工「刷新」处理。
- **结论：不需要单独的定时刷新授权功能。** 授权刷新已嵌入巡检的异常升级与主动续期，另有批量手动「刷新（授权+额度）」随时可用。

## 5. 判死与复活规则（最终版）

1. 额度探测遇可归因错误 → 记 `quotaErrorCode`，本轮先不计票。
2. 近 30 分钟同一错误码涉及 ≥3 个不同账号 → 系统性故障，跳过计票。
3. 否则同一错误码连续第 3 次 → 写 `quotaDeadAt`，`deadReason="quota"`，进入「额度连续失败」。
4. 成功查额度 / 429 → 清空 streak 与 `quotaDeadAt`，账号复活。
5. `quotaDeadAt` 超过 `deadRetryHours`（默认 24h）→ 巡检慢速重试，成功即复活。
6. 请求链路的 `AUTH_FAIL_LIMIT=2` 判死逻辑保持不变，避免影响真实出图失败。

## 6. 兼容性

- 旧 `settings.json` 没有新字段时，`normalizeSweep` 会补默认值：`authMode=refresh`、`authLimit=2`、`autoScale=true`、`maxLimit=12`、`deadRetryHours=24`。
- 历史上因额度错误被 2 次判 `auth` 的号不会自动改成 `quota`；成功查一次额度即复活。
- 巡检默认会主动续期「本地过期 + 有 refresh_token」的号，这是本次唯一的行为变化；不想开就把「授权处理」切到「只查额度」。
- 定时器从 `setInterval` 改为 `setTimeout` 链式，避免一轮跑太久时重叠或静默丢轮。

## 7. 验证

- `npm run check`：通过（含 `gui/app.js`、`lib/codex-pool.mjs`、`lib/gui-service.mjs`）。
- `npm test`：**311 个测试全部通过**，包含新增的 `test/sweep-escalation.test.mjs` 和 GUI 手动巡检接口用例：
  - 三振判死 / 换码重置 / 网络错误不计票 / 成功清零
  - `countStrike:false` 只记码不涨 streak；后续计票同码从 1 开始
  - 优先级排序、24h 复活窗口
  - 授权通道只选过期 + refresh_token，且 `allowPassword:false`
  - 覆盖率计算与 `maxLimit` 截断
  - 系统性熔断
  - `POST /api/sweep/run` 鉴权、执行与 `sweepStatus.coverage`
- 视觉核对（本地临时服务 + 无头 Chrome 截图）：
  - 总览：四 tab、6 卡、构成条、可恢复资源、失效 chips、堆叠柱、环形图均正常。
  - 运行日志：6 卡、预警、活跃 Top20、批次、统一日志 6 列、类型筛选、可展开明细均正常。
  - 设置：定时巡检卡片字段、覆盖率、三个按钮对齐正常。

## 8. 涉及文件

- 前端：`gui/dashboard.html`、`gui/app.js`、`gui/style.css`
- 后端：`lib/pool-policy.mjs`、`lib/pool-stats.mjs`、`lib/codex-pool.mjs`、`lib/gui-service.mjs`
- 测试：`test/gui.test.mjs`、`test/selection.test.mjs`、`test/oauth-refresh.test.mjs`、`test/sweep-escalation.test.mjs`（新）
- 文档：`README.md`、本文件
