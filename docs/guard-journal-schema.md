# guard journal（JSONL）条目契约

guard 的审计日志为 JSONL（每行一个 JSON 对象），文件名随运行目录产出（`--out` 下）。本文件是**对外消费契约**：guard 自身只写不读（仓库内唯一逐行解析方是测试）；外部聚合/重放工具以本文为准。

## 脱敏红线（所有条目）

- 不含对话内容、不含任何凭证（key / Authorization / token 值）；
- `errors` 只允许 `{code, status}`，不落上游错误体；
- `path` 不含 query/fragment/userinfo，且抹掉 `sk-` 形态片段与运行期 key（拒绝请求的 `path` 回显同样脱敏后截断）；
- 上游可控字符串限长：`request` 条目的 `modelReq` / `modelResp` / `finishReason` 在进入状态、异常文案与 journal 前先脱敏（运行期 key 与 `sk-` 形态）再截断到 200 字符（防畸形上游把单行撑爆），消费方不得假定其为完整原文。

## 条目类型判别

每行必带 `type` 字段：`request` | `reconcile` | `anomaly` | `fingerprint` | `stat_fingerprint` | `score`。TS 结构定义以 `src/guard/journal.ts` 为准（单一事实源）。

### fingerprint（身份族复核）与 stat_fingerprint（专业统计指纹审计）

两者是不同事件，消费方不要混用：

- `type: "fingerprint"`：`guard --fingerprint-minutes` 周期运行的**身份族自述复核**，只含 `model / families / previousFamilies / refusalRate / samples / drift / message` 与 `kind: "identity_family"`。`drift` 仅在本次与上次模型族集合均非空且完全不相交时为 `warn`；`previousFamilies` 与 `kind` 为增量字段，旧行缺失时 `kind` 按 `identity_family` 解读、`previousFamilies` 视为 `[]`。
- `type: "stat_fingerprint"`：`guard --stat-fingerprint-minutes` 周期运行的**专业统计指纹审计**（默认关闭，需规范化同名参考端点与服务端环境变量 `MODEL_XRAY_REFERENCE_KEY`），字段：`model / referenceModel / status / level / score / verdict / message / metrics`。`verdict` 取探针 `fp_verdict` 原值（`match` / `mixed_routing` / `mismatch` / `inconclusive` / `insufficient` / null）；注意 `mixed_routing` 同时用于 warn 55 与 fail 40，消费方必须结合 `level`/`score` 判严重程度。`inconclusive`（warn 65）表示未定罪但存在异常：整轮中等/强偏差、logprob 单独偏离、主向交互不稳、采样污染（`metrics.fp_behavior_contaminated = 1`），或整轮与主向交互均不显著但存在**半段级强显著偏离**（`metrics.fp_half_strong_any = 1`）；任何 `inconclusive` 都不得当作 `match` 放行。参考端点自身显著漂移导致参考基线不稳时，探针返回 `status: 'insufficient', level: 'warn', score: null`、`verdict: 'insufficient'` 且 `metrics.fp_reference_unstable = 1`（采样污染时污染门优先：`status: 'ok'`、`level: 'warn'`、`score: 65`、`verdict: 'inconclusive'`，但 `metrics.fp_reference_unstable = 1` 仍照常披露）；参考端点自身半段**强显著**漂移（任一分辨率 p ≤0.01 且超额 ≥0.10）同样判参考基线不稳并带 `metrics.fp_ref_self_drift_strong = 1`（不作主端点路由/替换定罪、不计指纹分，但 guard 仍按 `level==='warn'` 发出运维 warn 告警提示参考端点漂移）。`metrics` 为探针指标原样落盘（不含对话正文或凭证）。该事件只供审计/告警，不进入评分卡。
  - 请求量口径：每周期**逻辑请求**（`client.chat` 调用）至多 `2*N + 12`（N 为 `--stat-fingerprint-samples`，默认 64 → ≤140；单侧硬失败/连续失败触发探针提前停止、或 logprob 首题不可用/后续题硬失败提前退出时更少）。主/参考客户端已关闭 HTTP 重试、空正文重试与运行级重试预算（`retries=0, httpRetries=0, retryBudget=0`）：端点接受 `temperature` 时**物理请求**同此上界；若端点以 HTTP 400 拒绝 `temperature`，client 自动去参重发 1 次（保留该机制以便探针识别 `temperature` 剥除污染、避免误判换壳），单次逻辑调用至多 2 个物理请求，故每周期**物理请求硬上界为 `4*N + 24`**（默认 64 → ≤280）。
  - 早停与 `status` 关系：提前停止**不必然** `status: 'insufficient'`。若停止时主/参可用样本仍满足数量下限与解析率 ≥50%，探针仍正常裁决并返回 `status: 'ok'`（可能为 `level: 'pass', score: 100`）；仅当可用样本不足时返回 `status: 'insufficient'`（`level: 'unknown'`，或 logprob 显著偏离时 `level: 'warn'`）。
  - `message` 组成：`探针 headline` + 采样披露后缀。当存在提前停止、`http_failed_* > 0`、`starved_* > 0`、`blank_* > 0` 或 `fp_temp_dropped_* > 0` 时，后缀为 `（样本披露：已提前停止派发、HTTP/请求失败主/参 X/Y 条、…）`（纯计数，不含上游错误体）；无上述异常时后缀为空、`message` 即 `headline` 原文。消费方做聚合判定时优先读 `status/level/score/verdict` 与 `metrics`，不应把 `message` 当枚举值匹配；详细剔除原因与首次错误仅见于一次性 `test --fingerprint` 报告的 `findings`（guard 为避免上游错误体落盘不落 `findings`）。

## reconcile 条目：金额口径契约

```jsonc
{
  "type": "reconcile",
  "spendDelta": 0.13,      // 差值，单位见 deltaUnit
  "rawDelta": 13,          // 未换算、不圆整的原始差值（与读数同单位，必保号 —— 含 -0/极小负值）
  "deltaUnit": "USD",      // 同行 spendDelta 值的单位
  "ratio": 1.3,            // spendDelta / 窗口应缴（verdict 非 skipped 时存在）
  "verdict": "ok" | "warn" | "fail" | "skipped" | "skipped_recharge",
  "message": "…"
}
```

### deltaUnit 取值域与聚合规则（硬约定）

1. **`deltaUnit: "USD"`** —— `spendDelta` 已换算/校准为美元口径，`rawDelta` 是换算前的原始差值。聚合美元账面时**只允许纳入 `deltaUnit === "USD"` 的行**（严格等值比较 `=== 'USD'`）。
2. **`deltaUnit: "<raw 单位字符串>"`** —— 该行 verdict 必为 `skipped`（单位无法换算）；`spendDelta` 原样落 raw 差值、`rawDelta` 与其相同。此类行**禁止**与美元金额相加（会重演单位混算，如 quota 直加 USD 产出天文倍率）。当前取值集合：`total_usage_raw`（OpenAI total_usage 原始透传）、`quota`（one-api/new-api 原始额度，缺换算率）、或站点自报的其他单位字符串（原样透传，取自余额读数 `unit` 字段）。消费方对未知单位按「不可聚合」处理，不要枚举白名单后丢弃。
3. **`rawDelta` 与 `spendDelta` 三角一致**：`deltaUnit === 'USD'` 时 `spendDelta = rawDelta × 换算系数（>0，符号不变）`；否则两者相等。`spendDelta` 展示圆整到 6 位小数，`rawDelta` 恒为原值（不圆整，判充值用的 raw 符号锚定依赖它）。

### 旧数据兼容（无需迁移）

`rawDelta` / `deltaUnit` 是**增量可选**字段，随本轮 raw 透传口径引入；JSONL 无全局 schema 版本号，靠可选字段渐进兼容：

- **旧行（缺失两字段）**：`spendDelta` 恒与余额读数同单位（旧版实现只产美元口径或整体 skip，非美元站一律 skip 不落 spendDelta）。消费方可按 `balanceAfter.unit / balanceBefore.unit` 推导实际单位。
- **新行必带**两字段（`rawDelta` 恒有值或 null）。

### verdict 语义

- `ok` / `warn` / `fail`：实扣倍率分级（gradeRatio：|ratio-1| 同时超绝对 0.05 与相对 0.2 → warn；ratio > 1.5 → fail）。
- `skipped`：证据不足（余额不可得 / 不同源 / 单位口径无法校准 / 窗口无有效 usage / 分母不完整 / 计算越界 / NaN 差值 / 窗口被周期指纹探针直连主端点扣费覆盖——探针不经过 guard 代理，分母不含其用量且跨窗口不对齐，避免虚高误报）。GET/HEAD/OPTIONS 等非按 token 计费请求不计入对账窗口（不抬高 `usageMissing`）；`aborted` 仅表示客户端提前断连，上游响应中途断流记 `errors` 内 `code: "upstream_interrupted"` 且不置 `aborted`（在评分卡可用性维度计入分母并判失败）。
- `skipped_recharge`：窗口内余额上升超过读数最小刻度（`spendDelta < -max(resolution)`），疑充值/退款混入——不出 ratio。

## 变更纪律

新增/变更条目字段必须在本文同步（对外契约）；TS 类型（`src/guard/journal.ts`）与本文一并更新。增量可选字段不需要迁移；破坏性形状变更需在 `type` 或条目内引入显式版本字段。