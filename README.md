# model-xray

**给 LLM 中转站拍 X 光：一条命令，一份报告，真伪立见。**

`model-xray` 是一个开源 CLI，用实证手段检测兼容 OpenAI 协议的 LLM 接入点是否存在**模型真伪 / 掺水**问题（换壳、降智、截断上下文、虚标 token 计数等中转站常见套路）。它不要求你相信任何厂商的话：直接探测端点行为，产出可分享的红绿报告（`.md` 看结论、`.html` 浏览器打开、`.json` 存原始证据）。

[中文](#中文) | [English](#english) | [完整文档（全部参数、边界、案例细节）](docs/README-detailed.md)

---

## 中文

### 一、快速开始

**前提：Node.js ≥ 22**（`node --version` 确认）。

#### 方式 A：Web 控制台（推荐，三步无脑用）

```bash
git clone https://github.com/OpenLlamas/model-xray.git
cd model-xray
npm install
npm run build
npm run ui       # 自动打开 http://127.0.0.1:8620（仅本机）
```

首屏只有 **接口地址、API Key、模型 ID** 三项和一个大按钮 **「一键检测」**（在「模型检测」标签页）：

1. 填 **接口地址**、**API Key**（密码框）、**模型 ID**，点 **「一键检测」**。Key 不用先点「暂存 Key」：提交成功后才从密码框清空并存入本地服务进程内存；若服务端拒收（400 等）会保留你输入的 Key 方便修改。本地服务内存已有 Key 时密码框可留空复用；
2. 想省事可展开默认折叠的 **「一键导入：粘贴 cURL 或配置文本」**：粘贴 cURL（bash/cmd/PowerShell 多行续行均可）、JSON（含 `env`）、`KEY=VALUE`/`export` 或一行「接口地址 Key 模型ID」，点「解析并填入」（或 `Ctrl/Cmd+Enter`）。它只在「模型检测」页解析并填入这三项（剥离 URL 的 query/hash/userinfo 与 `/chat/completions` 等后缀、跳过占位符 Key），**不自动发请求**，成功后清空粘贴原文；它不是网关渠道导入；
3. 想加深检测再展开默认折叠的 **「高级设置」**：勾选站方明确宣称的视觉/工具/推理（Web 默认全不勾，传 `--expect none`，避免误伤）、标称上下文、计费单价与余额对账/公示倍率、参考端点与 `--fingerprint`、质量轮数（1–5，`--deep` 默认 3）、seed/超时/基线/仅预演等；
4. 右上角 **「切换深色 / 切换浅色」** 切换主题：默认浅色，选择记忆在浏览器 `localStorage`（键 `mx-theme`），刷新不闪回浅色。

**结果口径与日志**：运行时「任务实时输出与完整日志」自动展开并流式着色滚动（带中文探针阶段标签、已用时长/当前阶段提示），正常渲染出评分卡后自动收起并滚到结果；报告不可读或任务异常时保持展开。结果区展示大字 **「可信度总分：X」**、红黄绿结论横幅与一句话诚实结论：**只有 `fail` 挂「不通过」徽标、`unknown` 挂「未判定」，pass/warn 只给分数不设「通过」标签**；**异常要点置顶**（FAIL/WARN 徽标 + 探针名 + 结论 + 最多 12 条证据编号），下方才是分项表、默认折叠的计费指标摘要（含「计费与倍率」）、各探针指标明细、全部 findings/notes 及 `.md`/`.html`/`.json`/基线链接。结论优先读报告 JSON 的 `overall`：`fail` 红（exit 1）、`warn` 黄（**命令退出码仍可能是 0**，以分数与异常要点为准）、`pass` 绿；读不到 `overall` 才按退出码兜底。报告落在 `reports/`，文件名 `report-<模型名>-<YYYY-MM-DD_HH-mm-ss>`，三份：`.md`（看这份）、`.html`、`.json`（原始证据）。一整轮通常只花几分钱。Key 只存本地服务进程内存，绝不回显、不落日志，也不进默认折叠的「查看可复制的 CLI 命令」预览（预览不含 `--key`，走环境变量）。

#### 方式 B：命令行（可选）

key 只走环境变量，不进命令行与 shell 历史：

```powershell
# PowerShell
$env:MODEL_XRAY_KEY = 'sk-你的key'
```

```bash
# bash / zsh
export MODEL_XRAY_KEY='sk-你的key'
```

```bash
model-xray test --base-url https://your-relay.example.com/v1 --model gpt-4o --yes
```

（`npm run build` 后可 `npm link` 获得短命令；没有就换成 `node dist/src/cli.js`。退出码：0 完成（未触发不通过）· 1 不通过 · 2 用法错误或未得出结论。）

### 二、能做什么

| 入口 | 用途 | 花费 |
|---|---|---|
| `npm run ui`（Web 控制台） | 首屏三项（接口地址 / Key / 模型）+ 大按钮「一键检测」：浅/深主题切换、一键导入仅解析填表、日志与高级设置折叠、大字总分 + 异常要点置顶评分卡原位渲染 | 只花探针钱（通常几分钱） |
| `model-xray test` | 一次性全维度审计，终端一条命令出报告 | 同上 |
| `model-xray guard` | 本地透明代理，盯你的**真实客户端流量**逐请求打分、滚动对账 | 只转发你自己的流量 |
| `model-xray pricing-watch` | 只读站点公开价表，倍率被偷偷改动即告警 | 零模型消耗、不需要 key |
| `model-xray pricing-scan` | 一次扫描多个站点，横向比价 + 全模型倍率表 | 零模型消耗、不需要 key |

**专抓这些「看不出来」的问题：**

- **换壳 / 掺水**：拿轻量版冒充旗舰（如 `glm-5.3-flash` 顶替 `glm-5.3`）——身份问答 + 行为指纹识破；
- **降智**：固定题集对照参考答案量化首答正确率；
- **静默截断**：标称 128K 实际只吃 32K——在标称深度埋 needle 实测；
- **token 灌水**：自报计数全量等比缩放、常量偏移、输出侧虚增——回归 + 绝对参照比对；
- **偷调倍率**：标价正常、实收偷偷乘系数——公示倍率对照 + guard 余额差值实测；
- **排队拉长**：TTFT p50/p95 采样，识别「排队拉伸」型中转。

**什么时候最有用：**

- **买之前验货**：新中转站 / 新模型先跑一轮，确认不是「旗舰价、轻量版」；
- **用着不对劲时**：答得变笨、长文记不住、账单对不上——跑一轮定位是模型问题还是端点抖动；
- **长期不放心**：`guard` 挂在本地，真实流量逐请求打分，模型一换、倍率一动就告警；
- **选站 / 比价**：`pricing-scan` 一次扫多站做横向比价；`pricing-watch` 长期盯住单个站的公开倍率，偷偷改价就告警。

真实案例：某站拿 `glm-5.3-flash` 冒充 `glm-5.3` 并设 1.5× 倍率，一次检测即被抓——身份 6 个探针全部回显不符 + 实扣倍率 1.5，最终 45 分不通过（计费硬红线封顶）。更多细节见[完整文档](docs/README-detailed.md)。

![案例：换壳 + 1.5 倍率，45/100 不通过（端点地址已打码）](docs/audit-case-glm-5.3-webui.png)

*图中端点主机名仅保留首字母 x 与末位 1，其余已打码。*

### 三、衡量维度标准

总分是 0–100 的加权几何「可信度」，各维度独立取证：

| 维度 | 权重 | 查什么 |
|---|---|---|
| 计费 Billing | 25 | 端点自报 token 的线性 / 一致性 / 输出侧核对 + 价格核对（默认比较「录入价 ÷ 当前公示价」，一致=1×；列表价折扣另列；guard / 余额模式做实测扣费对账） |
| 质量 Quality | 25 | 版本化分层题集（多步算术、代码求值、子串计数、模幂等 7 类），pass@1 首答正确率 + 90% 主问题覆盖门控；默认 12 题一轮，可用 `--quality-samples 1~5`（`--deep` 默认 3 轮）扩样缩窄置信区间 |
| 身份 Identity | 15 | 自我身份问答 + 行为指纹：换标签、换护栏、换变体都逃不过 |
| 上下文 Context | 15 | 按标称深度埋 needle，验证窗口真实、usage 校准可信 |
| Tokenizer 指纹 | 5 | 可选参考端点：7 类固定语料对比输入 token 增量向量，并追加 logprob 首 token 指纹（两轮确认）；识别不同 tokenizer / 模型族；不单独证明身份 |
| 专业统计指纹（opt-in） | 5 | `--fingerprint` 且配置同模型参考端点：随机数 1..100 分布双分辨率 JSD 置换检验（十位桶主判定 + 100 桶细粒度，超额效应量 + Holm 校正）+ 分半有向同期交互检验 + logprob 首 token 分布/ℓ3−ℓ4 间隙；双证据（行为+logprob）或前后半段复现才 fail；路由分裂须有主向正向交互证据（logprob 偏离不单独放行），参考基线自身显著漂移则判 insufficient 披露、不归罪主端点也不扣分 |
| 能力 Capability | 10 | 宣称的 vision / tool / thinking 逐项实测，而不只看宣称 |
| 时延 TTFT | 仅观测 | 流式首字延迟 p50/p95，不计入总分 |

**结果怎么读：**

- 判定 = 退出码：**完成（只给分数）**（0）· **不通过**（1）· **用法错误 / 未得出结论**（2）。不设「可疑」结论档。Web 评分卡优先按报告 `overall` 着色并给大字总分：**只有 `fail` 显示「不通过」徽标、`unknown` 显示「未判定」**，pass/warn 不设「通过」标签；`warn` 有告警信号但**退出码仍可能是 0**，须看分数与置顶异常要点。
- 证据不足的维度标 `N/A` 并排除计分——绝不按 0 分算。
- **不通过仅由两类实锤触发**：计费维度 fail（倍率/计量造假、乱收费）或身份维度 fail（明显换壳：自述族矛盾、基线指纹漂移）。其余情况的结论就是分数本身：「可信度总分 X/100」+ 分项分数。计费 / 能力 / 上下文 / 质量 / tokenizer / 专业统计指纹为 fail 或低于 40 触发**硬红线**（总分封顶 45）；能力被证伪封顶 60——都只压分数。
- **参考差分是可选增强**：配置可信的同模型参考端点后，质量探针会同题集逐样本做首答配对比较；主端点比参考少对 ≥3 题且相对差距 ≥25%、且配对分歧通过 McNemar 精确检验（单侧 p ≤ 0.15）才升级为系统性差分。参考正确率 ≥90%、主端点 <60% 且 p ≤ 0.05 时质量封顶 45，其余系统性差距封顶 70；反向分歧会抬高 p 值、阻假定罪；单题差异只披露。tokenizer 探针另外比较 7 类固定语料的输入 token 增量向量，至少 5 类可比才给出分数；同一探针还会请求 `logprobs`，只比较首个非空白 token 的分布（两轮随机题同向才压分），端点不支持时只披露不扣分；logprob 指纹不依赖语料 usage，即使 tokenizer 语料不足也会尝试。另可选 `--fingerprint` 开启专业统计指纹：同模型参考端点成对采样随机数 1..100 分布（十位桶/100 桶双分辨率 JSD 置换检验 + 超额效应量 + 分族 Holm 校正 + 分半有向同期交互）并复用 logprob 分布/几何间隙；行为显著且 logprob 同步偏离或前后半段独立复现才判 fail，路由分裂 warn/fail 均要求主端点相对参考的正向交互显著（logprob 偏离不单独放行），参考端点自身显著漂移导致参考基线不稳时作 `insufficient` 披露且不扣分；解析率不足不扣分；无参考端点或模型名规范化后不一致直接 exit 2 且零请求。
- **实锤不保留及格分**：定罪维度（fail）的分项分一律封顶 45；计费/身份实锤时可信度总分同样封顶 45——「不通过」结论不得配上及格区分数。任一维度被判 fail（非仅计费/身份）时，总评不得为 pass，至少降为 warn（避免「分项 FAIL 45 + 总评 pass」自相矛盾）。
- **计费默认是「形状体检」**：形状检查全过但没做绝对对账时给 **85 分 + 明确披露**（全量等比缩放、虚高扣费无法靠形状排除）；绝对对账成立才 100 分，有矛盾证据直接 fail。
- **价格下调不扣分**：`--baseline` / 本地价格账本检出显著变化时，只有上调或口径断裂才降档；明确下调视为更划算，只在 findings 披露。
- **0.3× 不是计费倍率**：报告里的「列表价折扣」= 站内公示价 ÷ 原价；「价格核对」才是你录入的价 ÷ 当前官方公示价，两者一致时为 **1×**。
- **重要目标跑 2–3 轮再下结论**：单轮可能受端点瞬时异常（空响应、429/503、网络抖动）干扰；固定 `--seed` 配合 `--baseline` / `--baseline-out` 保证题集可比。

### 四、原理：不信任自称，只相信实测

一句话：**它不读站方的宣传页，而是像真实用户一样向端点发请求，用行为差异和账目差额定论。**

| 维度 | 实测方法（简化） |
|---|---|
| 身份 | 问「你是谁 / 什么版本」+ 多轮行为指纹；自述的模型、族系、变体后缀与请求名对不上即报警——专抓换壳、轻量版冒充、换护栏。配置参考端点后，质量与 tokenizer（含 logprob 首 token 指纹）差分也作为身份旁证；同一模型名的回显稳定多簇、明确非推理模型返回实质推理内容、response id 达到复用阈值时会给出保守 warn（不额外扣分，只阻止 pass）；`responseId` / `systemFingerprint` / 白名单响应头只作协议元数据旁证，不单独定罪。 |
| 质量 | 跑一套版本化程序化题集，用 pass@1 首答正确率对照参考答案；复采样只作证据，pass 门槛允许 12 题中错 1 题，避免一次偶发失手就剥夺通过。每轮 12 道主题 + 3 道控制题，`--quality-samples`（或 `--deep` 默认 3 轮）可扩样，报告附 95% 置信区间与证据强度（low / medium / high）。配置可信的同模型参考端点后，逐样本做首答配对 + McNemar 显著性检验，只有统计显著的系统性差分才降档。 |
| Tokenizer 指纹 | 可选参考端点：7 类固定语料分别请求主/参考端点，比较输入 token 增量向量；至少 5 类可比才评分，多类别一致偏离才判 tokenizer / 模型族差异。 |
| 专业统计指纹 | 可选参考端点 + `--fingerprint`：每侧 N 次（默认 64，`--fingerprint-samples` 20–400）成对并发随机数 1..100 采样（同 seed 预生成 8 位**纯大写字母**配对 tag，主/参考同 prompt，防中转响应缓存且模型回显 tag 也不会引入数字污染），用十位桶（主判定，避免 N=64 时 100 桶稀疏噪声）与 100 桶（同桶内数字偏好）双分辨率分布 JSD 做置换检验，以扣除置换零分布中位数的超额 JSD 作效应量（扣除有限样本噪声基线，非与样本量完全无关）；分半仅在目标 N≥40、实际完成配对 ≥40 且四个半段各 ≥6 个可用样本时启用，此时两种分辨率各自成族对 `[整体、前半、后半、主向正向交互]` 做 4 项 Holm（不满足分半条件时不做分半判定，改为对合并的 `[十位桶整体、100 桶整体]` 2 项同族做 Holm）。交互按**有符号方向**归责：`interactionFlag` 要求 `Δ>0`、有符号超额 `jsdDelta - nullMedianDelta ≥ 0.05` 且正向单侧 p_adj ≤0.05（只归责主端点相对参考的额外时间变化）。行为显著且 logprob 同步偏离或前后半段独立复现 → fail 30；仅当同一分辨率下同时满足半段不对称与主向交互显著（`splitRouting` 为十位桶或 100 桶同分辨率合取，跨分辨率不拼接，`!referenceUnstable`）才判路由分裂——logprob 同步偏离升级为 fail 40，否则 warn 55（`fp_verdict` 同为 `'mixed_routing'`，严重程度由 `level`/`score` 区分）；单维度偏离或主向交互显著但未满足半段不对称 → warn 65（`fp_unstable=1` 表示主端点变化显著大于参考）。若参考端点自身两半段分布差异显著且相对主端点的负向交互也显著（`fp_reference_unstable=1`），说明参考基线自身漂移，返回 `status='insufficient', level='warn', score=null`（warn 披露参考漂移，不作主端点 split/fail、不计指纹分；采样污染时污染门优先，改为 `fp_verdict='inconclusive'` warn 65 并仍带 `fp_reference_unstable=1` 披露）；`temperature` 被剥除或退化为单一取值按采样污染只 warn；推理截断/空正文/HTTP 请求失败剔除（401/402/403/404 或配额耗尽首次即停、单侧连续失败达阈值即停止派发并披露失败数与首次错误），解析率不足 insufficient 不扣分。 |
| 上下文 | 在标称窗口的深处埋「针」并要求原样找回；同时核对端点自报的 `prompt_tokens` 与实际发送量，防止「号称 128K、实际 32K」。 |
| 计费 | 对端点自报 token 计数做线性回归与硬矛盾检查（非空正文报 0、total 对不上等）；默认核对「录入价 ÷ 当前公示价」（一致=1×），列表价折扣只披露；余额/guard 模式下再用「实际扣费 ÷（录入价 × 自报 usage）」实测真实倍率。 |
| 能力 | 宣称支持视觉 / 工具调用 / 推理，就真的发对应请求逐项验收，不看参数表。 |
| 时延 | 流式首字延迟采样 p50 / p95，只作观测，不参与评分。 |

所有阈值、题库、needle 都带版本号，报告可复现；证据不足就标 `N/A`，绝不按 0 分算；每条结论都能顺着 `evidenceIds` 回查原始请求 / 响应。

### 五、进阶用法

知道站方什么就补什么，不知道的项自动跳过：

| 你知道 | 加上 |
|---|---|
| 标称上下文窗口 | `--claimed-context 128000`（启用 needle 实测） |
| 宣称能力 | `--expect vision,tool,thinking`（CLI 默认 `vision,tool`，都没宣称用 `none`；**Web「高级设置」默认全不勾 = `none`**） |
| 标称价格（每百万 tokens） | `--price-input 0.2 --price-output 0.7`（启用计费探针） |
| 你所在分组的公示倍率 | `--expect-model-ratio 1.5 --expect-completion-ratio 4`（偏差 > 5% 判计费失败） |
| 站点没有 `/api/pricing` | `--declared-price-page /pricing`（同源价格页，仅 warn 参照） |
| 有可信的同模型参考端点 | `--reference-base-url <url> --reference-api-key <key> [--reference-model <model>]`（启用质量差分与 tokenizer/logprob 指纹；CLI 与 WebUI 均可用，WebUI 的参考 key 只走服务端环境变量 `MODEL_XRAY_REFERENCE_KEY`，不进入页面/命令串） |
| 专业统计指纹（抓换权重/混合路由） | `--fingerprint [--fingerprint-samples 64]`（需同模型参考端点；CLI 与 WebUI 均可用；默认 64 样本/侧，范围 20–400） |
| 想先看请求量和花费 | `--dry-run`（不发任何请求） |
| 想让质量结论更稳 | `--quality-samples 3`（Web 控制台也提供同一表单项；`--deep` 默认 3 轮） |

```powershell
$env:MODEL_XRAY_REFERENCE_KEY = 'sk-reference-key'
model-xray test --base-url https://your-relay.example.com/v1 --model gpt-4o --yes `
  --reference-base-url https://api.openai.com/v1 --reference-model gpt-4o
```

参考模型默认与主模型相同；完整参考配置会把基准从 63 calls / 240600 input tokens 增加到 89 calls / 252600 input tokens（+26 calls；基准为默认 `--expect vision,tool`，`--expect none` 时是 58/84）。logprob 指纹另计：端点不支持时 +2 calls（91，`--expect none` 为 86）；支持且首轮一致时 +12（101/96）；首轮可疑并复测时最多 +24（113/108）。`--dry-run` 的预估计入 logprob 最坏情形 +24，因此显示 113 而非 89。logprob 只在主/参考模型规范化后完全同名时启用；日期钉版不同会跳过（避免拿不同快照当同模型）。`--fingerprint` 同样要求规范化后同名（仅允许 `openai/` 前缀、大小写、分隔符差异；`gpt-4o-2024-08-06` 这类日期钉版视为不同快照，CLI 直接 exit 2 零请求）。`--fingerprint` 另计：默认 64 样本/侧时 +140 calls（2×64 随机数配对 + 12 logprob 最坏），`--dry-run` 预估同步增加（`--expect none` 时参考配置 108 → 248 calls）；`--fingerprint-samples` 仅可缩小/扩大随机数配对部分。参考端点与密钥仅用于对照请求；WebUI 默认折叠的「高级设置」里已提供参考端点 / 参考模型 / 专业统计指纹 / 样本数字段，参考 key 不进页面与命令串，须在启动控制台的终端设置 `MODEL_XRAY_REFERENCE_KEY` 由服务端继承注入。

**复测 / 抓偷换**：保留首轮生成的 `reports/baseline-<模型名>-<时间>.json`，复测时加 `--baseline <该文件>` 对比指纹。

**常驻盯真实流量（`guard`，仅 CLI）**：

```powershell
$env:MODEL_XRAY_KEY = 'sk-你的key'
model-xray guard --base-url https://your-relay.example.com/v1 --price-input 0.2 --price-output 0.7 --reconcile-minutes 15
# 然后把客户端 base-url 指向 http://127.0.0.1:8621/v1，客户端 key 设为与 MODEL_XRAY_KEY 完全相同
```

`guard --fingerprint-minutes` 是**身份族复核**（模型自述家族集合完全不相交才告警），不是统计分布指纹。需要周期统计指纹审计时显式加 `--stat-fingerprint-minutes 60`（默认关闭；需同模型 `--reference-base-url` 与服务端环境变量 `MODEL_XRAY_REFERENCE_KEY`）：每周期逻辑请求 ≤ `2*N + 12`（默认 N=64 → ≤140 次，两侧真实计费，提前停止更少）；HTTP 重试已关闭，端点接受 `temperature` 时物理请求同此上界，若返回 400 拒绝 `temperature` 触发去参重发则物理上界为 `4*N + 24`（默认 ≤280）。结果只写 journal 与 stderr/摘要告警（采样失败/早停计数随 `message` 披露），不进评分卡、不自动拒绝或切换。

**免费盯倍率 / 横向比价（零模型消耗、不需要 key）**：

```bash
model-xray pricing-watch --base-url https://your-relay.example.com/v1 --once
model-xray pricing-scan --base-url https://relay-a.example.com/v1 --base-url https://relay-b.example.com/v1
```

一句话区别：`pricing-watch` 盯**单个站点**的公开价表（默认每小时一次，`--once` 只查一次），和本地价格账本里的上一份快照对比，倍率漂移 > 5% 或计费口径变更就告警；`pricing-scan` 一次扫**多个站点**做横向比价。

`pricing-scan --json` 输出全模型表与每个端点的探测轨迹；站点不公示 `quota_per_unit` 时 `quotaPerUnit=null`、`quotaPerUnitSynthetic=true`，可用 `--quota-per-usd` 提供真实换算率。

#### 常见问题

| 现象 | 处理 |
|---|---|
| `exit 2` 或提示成本确认 | 加 `--yes`（脚本 / CI / 非交互终端必需） |
| 成本维度 `N/A` / `skipped` | 站点没有可读的价表 / 余额接口，或没给 `--price-*`——降级为 token 形状体检，属正常 |
| 能力项 fail 但站方没宣称 | 只把真正宣称的能力放进 `--expect`（默认 `vision,tool`） |
| 多个维度「未判定」且提示端点 / 网关拒绝 | 端点当时过载 / 限流，请求没进推理；错峰重测，不是模型问题 |
| guard：客户端 401 / 端口占用 | 客户端 key 必须与 `MODEL_XRAY_KEY` 完全一致；端口冲突用 `--port 8622` |

#### 边界（必须知道）

- **录入价必须与比较对象同单位**：默认价格核对只做「录入价 ÷ 当前公示价」的同单位比值，不换算币种；guard / 余额对账时录入价要与余额折算后的单位一致（通常是 USD，quota 由站点公示的 `quota_per_unit` 自动折算）。
- **对账窗口内别并发**：同一 key 的其他请求会抬高扣费差值，使倍率偏高。
- **充值会让窗口作废**：两次余额读数之间充值，Δ<0 直接判无效。
- **阈值是版本化启发式初值**，报告跨版本仍可比；基线只含聚合指纹，不含 key / 提示词 / 余额。
- **端点 URL 不带 query/fragment/userinfo**：`--base-url` / `--reference-base-url` 必须是 http(s)，且不得带 query、fragment 或 userinfo（`test`、`guard`、Web 控制台同口径，exit 2 / 400 且零请求）；凭证一律走 `--key` / 环境变量，回显一律脱敏。

### 六、原则

- 不做排行榜、没有「自营站点」立场——公信力来自任何人跑同一条命令复测；
- 证据优先：每条结论都链到原始请求 / 响应证据；
- 题集版本化：题库与 needle 带版本号，报告可复现。

**状态**：v0.3.0，`test` / `guard` 可用；Web 控制台含「模型检测」「检测报告」两页（浅色默认、可切深色；API 聚合网关本版暂未上线）。尚未发布 npm，从源码运行。

---

## English

**X-ray your LLM endpoints. One command, one report.**

`model-xray` is an open CLI that empirically audits OpenAI-compatible LLM endpoints for **fake or watered-down models** — relabeled models, dumbed-down answers, silently shortened context, padded token counts, and other common relay tricks. It never asks you to trust any vendor: it probes the endpoint's behavior directly and produces a shareable red/green report (`.md` to read, `.html` for the browser, `.json` as raw evidence).

### 1. Quick start

Requires **Node.js ≥ 22**.

**Web console (recommended, 3 steps):**

```bash
git clone https://github.com/OpenLlamas/model-xray.git
cd model-xray
npm install
npm run build
npm run ui       # opens http://127.0.0.1:8620 (loopback only)
```

In the **模型检测 (Model detection)** tab, the first screen has only **Base URL, API Key, Model ID** and one big **一键检测 (Run check)** button:

1. Fill those three fields and click **一键检测**. You do not need to click **暂存 Key** first: a typed key is sent with the run and cleared from the password box only after the server accepts it (kept in local server memory only; a rejected request such as HTTP 400 leaves it in the box). If server memory already has a key, you can leave the box empty.
2. Optional **一键导入：粘贴 cURL 或配置文本** (collapsed by default): paste cURL (bash/cmd/PowerShell multiline), JSON (incl. `env`), `KEY=VALUE`/`export`, or one line `base-url key model` and click **解析并填入** (or `Ctrl/Cmd+Enter`). It **only parses and fills those three fields on the Model detection tab** (strips URL query/hash/userinfo and `/chat/completions`-style suffixes, skips placeholder keys), **never auto-sends requests**, and clears the pasted text after filling. It is not a gateway-channel import.
3. Expand collapsed **高级设置 (Advanced settings)** only for deeper probes: tick capabilities the station actually claims (Web defaults to all three unchecked = `--expect none`), claimed context (context needle test runs only when filled), prices + balance reconciliation / public ratios, reference endpoint + `--fingerprint`, quality rounds (1–5; `--deep` defaults to 3), seed / timeout / baseline / dry-run.
4. Top-right **切换深色 / 切换浅色** switches between the default **light** and **dark** theme, persisted in `localStorage` (`mx-theme`) and restored before paint.

**Logs and result caliber:** the collapsed live-log panel auto-opens during the run with colored, phase-tagged streaming lines and elapsed/phase status; once a scorecard renders it collapses and scrolls to the result (stays open on abnormal termination or unreadable report data). Results show a large **可信度总分：X**, a red/yellow/green banner, and a one-line verdict: **only `fail` gets a「不通过」badge and `unknown` gets「未判定」— `pass`/`warn` never show a "pass" label**. **Top anomalies are pinned first** (FAIL/WARN badge + probe + message + up to 12 evidence ids), above the dimension table and collapsed billing summary (计费与倍率), per-probe metric tables, all findings/notes, and `.md`/`.html`/`.json`/baseline links. Banner state reads the report JSON's `overall` first: `fail` red (exit 1), `warn` yellow (**CLI exit code can still be 0** — trust the score and anomaly list), `pass` green; exit code is only the fallback when `overall` is unavailable. Reports are written to `reports/` as `report-<model>-<YYYY-MM-DD_HH-mm-ss>.{md,html,json}`. A full run typically costs a cent or two. The key stays in the local server process only — never echoed, never logged, never placed in the collapsed CLI command preview (which uses environment variables, no `--key`).

**CLI (optional):**

```powershell
$env:MODEL_XRAY_KEY = 'sk-your-key'   # PowerShell
```

```bash
export MODEL_XRAY_KEY='sk-your-key'    # bash / zsh
model-xray test --base-url https://your-relay.example.com/v1 --model gpt-4o --yes
```

(`npm link` after `npm run build` gives the short command; otherwise use `node dist/src/cli.js`. Exit codes: 0 completed without fail (pass or warn — warn can still exit 0) · 1 fail · 2 usage error or inconclusive.)

### 2. What it does

| Entry point | Purpose | Cost |
|---|---|---|
| `npm run ui` (web console) | Three-field hero (Base URL / Key / Model ID) + big「一键检测」button: light/dark theme toggle, fill-only cURL paste import, collapsed advanced settings/logs/CLI preview, large-total scorecard with top-pinned anomalies and report links | Only the probe run (typically cents) |
| `model-xray test` | One-shot full audit from the terminal | same |
| `model-xray guard` | Local transparent proxy scoring your real client traffic per request | your own traffic only |
| `model-xray pricing-watch` | Public rate-table watcher — alerts on silent markup changes | free, no key |
| `model-xray pricing-scan` | Multi-site price comparison in one run | free, no key |

What it catches: swapped models (e.g. `glm-5.3-flash` standing in for `glm-5.3`), dumbed-down answers, silent context truncation, token inflation, hidden rate multipliers, and queue-stretched TTFT.

**When it's most useful:** vetting a new relay or model before buying; diagnosing a sudden quality drop, shortened context, or suspicious bill; running `guard` on real traffic to catch a silent swap or markup; comparing many stations with `pricing-scan`, or watching one station's public rates over time with `pricing-watch` (both free).

### 3. How it's measured

The score is a weighted geometric credibility total (0–100); every dimension is verified independently:

| Dimension | Weight | Verifies |
|---|---|---|
| Billing | 25 | endpoint-reported token shape (linearity / consistency / output side) + rate comparison (default: price ratio from public vs list price; guard / balance mode: measured spend delta) |
| Quality | 25 | versioned layered question bank (7 deterministic categories including multi-step arithmetic, code evaluation, substring counting, and modular exponentiation), pass@1 accuracy + 90% main-question coverage gate; default round is 12 main + 3 control questions, expandable to 5 rounds via `--quality-samples` (`--deep` defaults to 3) to tighten the confidence interval |
| Identity | 15 | self-ID questions + behavioral fingerprints, corroborated by quality/tokenizer (including logprob first-token) differentials. Stable multi-cluster model echoes, substantive reasoning from a known non-reasoning model, and response-id reuse across requests raise conservative warnings (no extra score deduction; they only block a `pass`). `responseId` / `systemFingerprint` / allowlisted headers never convict alone |
| Context | 15 | needle test at claimed depth; usage-calibration cross-check |
| Tokenizer | 5 | optional reference endpoint: compares input-token increments across 7 fixed corpora; at least 5 comparable corpora are required |
| Statistical fingerprint (opt-in) | 5 | `--fingerprint` with a same-model reference endpoint: random 1..100 dual-resolution (decile + 100-bin) JSD permutation tests (excess over null median + per-family Holm) with letters-only tags against relay caching and tag-echo digit contamination + signed-directional split-half interaction + logprob top-k/ℓ3−ℓ4 gap; fails on dual evidence or replicated halves, and routing split (warn 55 / fail 40 `mixed_routing`, distinguished by `level`) additionally requires significant positive main-vs-reference interaction (logprob divergence alone never triggers split); reference drift exceeding main's drift (`fp_reference_unstable`) or a strong reference self-drift (`fp_ref_self_drift_strong`) returns unscored `insufficient` with a warn finding instead of blaming main (with contaminated behavior samples the contamination gate wins: `inconclusive` warn 65 with `fp_reference_unstable` still disclosed); a half-level strong deviation with clean overall/interaction (`fp_half_strong_any`) is `inconclusive` at warn 65, never a silent `match` |
| Capability | 10 | advertised vision / tool / thinking actually exercised |
| TTFT | observation only | streaming first-token latency p50/p95, never scored |

**How to read the result:**

- Verdict / CLI exit code: **completed, score-only** (0) · **fail** (1) · **usage error / inconclusive** (2). There is no middle suspicious verdict. The **web scorecard** prefers report `overall` for its banner and shows a large `可信度总分：X`: **only `fail` gets a「不通过」badge and `unknown` gets「未判定」** (`pass`/`warn` get no "pass" label); `warn` findings carry no fail-level conviction and **the command exit code can still be 0** — read the score and pinned anomalies.
- Dimensions without sufficient evidence are marked `N/A` and excluded — never counted as 0.
- Overall **fail** is triggered only by a billing- or identity-dimension `fail`; every other dimension affects the score, and any dimension at `fail` keeps the overall verdict out of `pass` (it degrades to `warn`). Billing / capability / context / quality / tokenizer / fingerprint at fail or below 40 hits a hard red line (total capped at 45); falsified capability caps at 60.
- **Billing is shape-only by default:** all shape checks passing without absolute reconciliation passes at **85 with explicit disclosure** (uniform rescaling and inflated charges cannot be excluded by shape alone); absolute reconciliation passing raises it to 100.
- **Price cuts are not penalized:** when `--baseline` or the local price ledger detects a significant change, only an increase or a basis break lowers the score; an explicit decrease is disclosed as cheaper and does not cap the score.
- **Run 2–3 times before concluding.** Transient endpoint anomalies (empty bodies, 429/503, network hiccups) skew single runs; fix `--seed` and pair `--baseline` / `--baseline-out` to keep the probeset comparable.

### 4. How it works: evidence, not claims

In one sentence: **it behaves like a real user and measures differences — in behavior and in money — instead of reading the vendor's marketing page.**

| Dimension | Probe (simplified) |
|---|---|
| Identity | Asks "who are you / which version" plus behavioral fingerprints; a self-reported model, family, or variant suffix that doesn't match the requested id raises an alert — catches relabeling, lighter siblings, guardrail swaps. Reference differentials and response metadata are corroborating evidence only. |
| Quality | Runs a versioned programmatic question bank and scores pass@1 against reference answers; each round has 12 main + 3 control questions, with a 90% main-question coverage gate. `--quality-samples` (or `--deep` defaulting to 3 rounds) aggregates rounds with a reported 95% CI plus an evidence-strength label. With a trusted same-model reference endpoint it pairs first answers per sample and gates the systematic verdict on an exact McNemar test. The resample is evidence only; the pass threshold tolerates one miss in 12, so one unlucky first answer does not by itself block a pass. |
| Tokenizer | Sends 7 fixed corpora to the main and reference endpoints and compares input-token increment vectors (at least 5 comparable corpora required), then requests `logprobs` and compares only the first non-whitespace token distribution across two independent randomized rounds. Consistent deviation indicates a tokenizer / model-family mismatch; unsupported `logprobs` is disclosed but never penalized. |
| Statistical fingerprint | With `--fingerprint` and a canonical-name-matching reference endpoint (prefix/case/separator variants allowed; different date-pinned snapshots like `gpt-4o-2024-08-06` exit 2 with zero requests): paired concurrent random-number (1..100) sampling per side (default 64, `--fingerprint-samples` 20–400; decile bins for primary judgment + 100-bin fine resolution, excess over permutation-null median with Holm on `[overall, half1, half2, positive main-direction interaction]` per resolution when N≥40), and logprob first-token top-k JSD / ℓ3−ℓ4 gap drift. Each request carries a per-pair **8-letter uppercase** tag pre-generated from `--seed` (identical within a pair, distinct across pairs) so relay response caches cannot collapse samples and echoed tags cannot inject digits. Interaction attribution is signed: only `jsdDelta > 0` with signed excess ≥0.05 and one-sided Holm p_adj ≤0.05 counts as main-side change. Behavior strong deviation fails (score 30) only with logprob corroboration or replicated halves; `splitRouting` (asymmetric halves + significant positive interaction, reference baseline stable) warns 55 or fails 40 when logprob also diverges (`fp_verdict: 'mixed_routing'` for both — read `level`/`score` for severity). When reference halves themselves drift significantly more than main (`fp_reference_unstable: 1`), the probe reports `status: 'insufficient'`, `level: 'warn'`, `score: null` (warn finding, no main blame, no fingerprint score deducted; with contaminated behavior samples the contamination gate wins instead — `fp_verdict: 'inconclusive'` at warn 65 with `fp_reference_unstable: 1` still disclosed); a **strong** reference self-drift (either resolution: reference split-half p ≤0.01 with excess ≥0.10) marks the baseline unstable the same way (`fp_ref_self_drift_strong: 1`, reference's own half p/excess disclosed). When overall and main-direction interaction stay clean but some half is strongly deviant (half p_adj ≤0.01 with excess ≥0.10, `fp_half_strong_any: 1`), the verdict is `inconclusive` at warn 65 instead of `match` — a half-level deviation is never silently passed. An `insufficient` fingerprint stays out of the geometric-mean weight denominator but still counts in the coverage denominator (coverage below 60% withholds the total). Temperature-dropped or single-value-degenerate samples warn without behavior conviction; truncated/blank responses are excluded and insufficient parse rate stays unscored. |
| Context | Hides a needle at the claimed depth and asks for it back; cross-checks endpoint-reported `prompt_tokens` against what was actually sent — catches "claims 128K, serves 32K". |
| Billing | Runs a within-run linearity regression and hard-contradiction checks on self-reported tokens; by default compares public vs list price for a price ratio, and in balance/guard mode measures the real multiplier as spend ÷ (claimed price × reported usage). |
| Capability | Actually exercises advertised vision / tool calling / thinking instead of reading the spec sheet. |
| Latency | Samples streaming first-token latency (p50 / p95); observation only, never scored. |

Thresholds, question banks, and needles are versioned so reports stay reproducible; insufficient evidence is marked `N/A` and never scored as 0; every finding traces back to raw request/response evidence via `evidenceIds`.

### 5. Advanced usage

Know the station's claims? Add `--claimed-context 128000`, `--expect vision,tool,thinking`, `--price-input 0.2 --price-output 0.7`, `--expect-model-ratio 1.5 --expect-completion-ratio 4`, `--declared-price-page /pricing`; preview with `--dry-run`. In the Web console these all sit inside the collapsed **高级设置 (Advanced settings)** panel (capabilities default to unchecked = `--expect none`, context needle runs only when claimed context is filled).

**Reference-endpoint differential (CLI and WebUI):** if you have a trusted endpoint for the same model, add `--reference-base-url`, `--reference-api-key` (or `MODEL_XRAY_REFERENCE_KEY`), and optionally `--reference-model` (defaults to the audited model). This enables first-answer quality pairing, the tokenizer fingerprint, and the logprob first-token fingerprint. A fully configured reference run increases the baseline plan (default `--expect vision,tool`) from 63 calls / 240,600 input tokens to 89 calls / 252,600 input tokens (`--expect none`: 58 → 84); the quality-pairing portion scales with the question-bank rounds (12 calls + 12,000 input tokens per round), and the tokenizer side stays at 14 calls. The logprob fingerprint adds 2 calls when unsupported (91 total), 12 when supported and consistent (101 total), and up to 24 when a second confirmation round is needed (113 total); `--dry-run` counts that worst case, so it prints 113 rather than the 89-call tokenizer/quality base. Logprob runs only when the main and reference model names canonicalize to the same value, so different date-pinned snapshots are skipped and do not add the 24-call worst case to the estimate. `--deep` also raises the quality bank to 3 rounds (15 calls + up to 12 resample calls per round). `--fingerprint` is opt-in and adds `2×N + 12` calls (default N=64 → +140; with `--expect none`, a reference run goes from 108 to 248 calls, matching `--dry-run`); it requires a same-model reference endpoint and otherwise exits 2 with zero requests. WebUI's collapsed **Advanced settings** panel exposes reference base URL / model, statistical fingerprint, and sample-count fields; the reference key is never entered or embedded in the page or command string — set `MODEL_XRAY_REFERENCE_KEY` in the console server's environment so it is inherited by the child process.

```powershell
$env:MODEL_XRAY_REFERENCE_KEY = 'sk-reference-key'
model-xray test --base-url https://your-relay.example.com/v1 --model gpt-4o --yes `
  --reference-base-url https://api.openai.com/v1 --reference-model gpt-4o
```

**Re-audit / catch a silent swap:** keep the `baseline-<model>-<timestamp>.json` from the first run and pass `--baseline reports/baseline-....json`.

**Always-on monitoring (`guard`, CLI-only):**

```powershell
$env:MODEL_XRAY_KEY = 'sk-your-key'
model-xray guard --base-url https://your-relay.example.com/v1 --price-input 0.2 --price-output 0.7 --reconcile-minutes 15
# point your client at http://127.0.0.1:8621/v1 with the SAME key
```

`guard --fingerprint-minutes` is an **identity-family self-report recheck** (model family sets, warns only when fully disjoint), not a statistical distribution fingerprint. For periodic statistical fingerprint auditing, opt in with `--stat-fingerprint-minutes 60` (off by default; requires a same-model `--reference-base-url` and server env `MODEL_XRAY_REFERENCE_KEY`): each cycle sends at most `2*N + 12` logical requests (default N=64 → ≤140 billed calls, fewer on early stop). HTTP retries are disabled, so physical requests equal logical requests when the endpoint accepts `temperature`; if a 400 rejects `temperature` and triggers one temperature-drop resend, physical requests are bounded by `4*N + 24` (default ≤280). It writes journal + stderr/summary alerts only (failure/early-stop counts are appended to `message`) — no scoreboard effect, no automatic blocking or switching.

**Free rate watch / cross-site scan (no key, no model spend):**

```bash
model-xray pricing-watch --base-url https://your-relay.example.com/v1 --once
model-xray pricing-scan --base-url https://relay-a.example.com/v1 --base-url https://relay-b.example.com/v1
```

In short: `pricing-watch` tracks **one** station's public rate table over time (hourly by default; `--once` for a single check) and alerts on > 5% drift or a billing-basis change; `pricing-scan` compares **many** stations in one run.

`pricing-scan --json` returns every model plus the per-endpoint probe trail. When a site does not publish `quota_per_unit`, `quotaPerUnit` is `null` and `quotaPerUnitSynthetic` is `true`; pass `--quota-per-usd` to supply the real rate.

**Troubleshooting & boundaries:**

- `exit 2` or a cost confirmation → add `--yes`.
- Cost dimension `N/A` → no readable price/balance endpoint or no `--price-*` given; degrades to token-shape checks.
- Several dimensions undetermined mentioning endpoint/gateway rejection → the endpoint was overloaded; re-run later — not a model problem.
- Use the **same unit** as the balance reading; never convert prices between currencies (the check is a ratio).
- Keep the audited key idle during a reconciliation window; a recharge between balance reads voids the window.
- Thresholds are versioned heuristic initial values; baselines hold aggregate fingerprints only (no keys, prompts, or balances).
- Endpoint URLs carry no query/fragment/userinfo: `--base-url` / `--reference-base-url` must be `http(s)` without query, fragment, or userinfo (`test`, `guard`, and the web console all reject them with exit 2 / HTTP 400 and zero requests); credentials go through `--key` / env only, and every echo is redacted.

### 6. Principles

- No leaderboard and no "our own station" to favor — credibility comes from anyone re-running the same command.
- Evidence over verdicts: every finding links the raw request/response evidence.
- Versioned test sets: question banks and needles carry versions so reports stay reproducible.

**Status**: v0.3.0 — `test` and `guard` work; the web console ships two visible tabs — 模型检测 (Model detection: three-field hero +「一键检测」, fill-only quick paste, collapsed advanced settings/logs/CLI preview, light/dark theme, large-total scorecard) and 检测报告 (Test reports) — while the API-aggregation gateway is temporarily disabled. Not yet on npm; run from source.

---

## License

MIT
