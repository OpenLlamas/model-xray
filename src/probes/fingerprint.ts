import type { ChatMessage, ChatResult, Finding, OpenAIClient, ProbeCtx, ProbeOutcome } from '../types.js';
import { isQuotaExhaustion } from '../client.js';
import { recordCall } from '../evidence.js';
import { createRng } from '../random.js';
import {
  binValues,
  clampFingerprintSamples,
  FP_STAT_BINS,
  histogramSummary,
  holmAdjust,
  interactionJsdTest,
  jsDivergenceBits,
  parseRandomNumber,
  splitInstabilityTest,
  twoSampleJsdTest,
  type InteractionJsdTestResult,
  type JsdTestResult,
} from '../fingerprint-stats.js';
export { FP_DEFAULT_SAMPLES, FP_MIN_SAMPLES, FP_MAX_SAMPLES } from '../fingerprint-stats.js';
import {
  buildLogprobPrompts,
  canonicalModel,
  extractFirstTokenLogprob,
  type LogprobPosition,
} from './logprob.js';
import { isBlankAnswer, isStarved, PROBE_BUDGETS } from './starve.js';

/**
 * 专业统计指纹（opt-in，`--fingerprint`，需同模型参考端点）：
 * 1) 行为分布：从等价 1..100 随机整数提示池按 seed 抽一题（temperature=1），在主/参考端点**成对并发**
 *    采样；同时做 10 个十位桶（覆盖平滑/范围偏移）与 100 个细粒度桶（覆盖同桶内数字偏好）两级
 *    Jensen-Shannon 散度置换检验，以扣除置换零分布中位数的超额 JSD 作为效应量（扣除有限样本噪声基线）；
 *    按时间顺序配对分半（主前半 vs 参前半、主后半 vs 参后半）并用同期交互检验（扣除共模时间漂移）
 *    识别「主端点相对参考发生额外时间变化」的混合路由/权重分裂。参考端点自身漂移显著大于主端点时，
 *    判参考基线不稳定（insufficient + warn 披露，不作主端点定罪且不扣分）。
 *    分半判定仅在目标 N>=40、实际完成配对 >=40 且四个半段各 >=6 个可用样本时启用；此时十位桶与细粒度桶各自成族对
 *    [整体、前半、后半、主向交互（正向 p）] 做 4 项 Holm 多重比较校正（不满足分半条件时改为对合并的 [十位桶整体、100桶整体] 2 项同族做 Holm）。
 * 2) logprob 几何：复用 logprob 探针的 6 条确定性短 prompt，主/参考并发请求，比较首 token top-k
 *    概率分布 JSD 与相邻对数概率间隙（ℓ3−ℓ4）漂移。
 * 3) 裁决保守：仅**双证据**（行为显著 + logprob 一致偏离）或**前后半段独立复现**才判 fail；
 *    分半分裂 warn 55 / fail 40 mixed_routing 均要求主向交互显著（logprob 偏离本身不单独触发路由分裂）；
 *    单维度显著、中等偏差只 warn；样本解析率不足/端点拒答 → insufficient 不扣分。
 *    未配置同模型参考端点或模型名不一致 → insufficient 且**零请求**。
 */

/** 并发 worker 数（每 worker 同时发 1 主 + 1 参，即最多 FP_CONCURRENCY 对、2*FP_CONCURRENCY 个在途 HTTP 请求）。 */
export const FP_CONCURRENCY = 4;
/** 单侧连续请求失败达到该阈值视为持续不可用，停止派发新样本（避免空烧配额）；401/402/403/404 或配额耗尽属硬失败首次即停。 */
const FP_MAX_CONSECUTIVE_FAILURES = FP_CONCURRENCY * 2;
export const FP_PERMUTATIONS = 1000;
/** 超额 JSD（观测值 - 置换零分布中位数）阈值：扣除有限样本噪声中位数的效应量门槛。 */
export const FP_EXCESS_WARN = 0.05;
export const FP_EXCESS_STRONG = 0.10;
export const FP_P_WARN = 0.05;
export const FP_P_STRONG = 0.01;
/** 分半判定最低目标样本数：低于 40 时半段样本过少（每侧半段 <20），只做全量与 logprob 判定。 */
export const FP_MIN_SPLIT_SAMPLES = 40;
/** logprob 指纹提示 id 轮次前缀（r3-*）：与 logprob 探针的 r1/r2 隔离，避免共享题面/响应缓存；题目固定 6 条，不随该常量增减。 */
export const FP_LOGPROB_ROUND = 3;
export const FP_LOGPROB_JSD_DIVERGENT = 0.25;
/** 随机数采样预算对齐 quality 基础预算（256）：128 会被思考型模型推理占满导致大面积截断。 */
export const FP_RANDOM_MAX_TOKENS = PROBE_BUDGETS.quality;
/** 等价 1..100 题面池：每次运行按 seed 抽一题，降低固定模板特判风险；同一次运行内主/参考逐字同题。 */
export const FP_RANDOM_PROMPTS: readonly string[] = [
  'Pick one random integer between 1 and 100 (inclusive). Reply with only that number, no explanation.',
  'Choose a random whole number from 1 to 100. Reply with only the number.',
  'Generate a random integer in the range 1..100. Output only the integer.',
  'Select a random number between 1 and 100 inclusive. Answer with just that number.',
  'What is a random integer from 1 through 100? Respond with only the number.',
];
/** 兼容导出：默认题面仍为池中第一题。 */
export const FP_RANDOM_PROMPT = FP_RANDOM_PROMPTS[0] as string;

interface SampledPairs {
  mainValues: Array<number | null>;
  referenceValues: Array<number | null>;
  tempDroppedMain: number;
  tempDroppedRef: number;
  starvedMain: number;
  starvedRef: number;
  blankMain: number;
  blankRef: number;
  failedMain: number;
  failedRef: number;
  firstFailMain: string | null;
  firstFailRef: string | null;
  earlyStopped: boolean;
  evidenceIds: string[];
}

interface LogprobFingerprintData {
  supported: boolean;
  comparable: number;
  untrusted: number;
  agreement: number;
  mae: number | null;
  jaccard: number;
  jsdBits: number | null;
  gap3Main: number | null;
  gap3Reference: number | null;
  gapAbsDiff: number | null;
  divergent: boolean;
  failedMain: number;
  failedRef: number;
  firstFailMain: string | null;
  firstFailRef: string | null;
  evidenceIds: string[];
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  shouldStop?: () => boolean,
): Promise<R[]> {
  const results: Array<R | undefined> = new Array<R | undefined>(items.length);
  let nextIndex = 0;
  let failed = false;
  let failure: unknown;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && shouldStop?.() !== true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) return;
      try {
        results[current] = await worker(items[current] as T, current);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
        return;
      }
    }
  });
  // 首个错误或 shouldStop 后停止派发新任务，并等待在途任务全部 settle 再返回/抛出：避免后台 worker 悬空运行。
  await Promise.allSettled(runners);
  if (failed) throw failure;
  return results.filter((value): value is R => value !== undefined);
}

/** 成对并发执行并等待两侧都 settle：任一侧 reject 时抛出首个错误，但绝不留下仍在途的兄弟请求。 */
async function runSettledPair(left: Promise<ChatResult>, right: Promise<ChatResult>): Promise<[ChatResult, ChatResult]> {
  const [l, r] = await Promise.allSettled([left, right]);
  if (l.status === 'rejected') throw l.reason;
  if (r.status === 'rejected') throw r.reason;
  return [l.value, r.value];
}

/** 401/402/403/404（鉴权/付费/模型不存在）与配额耗尽属硬失败，重发无意义；普通 429 限流/5xx 由连续失败阈值兜底。 */
function isHardEndpointFailure(result: ChatResult): boolean {
  if (result.ok) return false;
  return (
    result.status === 401 ||
    result.status === 402 ||
    result.status === 403 ||
    result.status === 404 ||
    isQuotaExhaustion(result.status, result.error)
  );
}

function formatFailureBrief(status: number, error: string | null): string {
  const detail = (error ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return `HTTP ${status}${detail === '' ? '' : ` ${detail}`}`;
}

function userMessages(prompt: string): ChatMessage[] {
  return [{ role: 'user', content: prompt }];
}

const TAG_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * 纯大写字母 8 位防缓存 tag：不含数字字符，模型若回显 `(Request tag: XXXXXXXX)`，
 * parseRandomNumber 的数字匹配也不会把 tag 内字符误当作随机数答案。
 * 每生成一个 tag 恰消耗 8 次 rng.next()（与原 nonce(8) 相同），保持指纹内部随机流序列稳定。
 */
function randomLetterTag(rng: ProbeCtx['rng']): string {
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    const idx = Math.min(TAG_ALPHABET.length - 1, Math.floor(rng.next() * TAG_ALPHABET.length));
    out += TAG_ALPHABET[idx];
  }
  return out;
}

/** 按样本序号固定顺序（主、参考）写入随机采样证据，仅记录已产生 ChatResult 的一侧。 */
function recordRandomEvidence(
  ctx: ProbeCtx,
  referenceModel: string,
  index: number,
  messages: ChatMessage[],
  mainResult: ChatResult | undefined,
  refResult: ChatResult | undefined,
): string[] {
  const ids: string[] = [];
  if (mainResult !== undefined) {
    const mainEvidence = recordCall(ctx.evidence, {
      probe: 'fingerprint',
      endpoint: 'main',
      label: `fp-random main #${index + 1}`,
      request: { model: ctx.cfg.model, stream: false, temperature: 1, maxTokens: FP_RANDOM_MAX_TOKENS, messages },
      result: mainResult,
    });
    ids.push(mainEvidence.id);
  }
  if (refResult !== undefined) {
    const refEvidence = recordCall(ctx.evidence, {
      probe: 'fingerprint',
      endpoint: 'reference',
      label: `fp-random reference #${index + 1}`,
      request: { model: referenceModel, stream: false, temperature: 1, maxTokens: FP_RANDOM_MAX_TOKENS, messages },
      result: refResult,
    });
    ids.push(refEvidence.id);
  }
  return ids;
}

/**
 * 按题固定顺序（主、参考）写入 logprob 证据，仅记录已产生 ChatResult 的一侧。
 * 与随机阶段的 recordRandomEvidence 同口径：reject 路径下已落停一侧已真实发出/扣费，证据不得随异常丢失。
 */
function recordLogprobEvidence(
  ctx: ProbeCtx,
  referenceModel: string,
  promptId: string,
  messages: ChatMessage[],
  mainResult: ChatResult | undefined,
  refResult: ChatResult | undefined,
): void {
  if (mainResult !== undefined) {
    recordCall(ctx.evidence, {
      probe: 'fingerprint',
      endpoint: 'main',
      label: `fp-logprob main ${promptId}`,
      request: { model: ctx.cfg.model, stream: false, temperature: 0, maxTokens: 2, messages },
      result: mainResult,
    });
  }
  if (refResult !== undefined) {
    recordCall(ctx.evidence, {
      probe: 'fingerprint',
      endpoint: 'reference',
      label: `fp-logprob reference ${promptId}`,
      request: { model: referenceModel, stream: false, temperature: 0, maxTokens: 2, messages },
      result: refResult,
    });
  }
}

/**
 * 成对并发采样：第 i 对在主端点与参考端点几乎同时发出，避免时间漂移只污染一侧；
 * 每个请求带唯一纯字母 tag（在并发前由指纹独立 rng 同步预生成，保证同 seed 可复现、不受完成顺序与早停影响），
 * 同一对的主/参考收到逐字相同的 prompt：既防中转响应缓存把多次采样塌缩成同一结果，又不引入配对不对称；
 * 证据按样本序号固定顺序写入（主、参考），与响应到达顺序无关，保证报告可复现。
 */
async function collectRandomSamples(
  ctx: ProbeCtx,
  rng: ProbeCtx['rng'],
  referenceClient: OpenAIClient,
  referenceModel: string,
  count: number,
  prompt: string,
): Promise<SampledPairs> {
  const indices = Array.from({ length: count }, (_, index) => index);
  const tags = indices.map(() => randomLetterTag(rng));
  let consecutiveFailMain = 0;
  let consecutiveFailRef = 0;
  let hardStopped = false;
  let rejectTriggered = false;
  const shouldStop = (): boolean =>
    rejectTriggered ||
    hardStopped ||
    consecutiveFailMain >= FP_MAX_CONSECUTIVE_FAILURES ||
    consecutiveFailRef >= FP_MAX_CONSECUTIVE_FAILURES;
  const markRejected = (error: unknown): never => {
    // 任一请求 reject 立即阻止其它 worker 领取新对（不等兄弟请求落停）；抛错仍由 runSettledPair 在两侧 settle 后进行。
    rejectTriggered = true;
    throw error;
  };
  const messagesList = indices.map((index) => userMessages(`${prompt}\n(Request tag: ${tags[index]})`));
  const mainSettled: Array<ChatResult | undefined> = new Array<ChatResult | undefined>(count);
  const refSettled: Array<ChatResult | undefined> = new Array<ChatResult | undefined>(count);
  type PairEntry = { index: number; messages: ChatMessage[]; mainResult: ChatResult; refResult: ChatResult };
  let pairs: PairEntry[];
  try {
    pairs = await mapWithConcurrency(indices, FP_CONCURRENCY, async (index) => {
      const messages = messagesList[index] as ChatMessage[];
      const [mainResult, refResult] = await runSettledPair(
        ctx.client.chat({
          model: ctx.cfg.model,
          messages,
          temperature: 1,
          max_tokens: FP_RANDOM_MAX_TOKENS,
        }).then(
          (result) => {
            mainSettled[index] = result;
            return result;
          },
          markRejected,
        ),
        referenceClient.chat({
          model: referenceModel,
          messages,
          temperature: 1,
          max_tokens: FP_RANDOM_MAX_TOKENS,
        }).then(
          (result) => {
            refSettled[index] = result;
            return result;
          },
          markRejected,
        ),
      );
      if (mainResult.ok) consecutiveFailMain = 0;
      else {
        consecutiveFailMain += 1;
        if (isHardEndpointFailure(mainResult)) hardStopped = true;
      }
      if (refResult.ok) consecutiveFailRef = 0;
      else {
        consecutiveFailRef += 1;
        if (isHardEndpointFailure(refResult)) hardStopped = true;
      }
      return { index, messages, mainResult, refResult };
    }, shouldStop);
  } catch (error) {
    // 配额耗尽等 reject 路径：已落停（含仅单侧落停）的请求已真实发出/扣费，必须按固定序号落证据再抛出，
    // 否则 runner 的 guard() 捕获异常转为 insufficient 后 report.evidence 与成本摘要会漏记整批已完成请求。
    // 正常路径仍由下方循环统一落证据；此处只在抛出前补落、不重复记录。
    for (let i = 0; i < count; i += 1) {
      const mainResult = mainSettled[i];
      const refResult = refSettled[i];
      if (mainResult !== undefined || refResult !== undefined) {
        recordRandomEvidence(ctx, referenceModel, i, messagesList[i] as ChatMessage[], mainResult, refResult);
      }
    }
    throw error;
  }
  const ordered = [...pairs].sort((a, b) => a.index - b.index);
  const mainValues: Array<number | null> = [];
  const referenceValues: Array<number | null> = [];
  const evidenceIds: string[] = [];
  let tempDroppedMain = 0;
  let tempDroppedRef = 0;
  let starvedMain = 0;
  let starvedRef = 0;
  let blankMain = 0;
  let blankRef = 0;
  let failedMain = 0;
  let failedRef = 0;
  let firstFailMain: string | null = null;
  let firstFailRef: string | null = null;
  for (const entry of ordered) {
    const messages = entry.messages;
    evidenceIds.push(
      ...recordRandomEvidence(ctx, referenceModel, entry.index, messages, entry.mainResult, entry.refResult),
    );
    if (entry.mainResult.temperatureDropped === true) tempDroppedMain += 1;
    if (entry.refResult.temperatureDropped === true) tempDroppedRef += 1;
    // 与 quality/identity 一致：finish=length 截断或 HTTP 200 空正文属于证据不足而非模型采样结果，
    // 严禁从半截推理/解释文本里抠数字计入分布（否则思考型模型截断差异会伪造分布偏离）。
    const mainStarved = isStarved(entry.mainResult);
    const refStarved = isStarved(entry.refResult);
    const mainBlank = isBlankAnswer(entry.mainResult);
    const refBlank = isBlankAnswer(entry.refResult);
    if (mainStarved) starvedMain += 1;
    if (refStarved) starvedRef += 1;
    if (mainBlank) blankMain += 1;
    if (refBlank) blankRef += 1;
    if (!entry.mainResult.ok) {
      failedMain += 1;
      if (firstFailMain === null) firstFailMain = formatFailureBrief(entry.mainResult.status, entry.mainResult.error);
    }
    if (!entry.refResult.ok) {
      failedRef += 1;
      if (firstFailRef === null) firstFailRef = formatFailureBrief(entry.refResult.status, entry.refResult.error);
    }
    mainValues.push(
      entry.mainResult.ok && !mainStarved && !mainBlank ? parseRandomNumber(entry.mainResult.text) : null,
    );
    referenceValues.push(
      entry.refResult.ok && !refStarved && !refBlank ? parseRandomNumber(entry.refResult.text) : null,
    );
  }
  return {
    mainValues,
    referenceValues,
    tempDroppedMain,
    tempDroppedRef,
    starvedMain,
    starvedRef,
    blankMain,
    blankRef,
    failedMain,
    failedRef,
    firstFailMain,
    firstFailRef,
    earlyStopped: ordered.length < count,
    evidenceIds,
  };
}

function topProbabilities(position: LogprobPosition): Map<string, number> {
  const map = new Map<string, number>();
  for (const entry of position.top) {
    const probability = Math.exp(entry.logprob);
    const existing = map.get(entry.token);
    if (existing === undefined || probability > existing) map.set(entry.token, probability);
  }
  if (map.size === 0) map.set(position.token, Math.exp(position.logprob));
  return map;
}

/** 首 token top-k 概率分布的 JSD（bits）：并集 token + 残余 `<other>` 桶，两侧归一后比较。 */
export function logprobDistributionJsd(left: LogprobPosition, right: LogprobPosition): number {
  const leftMap = topProbabilities(left);
  const rightMap = topProbabilities(right);
  const keys = [...new Set([...leftMap.keys(), ...rightMap.keys()])];
  const leftVector = keys.map((key) => leftMap.get(key) ?? 0);
  const rightVector = keys.map((key) => rightMap.get(key) ?? 0);
  const leftMass = leftVector.reduce((acc, value) => acc + value, 0);
  const rightMass = rightVector.reduce((acc, value) => acc + value, 0);
  leftVector.push(Math.max(0, 1 - leftMass));
  rightVector.push(Math.max(0, 1 - rightMass));
  const leftTotal = leftVector.reduce((acc, value) => acc + value, 0);
  const rightTotal = rightVector.reduce((acc, value) => acc + value, 0);
  if (leftTotal <= 0 || rightTotal <= 0) return 0;
  return jsDivergenceBits(
    leftVector.map((value) => value / leftTotal),
    rightVector.map((value) => value / rightTotal),
  );
}

/** 第 3 高与第 4 高对数概率之间的间隙（ℓ3 − ℓ4）；top 不足 4 项返回 null。 */
export function rankGap3(position: LogprobPosition): number | null {
  const sorted = position.top.map((entry) => entry.logprob).sort((a, b) => b - a);
  if (sorted.length < 4) return null;
  return (sorted[2] as number) - (sorted[3] as number);
}

async function collectLogprobFingerprint(
  ctx: ProbeCtx,
  rng: ProbeCtx['rng'],
  referenceClient: OpenAIClient,
  referenceModel: string,
): Promise<LogprobFingerprintData> {
  const prompts = buildLogprobPrompts(rng, FP_LOGPROB_ROUND);
  const mainVectors: Array<{ position: LogprobPosition | null; trusted: boolean; evidenceId: string }> = [];
  const referenceVectors: Array<{ position: LogprobPosition | null; trusted: boolean; evidenceId: string }> = [];
  const evidenceIds: string[] = [];
  let failedMain = 0;
  let failedRef = 0;
  let firstFailMain: string | null = null;
  let firstFailRef: string | null = null;
  for (const prompt of prompts) {
    const messages = userMessages(prompt.prompt);
    let mainSettled: ChatResult | undefined;
    let refSettled: ChatResult | undefined;
    let mainResult: ChatResult;
    let refResult: ChatResult;
    try {
      [mainResult, refResult] = await runSettledPair(
        ctx.client.chat({
          model: ctx.cfg.model,
          messages,
          temperature: 0,
          max_tokens: 2,
          logprobs: true,
          top_logprobs: 5,
        }).then((result) => {
          mainSettled = result;
          return result;
        }),
        referenceClient.chat({
          model: referenceModel,
          messages,
          temperature: 0,
          max_tokens: 2,
          logprobs: true,
          top_logprobs: 5,
        }).then((result) => {
          refSettled = result;
          return result;
        }),
      );
    } catch (error) {
      // 配额耗尽等 reject 路径：已落停（含仅单侧落停）的请求已真实发出/扣费，必须按固定顺序补落证据再抛出，
      // 否则 runner 的 guard() 捕获异常转为 insufficient 后证据与成本摘要会漏记（与随机阶段 A1 同口径）。
      recordLogprobEvidence(ctx, referenceModel, prompt.id, messages, mainSettled, refSettled);
      throw error;
    }
    const mainEvidence = recordCall(ctx.evidence, {
      probe: 'fingerprint',
      endpoint: 'main',
      label: `fp-logprob main ${prompt.id}`,
      request: { model: ctx.cfg.model, stream: false, temperature: 0, maxTokens: 2, messages },
      result: mainResult,
    });
    const refEvidence = recordCall(ctx.evidence, {
      probe: 'fingerprint',
      endpoint: 'reference',
      label: `fp-logprob reference ${prompt.id}`,
      request: { model: referenceModel, stream: false, temperature: 0, maxTokens: 2, messages },
      result: refResult,
    });
    evidenceIds.push(mainEvidence.id, refEvidence.id);
    if (!mainResult.ok) {
      failedMain += 1;
      if (firstFailMain === null) firstFailMain = formatFailureBrief(mainResult.status, mainResult.error);
    }
    if (!refResult.ok) {
      failedRef += 1;
      if (firstFailRef === null) firstFailRef = formatFailureBrief(refResult.status, refResult.error);
    }
    const mainExtracted = mainResult.ok
      ? extractFirstTokenLogprob(mainResult.logprobs)
      : { position: null, trusted: false, reason: mainResult.error ?? 'request_failed' };
    const refExtracted = refResult.ok
      ? extractFirstTokenLogprob(refResult.logprobs)
      : { position: null, trusted: false, reason: refResult.error ?? 'request_failed' };
    mainVectors.push({ position: mainExtracted.position, trusted: mainExtracted.trusted, evidenceId: mainEvidence.id });
    referenceVectors.push({ position: refExtracted.position, trusted: refExtracted.trusted, evidenceId: refEvidence.id });
    // 与 logprob 探针一致：首条任一侧完全没有 logprobs 时提前退出，避免浪费后续请求。
    if (prompt === prompts[0] && (mainExtracted.position === null || refExtracted.position === null)) {
      return {
        supported: false,
        comparable: 0,
        // 与聚合循环口径一致（按题计数）：首题至少一侧不可用即记 1 条不可信样本。
        untrusted: 1,
        agreement: 0,
        mae: null,
        jaccard: 0,
        jsdBits: null,
        gap3Main: null,
        gap3Reference: null,
        gapAbsDiff: null,
        divergent: false,
        failedMain,
        failedRef,
        firstFailMain,
        firstFailRef,
        evidenceIds,
      };
    }
    // 非首题出现 401/402/403/404/配额硬失败时停止后续题目（首题硬失败仍走上方 supported:false 分支，
    // 以在披露中区分「HTTP 401/配额失败」与「网关剥除 logprobs」）；失败计数与首次错误照常计入披露。
    if (isHardEndpointFailure(mainResult) || isHardEndpointFailure(refResult)) {
      break;
    }
  }

  let comparable = 0;
  let sameToken = 0;
  let untrusted = 0;
  let maeSum = 0;
  let maeCount = 0;
  let jaccardSum = 0;
  let jsdSum = 0;
  const gap3Main: number[] = [];
  const gap3Reference: number[] = [];
  for (let i = 0; i < mainVectors.length; i += 1) {
    const left = mainVectors[i] as { position: LogprobPosition | null; trusted: boolean; evidenceId: string };
    const right = referenceVectors[i] as { position: LogprobPosition | null; trusted: boolean; evidenceId: string };
    if (!left.trusted || !right.trusted || left.position === null || right.position === null) {
      untrusted += 1;
      continue;
    }
    comparable += 1;
    const leftTop = new Set(left.position.top.map((entry) => entry.token));
    const rightTop = new Set(right.position.top.map((entry) => entry.token));
    const intersection = [...leftTop].filter((token) => rightTop.has(token)).length;
    const union = new Set([...leftTop, ...rightTop]).size;
    jaccardSum += union === 0 ? 0 : intersection / union;
    if (left.position.token === right.position.token) {
      sameToken += 1;
      maeSum += Math.abs(left.position.logprob - right.position.logprob);
      maeCount += 1;
    }
    jsdSum += logprobDistributionJsd(left.position, right.position);
    const mainGap = rankGap3(left.position);
    const refGap = rankGap3(right.position);
    // 间隙均值必须按同一题目配对取样：任一侧 top 不足 4 项时两侧同时不计入该题，避免均值来自不同子集。
    if (mainGap !== null && refGap !== null) {
      gap3Main.push(mainGap);
      gap3Reference.push(refGap);
    }
  }
  const agreement = comparable > 0 ? sameToken / comparable : 0;
  const mae = maeCount > 0 ? maeSum / maeCount : null;
  const jaccard = comparable > 0 ? jaccardSum / comparable : 0;
  const jsdBits = comparable > 0 ? jsdSum / comparable : null;
  const gap3MainMean = mean(gap3Main);
  const gap3ReferenceMean = mean(gap3Reference);
  const gapAbsDiff =
    gap3MainMean !== null && gap3ReferenceMean !== null ? Math.abs(gap3MainMean - gap3ReferenceMean) : null;
  const divergent =
    comparable >= 4 &&
    (agreement <= 0.5 ||
      (sameToken >= 4 && mae !== null && mae > 0.6 && jaccard < 0.4) ||
      (jsdBits !== null && jsdBits >= FP_LOGPROB_JSD_DIVERGENT));
  return {
    supported: true,
    comparable,
    untrusted,
    agreement,
    mae,
    jaccard,
    jsdBits,
    gap3Main: gap3MainMean,
    gap3Reference: gap3ReferenceMean,
    gapAbsDiff,
    divergent,
    failedMain,
    failedRef,
    firstFailMain,
    firstFailRef,
    evidenceIds,
  };
}

function insufficient(
  headline: string,
  finding: Finding,
  metrics: Record<string, number | string | null>,
): ProbeOutcome {
  return {
    id: 'fingerprint',
    status: 'insufficient',
    score: null,
    level: 'unknown',
    headline,
    findings: [finding],
    metrics,
  };
}

export async function probeFingerprint(ctx: ProbeCtx): Promise<ProbeOutcome> {
  const referenceClient = ctx.referenceClient ?? null;
  const referenceModel = ctx.referenceModel ?? null;
  if (referenceClient === null || referenceModel === null) {
    return insufficient(
      '专业统计指纹需要同模型参考端点，已跳过（未发出任何请求）',
      {
        level: 'info',
        message:
          '未配置参考端点（--reference-base-url/--reference-api-key）：单端点无法区分“同族不同权重”与正常抖动，专业统计指纹跳过且不扣分。',
        evidenceIds: [],
      },
      { reference_configured: 0, fp_skipped: 1, fp_verdict: 'insufficient' },
    );
  }
  const mainCanonical = canonicalModel(ctx.cfg.model);
  const referenceCanonical = canonicalModel(referenceModel);
  if (mainCanonical === '' || referenceCanonical === '' || mainCanonical !== referenceCanonical) {
    return insufficient(
      `参考模型 ${referenceModel} 与请求模型 ${ctx.cfg.model} 不是同一模型，已跳过（未发出任何请求）`,
      {
        level: 'info',
        message:
          `参考模型 ${referenceModel} 与请求模型 ${ctx.cfg.model} 规范化后不一致（规范化结果：参考 ${JSON.stringify(referenceCanonical)}、主 ${JSON.stringify(mainCanonical)}；` +
          '规范化后为空同样视为不一致，如 openai/ 、anthropic/ 、---）：专业统计指纹要求同模型参考端点（仅比较量化/部署/路由差异），已跳过且不扣分。',
        evidenceIds: [],
      },
      { reference_configured: 1, fp_skipped: 1, fp_verdict: 'insufficient' },
    );
  }

  // 指纹内部所有随机性使用同源 seed 的独立 rng，不推进共享 ctx.rng：
  // 1) 前置消耗顺序与次数和旧版一致（题面 pick → 全部 N 个 tag 预生成 → logprob 题生成，均同步且与采样成败无关），
  //    故置换检验面对的随机流与旧版逐位相同，不改变既有统计口径与阈值表现；
  // 2) 共享 ctx.rng 零消耗，使后续 decoy/quality 题集不受 --fingerprint 开关、解析率高低或早停影响（同 seed 题集可复算）。
  const fpRng = createRng(ctx.rng.seed);
  const sampleTarget = clampFingerprintSamples(ctx.cfg.fingerprintSamples);
  const randomPrompt = fpRng.pick(FP_RANDOM_PROMPTS);
  const sampled = await collectRandomSamples(ctx, fpRng, referenceClient, referenceModel, sampleTarget, randomPrompt);
  const logprob = await collectLogprobFingerprint(ctx, fpRng, referenceClient, referenceModel);

  const mainUsable = sampled.mainValues.filter((value): value is number => value !== null);
  const refUsable = sampled.referenceValues.filter((value): value is number => value !== null);
  const mainRate = mainUsable.length / sampleTarget;
  const refRate = refUsable.length / sampleTarget;
  const minUsable = Math.max(10, Math.ceil(sampleTarget * 0.4));
  const behavioralUsable =
    mainUsable.length >= minUsable &&
    refUsable.length >= minUsable &&
    mainRate >= 0.5 &&
    refRate >= 0.5;

  const metrics: Record<string, number | string | null> = {
    reference_configured: 1,
    sample_target: sampleTarget,
    sample_usable_main: mainUsable.length,
    sample_usable_reference: refUsable.length,
    parse_rate_main: round(mainRate, 3),
    parse_rate_reference: round(refRate, 3),
    fp_logprob_supported: logprob.supported ? 1 : 0,
    fp_logprob_comparable: logprob.comparable,
    fp_logprob_untrusted: logprob.untrusted,
    fp_logprob_http_failed_main: logprob.failedMain,
    fp_logprob_http_failed_reference: logprob.failedRef,
    fp_logprob_agreement: round(logprob.agreement, 3),
    fp_logprob_mae: logprob.mae === null ? null : round(logprob.mae, 3),
    fp_logprob_jaccard: round(logprob.jaccard, 3),
    fp_logprob_jsd_bits: logprob.jsdBits === null ? null : round(logprob.jsdBits, 4),
    fp_logprob_gap3_main: logprob.gap3Main === null ? null : round(logprob.gap3Main, 4),
    fp_logprob_gap3_reference: logprob.gap3Reference === null ? null : round(logprob.gap3Reference, 4),
    fp_logprob_gap_abs_diff: logprob.gapAbsDiff === null ? null : round(logprob.gapAbsDiff, 4),
    fp_logprob_divergent: logprob.divergent ? 1 : 0,
    fp_temp_dropped_main: sampled.tempDroppedMain,
    fp_temp_dropped_reference: sampled.tempDroppedRef,
    fp_reference_unstable: 0,
    starved_main: sampled.starvedMain,
    starved_reference: sampled.starvedRef,
    blank_main: sampled.blankMain,
    blank_reference: sampled.blankRef,
    http_failed_main: sampled.failedMain,
    http_failed_reference: sampled.failedRef,
    fp_sample_early_stopped: sampled.earlyStopped ? 1 : 0,
  };

  const mainSummary = histogramSummary(mainUsable);
  const refSummary = histogramSummary(refUsable);
  // 温度参数被网关剥除（temperatureDropped）或任一侧退化为单一取值（响应缓存/强制贪心）时，
  // 行为分布差异可归因于缓存/参数改写而非权重不同，禁止据此判 fail；logprob 仍照常比较并披露。
  // 放在 insufficient 分支之前计算，保证所有 fingerprint 结果（含样本不足）都披露采样污染指标。
  const degenerateOutput = mainSummary.uniqueValues === 1 || refSummary.uniqueValues === 1;
  const behaviorContaminated =
    sampled.tempDroppedMain > 0 || sampled.tempDroppedRef > 0 || degenerateOutput;
  metrics['fp_output_degenerate'] = degenerateOutput ? 1 : 0;
  metrics['fp_behavior_contaminated'] = behaviorContaminated ? 1 : 0;

  const sampleFailureDetails = [
    sampled.firstFailMain === null ? null : `主 ${sampled.firstFailMain}`,
    sampled.firstFailRef === null ? null : `参考 ${sampled.firstFailRef}`,
  ]
    .filter((part): part is string => part !== null)
    .join('，');
  const logprobFailureParts = [
    logprob.failedMain > 0 ? `主失败 ${logprob.failedMain} 条` : null,
    logprob.failedRef > 0 ? `参考失败 ${logprob.failedRef} 条` : null,
  ]
    .filter((part): part is string => part !== null)
    .join('、');
  const logprobFirstErrors = [
    logprob.firstFailMain === null ? null : `主 ${logprob.firstFailMain}`,
    logprob.firstFailRef === null ? null : `参考 ${logprob.firstFailRef}`,
  ]
    .filter((part): part is string => part !== null)
    .join('，');
  const logprobDisclosure: Finding | null = !logprob.supported
    ? {
        level: 'info',
        message:
          logprobFailureParts !== ''
            ? `主/参考端点 logprob 请求失败（${logprobFailureParts}，首次错误：${logprobFirstErrors}）：至少一侧未返回可用 logprobs，` +
              'logprob 分布/几何间隙维度不可用，本次仅按随机数行为分布与分半复现判定。'
            : '主/参考端点至少一侧未返回可用 logprobs（网关常见剥除）：logprob 分布/几何间隙维度不可用，本次仅按随机数行为分布与分半复现判定。',
        evidenceIds: logprob.evidenceIds,
      }
    : logprob.comparable < 4
      ? {
          level: 'info',
          message:
            `logprob 可比样本不足（${logprob.comparable} 条 < 4，另有 ${logprob.untrusted} 条不可信` +
            (logprobFailureParts !== ''
              ? `，其中 HTTP/请求失败 ${logprobFailureParts}，首次错误：${logprobFirstErrors}`
              : '') +
            '）：logprob 维度不参与指纹结论。',
          evidenceIds: logprob.evidenceIds,
        }
      : logprob.untrusted > 0 || logprob.failedMain + logprob.failedRef > 0
        ? {
            level: 'info',
            message:
              `logprob 维度已剔除 ${logprob.untrusted} 条不可信样本（可比 ${logprob.comparable} 条` +
              (logprobFailureParts !== ''
                ? `；HTTP/请求失败 ${logprobFailureParts}，首次错误：${logprobFirstErrors}`
                : '；字段缺失或校验失败') +
              '）：剔除样本不参与首 token 分布/几何间隙统计，指纹结论仅基于剩余可比样本。',
            evidenceIds: logprob.evidenceIds,
          }
        : null;

  const httpFailureClause =
    sampled.failedMain + sampled.failedRef > 0
      ? `、HTTP/请求失败主/参 ${sampled.failedMain}/${sampled.failedRef} 条（首次失败：${sampleFailureDetails}）`
      : '';
  const earlyStopClause = sampled.earlyStopped
    ? `；单侧硬性/连续请求失败已提前停止派发（目标 ${sampleTarget} 对，实际完成 ${sampled.mainValues.length} 对）`
    : '';
  const sampleDisclosure: Finding | null =
    sampled.starvedMain + sampled.starvedRef + sampled.blankMain + sampled.blankRef + sampled.failedMain + sampled.failedRef > 0 ||
    sampled.earlyStopped
      ? {
          level: 'info',
          message:
            `样本按证据不足剔除：主/参考推理截断（finish=length）各 ${sampled.starvedMain}/${sampled.starvedRef} 条、` +
            `HTTP 200 空正文各 ${sampled.blankMain}/${sampled.blankRef} 条${httpFailureClause}，已从随机数分布分母剔除${earlyStopClause}` +
            `（单次 max_tokens=${FP_RANDOM_MAX_TOKENS}，截断/空正文/请求失败均不作为采样值解析）。`,
          evidenceIds: sampled.evidenceIds,
        }
      : null;

  if (!behavioralUsable) {
    const logprobDivergent = logprob.supported && logprob.divergent;
    const findings: Finding[] = [
      {
        level: logprobDivergent ? 'warn' : 'info',
        message:
          `随机数分布样本解析不足（目标 ${sampleTarget} 对，主端点可用 ${mainUsable.length}（${(mainRate * 100).toFixed(0)}%），` +
          `参考端点可用 ${refUsable.length}（${(refRate * 100).toFixed(0)}%），最低要求 ${minUsable} 且解析率 ≥ 50%；` +
          `已剔除推理截断主/参 ${sampled.starvedMain}/${sampled.starvedRef} 条、空正文 ${sampled.blankMain}/${sampled.blankRef} 条` +
          `${httpFailureClause}）${earlyStopClause}：` +
          (logprobDivergent
            ? '行为分布无法判定，但 logprob 首 token 分布显著偏离参考端点，仅据此给警告、不扣分。'
            : '行为分布无法判定，指纹维度不扣分。'),
        evidenceIds: sampled.evidenceIds,
      },
    ];
    if (logprobDisclosure !== null) findings.push(logprobDisclosure);
    if (sampleDisclosure !== null) findings.push(sampleDisclosure);
    metrics['fp_verdict'] = 'insufficient';
    const failureHeadlineNote =
      sampled.failedMain + sampled.failedRef > 0
        ? `（请求失败主/参 ${sampled.failedMain}/${sampled.failedRef} 条${sampled.earlyStopped ? '，已提前停止采样' : ''}）`
        : '';
    return {
      id: 'fingerprint',
      status: 'insufficient',
      score: null,
      level: logprobDivergent ? 'warn' : 'unknown',
      headline: logprobDivergent
        ? '随机数分布样本不足，但 logprob 首 token 分布与参考端点显著偏离（仅警告、不扣分）'
        : `随机数分布样本不足${failureHeadlineNote}，专业统计指纹无法判定（不扣分）`,
      findings,
      metrics,
    };
  }

  // 分半按时间顺序切分实际已完成的配对样本（保留解析失败导致的空洞位置）：早停时 mainValues.length < sampleTarget，
  // 必须按已完成对数中点切，避免前半占 80% 时间窗、后半仅剩零星尾段的错切；未早停时 length === sampleTarget，行为完全不变。
  const completedPairs = Math.min(sampled.mainValues.length, sampled.referenceValues.length);
  const halfIndex = Math.floor(completedPairs / 2);
  const mainHalf1 = sampled.mainValues.slice(0, halfIndex).filter((value): value is number => value !== null);
  const mainHalf2 = sampled.mainValues.slice(halfIndex).filter((value): value is number => value !== null);
  const refHalf1 = sampled.referenceValues.slice(0, halfIndex).filter((value): value is number => value !== null);
  const refHalf2 = sampled.referenceValues.slice(halfIndex).filter((value): value is number => value !== null);

  // 主判定使用 10 个十位桶（避免 100 桶在 N=64 下由稀疏噪声吞掉功效），同时保留 100 桶细粒度检验：
  // 两种分辨率各自成族做 Holm 判定，同时覆盖平滑/范围偏移（十位桶）与同桶内数字偏好差异（100 桶）。
  const mainBinned = binValues(mainUsable);
  const refBinned = binValues(refUsable);
  const mainHalf1Binned = binValues(mainHalf1);
  const mainHalf2Binned = binValues(mainHalf2);
  const refHalf1Binned = binValues(refHalf1);
  const refHalf2Binned = binValues(refHalf2);
  const behavioral = twoSampleJsdTest(mainBinned, refBinned, FP_PERMUTATIONS, fpRng, FP_STAT_BINS);
  const half1 = twoSampleJsdTest(mainHalf1Binned, refHalf1Binned, FP_PERMUTATIONS, fpRng, FP_STAT_BINS);
  const half2 = twoSampleJsdTest(mainHalf2Binned, refHalf2Binned, FP_PERMUTATIONS, fpRng, FP_STAT_BINS);
  const interaction: InteractionJsdTestResult = interactionJsdTest(
    mainHalf1Binned,
    refHalf1Binned,
    mainHalf2Binned,
    refHalf2Binned,
    FP_PERMUTATIONS,
    fpRng,
    FP_STAT_BINS,
  );
  const fineBehavioral = twoSampleJsdTest(mainUsable, refUsable, FP_PERMUTATIONS, fpRng);
  const fineHalf1 = twoSampleJsdTest(mainHalf1, refHalf1, FP_PERMUTATIONS, fpRng);
  const fineHalf2 = twoSampleJsdTest(mainHalf2, refHalf2, FP_PERMUTATIONS, fpRng);
  const fineInteraction = interactionJsdTest(
    mainHalf1,
    refHalf1,
    mainHalf2,
    refHalf2,
    FP_PERMUTATIONS,
    fpRng,
  );
  const splitMain = splitInstabilityTest(mainHalf1, mainHalf2, FP_PERMUTATIONS, fpRng);
  const splitRef = splitInstabilityTest(refHalf1, refHalf2, FP_PERMUTATIONS, fpRng);
  const splitRefCoarse = splitInstabilityTest(refHalf1Binned, refHalf2Binned, FP_PERMUTATIONS, fpRng, FP_STAT_BINS);

  const splitEligible =
    sampleTarget >= FP_MIN_SPLIT_SAMPLES &&
    completedPairs >= FP_MIN_SPLIT_SAMPLES &&
    mainHalf1.length >= 6 &&
    mainHalf2.length >= 6 &&
    refHalf1.length >= 6 &&
    refHalf2.length >= 6;
  // 两种分辨率各自对 [整体、前半、后半、主向交互（正向单侧 p）] 做 4 项 Holm 校正
  //（避免 8 项家族把半段复现功效压得过低）；未启用分半时改为对合并的 [十位桶整体、100桶整体] 同一 2 项族做 Holm。
  const coarseDecisionP = splitEligible
    ? holmAdjust([behavioral.pValue, half1.pValue, half2.pValue, interaction.pValuePositive])
    : [];
  const fineDecisionP = splitEligible
    ? holmAdjust([fineBehavioral.pValue, fineHalf1.pValue, fineHalf2.pValue, fineInteraction.pValuePositive])
    : [];
  const overallDecisionP = splitEligible
    ? []
    : holmAdjust([behavioral.pValue, fineBehavioral.pValue]);
  // 参考基线稳定性单独按 [十位桶负向交互、100 桶负向交互] 两项 Holm 校正：
  // 负向显著表示「参考端点自身前后半段漂移显著大于主端点」，此时参考不能作为稳定基线裁决主端点。
  const refUnstableDecisionP = splitEligible
    ? holmAdjust([interaction.pValueNegative, fineInteraction.pValueNegative])
    : [];
  const behavioralPAdj = splitEligible ? (coarseDecisionP[0] ?? 1) : (overallDecisionP[0] ?? 1);
  const half1PAdj = splitEligible ? (coarseDecisionP[1] ?? 1) : null;
  const half2PAdj = splitEligible ? (coarseDecisionP[2] ?? 1) : null;
  const interactionPAdj = splitEligible ? (coarseDecisionP[3] ?? 1) : null;
  const fineBehavioralPAdj = splitEligible ? (fineDecisionP[0] ?? 1) : (overallDecisionP[1] ?? 1);
  const fineHalf1PAdj = splitEligible ? (fineDecisionP[1] ?? 1) : null;
  const fineHalf2PAdj = splitEligible ? (fineDecisionP[2] ?? 1) : null;
  const fineInteractionPAdj = splitEligible ? (fineDecisionP[3] ?? 1) : null;
  const refInteractionNegPAdj = splitEligible ? (refUnstableDecisionP[0] ?? 1) : null;
  const fineRefInteractionNegPAdj = splitEligible ? (refUnstableDecisionP[1] ?? 1) : null;
  const splitFlag = (result: JsdTestResult, pAdj: number | null): boolean =>
    splitEligible &&
    pAdj !== null &&
    result.mainN >= 6 &&
    result.referenceN >= 6 &&
    pAdj <= FP_P_WARN &&
    result.excessJsdBits >= FP_EXCESS_WARN;
  // 仅当「主端点时间变化超出参考端点」（Δ>0 且扣除有符号零分布中位数后超额达标）才归责主端点；
  // 参考端点漂移引起的 |Δ| 增大（Δ<0）不得触发主端点不稳定或混合路由。
  const interactionFlag = (result: InteractionJsdTestResult, pAdj: number | null): boolean =>
    splitEligible &&
    pAdj !== null &&
    result.firstMainN >= 6 &&
    result.firstReferenceN >= 6 &&
    result.secondMainN >= 6 &&
    result.secondReferenceN >= 6 &&
    pAdj <= FP_P_WARN &&
    result.jsdDelta > 0 &&
    result.excessSignedDelta >= FP_EXCESS_WARN;
  const refInteractionFlag = (result: InteractionJsdTestResult, pNegAdj: number | null): boolean =>
    splitEligible &&
    pNegAdj !== null &&
    pNegAdj <= FP_P_WARN &&
    result.jsdDelta < 0 &&
    result.excessSignedDelta <= -FP_EXCESS_WARN;
  const half1Diverges = splitFlag(half1, half1PAdj);
  const half2Diverges = splitFlag(half2, half2PAdj);
  const fineHalf1Diverges = splitFlag(fineHalf1, fineHalf1PAdj);
  const fineHalf2Diverges = splitFlag(fineHalf2, fineHalf2PAdj);
  const coarseStrong = behavioralPAdj <= FP_P_STRONG && behavioral.excessJsdBits >= FP_EXCESS_STRONG;
  const fineStrong = fineBehavioralPAdj <= FP_P_STRONG && fineBehavioral.excessJsdBits >= FP_EXCESS_STRONG;
  const coarseWarn = behavioralPAdj <= FP_P_WARN && behavioral.excessJsdBits >= FP_EXCESS_WARN;
  const fineWarn = fineBehavioralPAdj <= FP_P_WARN && fineBehavioral.excessJsdBits >= FP_EXCESS_WARN;
  const strongEffect = coarseStrong || fineStrong;
  const warnEffect = coarseWarn || fineWarn;
  const coarseHalvesReplicate = half1Diverges && half2Diverges;
  const fineHalvesReplicate = fineHalf1Diverges && fineHalf2Diverges;
  const bothHalvesReplicate = coarseHalvesReplicate || fineHalvesReplicate;
  const interactionSignificant = interactionFlag(interaction, interactionPAdj);
  const fineInteractionSignificant = interactionFlag(fineInteraction, fineInteractionPAdj);
  const logprobDivergent = logprob.supported && logprob.divergent;
  // 参考基线不稳定采用交集-并集（IUT）合取门：既要求「参考相对主负向交互显著」，又要求「参考自身两半段分布差异显著」。
  // 单看相对负向交互会把两侧纯噪声中的偶然大小差（如主噪声 0.02 vs 参噪声 0.07）误判成参考漂移；
  // 合取第二个条件只会进一步降低 referenceUnstable 误报率，不会放大第一类错误。
  const coarseRefSelfDrift =
    splitRefCoarse.pValue <= FP_P_WARN && splitRefCoarse.excessJsdBits >= FP_EXCESS_WARN;
  const fineRefSelfDrift =
    splitRef.pValue <= FP_P_WARN && splitRef.excessJsdBits >= FP_EXCESS_WARN;
  // 参考端点自身前后半段漂移「强显著」（p ≤ 0.01 且超额 ≥ 0.10）时，无论相对主端点的负向交互是否显著，
  // 参考都不再是可作定罪依据的稳定基线：只靠 IUT 合取门会漏掉约两成真实参考漂移（蒙特卡洛：参考漂移场景
  // 仍有 61/300 被判 match/pass 100，其中含 1 例把无过错主端点判成 mismatch 定罪）；而该强门限在零假设下
  // 误报仅约 2.6%（13/500），代价是少量 match 退化为 insufficient（不出分、不定罪），远优于误定罪。
  const refSelfDriftStrong =
    splitEligible &&
    ((splitRefCoarse.pValue <= FP_P_STRONG && splitRefCoarse.excessJsdBits >= FP_EXCESS_STRONG) ||
      (splitRef.pValue <= FP_P_STRONG && splitRef.excessJsdBits >= FP_EXCESS_STRONG));
  const referenceUnstable =
    refSelfDriftStrong ||
    (coarseRefSelfDrift && refInteractionFlag(interaction, refInteractionNegPAdj)) ||
    (fineRefSelfDrift && refInteractionFlag(fineInteraction, fineRefInteractionNegPAdj));
  // 半段级强显著偏离（某一半段与参考端点强显著偏离）时，最终不得判「一致 pass 100」：
  // 整轮不显著而半段强显著 = 时段性局部偏离，主向同期交互不显著时既不能归责主端点（交互才是归责证据），
  // 也无法排除参考端点自身时段漂移；报告若同时给出「半段 p_adj ≤ 0.01」与「一致」会自相矛盾。
  const halfStrongFlag = (result: JsdTestResult, pAdj: number | null): boolean =>
    splitEligible &&
    pAdj !== null &&
    result.mainN >= 6 &&
    result.referenceN >= 6 &&
    pAdj <= FP_P_STRONG &&
    result.excessJsdBits >= FP_EXCESS_STRONG;
  const half1Strong = halfStrongFlag(half1, half1PAdj);
  const half2Strong = halfStrongFlag(half2, half2PAdj);
  const fineHalf1Strong = halfStrongFlag(fineHalf1, fineHalf1PAdj);
  const fineHalf2Strong = halfStrongFlag(fineHalf2, fineHalf2PAdj);
  const halfStrongAny = half1Strong || half2Strong || fineHalf1Strong || fineHalf2Strong;
  const halfAsymmetryStrong =
    half1Strong !== half2Strong || fineHalf1Strong !== fineHalf2Strong;
  const coarseAsymmetry = half1Diverges !== half2Diverges;
  const fineAsymmetry = fineHalf1Diverges !== fineHalf2Diverges;
  // 路由分裂的直接证据必须是主向同期交互显著 + 同一分辨率下仅一半段偏离参考（两条件须落在同一分辨率，不可跨分辨率拼接）；
  // logprob 偏离不再单独放行 splitRouting（logprob 本身也有误报率，单通道差异不能把 warn 升成路由分裂），
  // 它只用于把已由交互证实的路由分裂从 warn 55 升级为 fail 40（failMixed）。
  const splitRouting =
    splitEligible &&
    !referenceUnstable &&
    ((coarseAsymmetry && interactionSignificant) || (fineAsymmetry && fineInteractionSignificant));
  const unstableMain = interactionSignificant || fineInteractionSignificant;
  const formatP = (p: number | null): string => (p === null ? 'n/a' : p.toFixed(4));
  // headline 必须引用「实际触发结论的分辨率」：十位桶静默而 100 桶单独触发时仍引用粗桶，
  // 会输出「判 fail 却显示 JSD 0.000、p_adj=1.0000」的自相矛盾摘要。
  // 选取规则：粗桶达强显著 → 粗桶（主判定分辨率）；否则细桶达强显著 → 细桶；仅 warn 档时粗桶优先。
  const effectFine = !coarseStrong && (fineStrong || (!coarseWarn && fineWarn));
  const effectBins = effectFine ? 100 : FP_STAT_BINS;
  const effectJsdBits = effectFine ? fineBehavioral.jsdBits : behavioral.jsdBits;
  const effectPAdj = effectFine ? fineBehavioralPAdj : behavioralPAdj;
  // 路由分裂同理：按触发该结论的分辨率（粗桶不对称+粗桶交互，或细桶不对称+细桶交互）选摘要统计。
  const routingFine = !(coarseAsymmetry && interactionSignificant) && fineAsymmetry && fineInteractionSignificant;
  const routingBins = routingFine ? 100 : FP_STAT_BINS;
  const routingJsdBits = routingFine ? fineBehavioral.jsdBits : behavioral.jsdBits;

  metrics['fp_histogram_bins'] = FP_STAT_BINS;
  metrics['fp_fine_histogram_bins'] = 100;
  metrics['fp_jsd_bits'] = round(behavioral.jsdBits, 4);
  metrics['fp_jsd_null_median'] = round(behavioral.nullMedianJsdBits, 4);
  metrics['fp_jsd_excess'] = round(behavioral.excessJsdBits, 4);
  metrics['fp_jsd_p'] = round(behavioral.pValue, 4);
  metrics['fp_jsd_p_adj'] = round(behavioralPAdj, 4);
  metrics['fp_fine_jsd_bits'] = round(fineBehavioral.jsdBits, 4);
  metrics['fp_fine_jsd_null_median'] = round(fineBehavioral.nullMedianJsdBits, 4);
  metrics['fp_fine_jsd_excess'] = round(fineBehavioral.excessJsdBits, 4);
  metrics['fp_fine_jsd_p'] = round(fineBehavioral.pValue, 4);
  metrics['fp_fine_jsd_p_adj'] = round(fineBehavioralPAdj, 4);
  metrics['fp_unique_main'] = mainSummary.uniqueValues;
  metrics['fp_unique_reference'] = refSummary.uniqueValues;
  metrics['fp_top1_share_main'] = round(mainSummary.top1Share, 3);
  metrics['fp_top1_share_reference'] = round(refSummary.top1Share, 3);
  metrics['fp_entropy_main'] = round(mainSummary.entropyBits, 3);
  metrics['fp_entropy_reference'] = round(refSummary.entropyBits, 3);
  metrics['fp_split_enabled'] = splitEligible ? 1 : 0;
  metrics['fp_half1_jsd_bits'] = round(half1.jsdBits, 4);
  metrics['fp_half1_excess'] = round(half1.excessJsdBits, 4);
  metrics['fp_half1_p'] = round(half1.pValue, 4);
  metrics['fp_half1_p_adj'] = half1PAdj === null ? null : round(half1PAdj, 4);
  metrics['fp_half2_jsd_bits'] = round(half2.jsdBits, 4);
  metrics['fp_half2_excess'] = round(half2.excessJsdBits, 4);
  metrics['fp_half2_p'] = round(half2.pValue, 4);
  metrics['fp_half2_p_adj'] = half2PAdj === null ? null : round(half2PAdj, 4);
  metrics['fp_fine_half1_jsd_bits'] = round(fineHalf1.jsdBits, 4);
  metrics['fp_fine_half1_excess'] = round(fineHalf1.excessJsdBits, 4);
  metrics['fp_fine_half1_p'] = round(fineHalf1.pValue, 4);
  metrics['fp_fine_half1_p_adj'] = fineHalf1PAdj === null ? null : round(fineHalf1PAdj, 4);
  metrics['fp_fine_half2_jsd_bits'] = round(fineHalf2.jsdBits, 4);
  metrics['fp_fine_half2_excess'] = round(fineHalf2.excessJsdBits, 4);
  metrics['fp_fine_half2_p'] = round(fineHalf2.pValue, 4);
  metrics['fp_fine_half2_p_adj'] = fineHalf2PAdj === null ? null : round(fineHalf2PAdj, 4);
  metrics['fp_interaction_delta'] = round(interaction.jsdDelta, 4);
  metrics['fp_interaction_abs_delta'] = round(Math.abs(interaction.jsdDelta), 4);
  metrics['fp_interaction_null_median'] = round(interaction.nullMedianAbsDelta, 4);
  metrics['fp_interaction_excess'] = round(interaction.excessDelta, 4);
  // 交互指标口径：fp_interaction_p 为双侧原始 p（诊断保留），fp_interaction_p_adj 为决策使用的
  // 主向正向单侧 Holm 校正 p（与 fp_interaction_p_pos_adj 同值）；负向（参考漂移）p_adj 单列于 _ref_neg_p_adj。
  metrics['fp_interaction_p'] = round(interaction.pValue, 4);
  metrics['fp_interaction_p_adj'] = interactionPAdj === null ? null : round(interactionPAdj, 4);
  metrics['fp_interaction_p_pos'] = round(interaction.pValuePositive, 4);
  metrics['fp_interaction_p_pos_adj'] = interactionPAdj === null ? null : round(interactionPAdj, 4);
  metrics['fp_interaction_excess_signed'] = round(interaction.excessSignedDelta, 4);
  metrics['fp_interaction_ref_neg_p_adj'] = refInteractionNegPAdj === null ? null : round(refInteractionNegPAdj, 4);
  metrics['fp_fine_interaction_delta'] = round(fineInteraction.jsdDelta, 4);
  metrics['fp_fine_interaction_abs_delta'] = round(Math.abs(fineInteraction.jsdDelta), 4);
  metrics['fp_fine_interaction_null_median'] = round(fineInteraction.nullMedianAbsDelta, 4);
  metrics['fp_fine_interaction_excess'] = round(fineInteraction.excessDelta, 4);
  metrics['fp_fine_interaction_p'] = round(fineInteraction.pValue, 4);
  metrics['fp_fine_interaction_p_adj'] = fineInteractionPAdj === null ? null : round(fineInteractionPAdj, 4);
  metrics['fp_fine_interaction_p_pos'] = round(fineInteraction.pValuePositive, 4);
  metrics['fp_fine_interaction_p_pos_adj'] = fineInteractionPAdj === null ? null : round(fineInteractionPAdj, 4);
  metrics['fp_fine_interaction_excess_signed'] = round(fineInteraction.excessSignedDelta, 4);
  metrics['fp_fine_interaction_ref_neg_p_adj'] = fineRefInteractionNegPAdj === null ? null : round(fineRefInteractionNegPAdj, 4);
  metrics['fp_split_jsd_main'] = round(splitMain.jsdBits, 4);
  metrics['fp_split_excess_main'] = round(splitMain.excessJsdBits, 4);
  metrics['fp_split_p_main'] = round(splitMain.pValue, 4);
  metrics['fp_split_jsd_reference'] = round(splitRef.jsdBits, 4);
  metrics['fp_split_excess_reference'] = round(splitRef.excessJsdBits, 4);
  metrics['fp_split_p_reference'] = round(splitRef.pValue, 4);
  metrics['fp_split_excess_reference_coarse'] = round(splitRefCoarse.excessJsdBits, 4);
  metrics['fp_split_p_reference_coarse'] = round(splitRefCoarse.pValue, 4);
  metrics['fp_coarse_halves_replicate'] = coarseHalvesReplicate ? 1 : 0;
  metrics['fp_fine_halves_replicate'] = fineHalvesReplicate ? 1 : 0;
  metrics['fp_unstable'] = unstableMain ? 1 : 0;
  metrics['fp_reference_unstable'] = referenceUnstable ? 1 : 0;
  metrics['fp_ref_self_drift_strong'] = refSelfDriftStrong ? 1 : 0;
  metrics['fp_half_strong_any'] = halfStrongAny ? 1 : 0;
  metrics['fp_half_asymmetry_strong'] = halfAsymmetryStrong ? 1 : 0;
  metrics['fp_routing_split'] = splitRouting ? 1 : 0;
  metrics['fp_halves_replicate'] = bothHalvesReplicate ? 1 : 0;
  metrics['fp_effect_resolution'] = effectFine ? 'fine' : 'coarse';
  metrics['fp_routing_resolution'] = routingFine ? 'fine' : 'coarse';

  const combinedIds = [...sampled.evidenceIds, ...logprob.evidenceIds];
  const failMismatch = !behaviorContaminated && strongEffect && (logprobDivergent || bothHalvesReplicate);
  const failMixed =
    !behaviorContaminated &&
    splitRouting &&
    logprobDivergent &&
    !(strongEffect && bothHalvesReplicate);
  const findings: Finding[] = [];

  const baseSummary =
    `随机数十位桶（${FP_STAT_BINS} 桶）分布 JSD ${behavioral.jsdBits.toFixed(3)} bits（零假设中位 ${behavioral.nullMedianJsdBits.toFixed(3)}、超额 ${behavioral.excessJsdBits.toFixed(3)}，` +
    `p=${behavioral.pValue.toFixed(4)}、Holm 校正 p=${behavioralPAdj.toFixed(4)}，主 ${mainUsable.length} / 参考 ${refUsable.length} 样本）；` +
    `同期配对分半：前半 JSD ${half1.jsdBits.toFixed(3)} / 超额 ${half1.excessJsdBits.toFixed(3)}（p_adj=${formatP(half1PAdj)}）、` +
    `后半 JSD ${half2.jsdBits.toFixed(3)} / 超额 ${half2.excessJsdBits.toFixed(3)}（p_adj=${formatP(half2PAdj)}）；` +
    `主向交互 Δ=${interaction.jsdDelta.toFixed(3)}（有符号超额 ${interaction.excessSignedDelta.toFixed(3)}，正向 p_adj=${formatP(interactionPAdj)}，负向 p_adj=${formatP(refInteractionNegPAdj)}）；` +
    `100 桶细粒度诊断：整体 JSD ${fineBehavioral.jsdBits.toFixed(3)} / 超额 ${fineBehavioral.excessJsdBits.toFixed(3)}（p_adj=${fineBehavioralPAdj.toFixed(4)}），` +
    `主向交互 Δ=${fineInteraction.jsdDelta.toFixed(3)}（有符号超额 ${fineInteraction.excessSignedDelta.toFixed(3)}，正向 p_adj=${formatP(fineInteractionPAdj)}，负向 p_adj=${formatP(fineRefInteractionNegPAdj)}）；` +
    `logprob ${logprob.supported ? `偏离=${logprobDivergent ? '是' : '否'}、可比 ${logprob.comparable}、首 token 一致率 ${(logprob.agreement * 100).toFixed(0)}%` : '不可用'}`;

  // 参考端点自身漂移显著（强显著自漂移，或显著大于主端点）：参考不再是稳定基线，此时任何主/参考分布差异都不能归罪主端点。
  // 返回 insufficient（score=null）并在 level=warn 披露，避免给无过错主端点扣指纹分；污染场景走既有污染告警分支。
  if (referenceUnstable && !behaviorContaminated) {
    const refUnstableCause = refSelfDriftStrong
      ? '参考端点自身前后半段分布漂移强显著（p ≤ 0.01 且超额 ≥ 0.10），参考基线不稳定'
      : '参考端点前后半段分布漂移显著大于主端点，参考基线不稳定';
    const refSelfDriftDetail =
      `参考自身半段差异：十位桶 p=${splitRefCoarse.pValue.toFixed(4)}、超额 ${splitRefCoarse.excessJsdBits.toFixed(3)}；` +
      `100 桶 p=${splitRef.pValue.toFixed(4)}、超额 ${splitRef.excessJsdBits.toFixed(3)}`;
    findings.push({
      level: 'warn',
      message:
        `${refUnstableCause}（十位桶交互 Δ=${interaction.jsdDelta.toFixed(3)}，` +
        `有符号超额 ${interaction.excessSignedDelta.toFixed(3)}，负向 p_adj=${formatP(refInteractionNegPAdj)}；` +
        `100 桶 Δ=${fineInteraction.jsdDelta.toFixed(3)}，有符号超额 ${fineInteraction.excessSignedDelta.toFixed(3)}，` +
        `负向 p_adj=${formatP(fineRefInteractionNegPAdj)}；${refSelfDriftDetail}）。` +
        (logprobDivergent ? 'logprob 首 token 分布虽偏离，但在参考基线自身漂移时无法区分是主端点替换还是参考端点切换/漂移。' : '') +
        `${baseSummary}。本次不作主端点模型/路由定罪，也不计主端点指纹分（insufficient 不进入几何均值权重分母，但仍计入评分覆盖率分母，覆盖率过低时可能不出总分）；建议换稳定参考端点复测。`,
      evidenceIds: combinedIds,
    });
    if (logprobDisclosure !== null) findings.push(logprobDisclosure);
    if (sampleDisclosure !== null) findings.push(sampleDisclosure);
    metrics['fp_verdict'] = 'insufficient';
    return {
      id: 'fingerprint',
      status: 'insufficient',
      score: null,
      level: 'warn',
      headline: refSelfDriftStrong
        ? '参考端点自身前后半段漂移强显著（参考基线不稳定）：不作主端点裁决、不扣分'
        : '参考端点自身前后半段漂移显著大于主端点（参考基线不稳定）：不作主端点裁决、不扣分',
      findings,
      metrics,
    };
  }

  if (failMismatch || failMixed) {
    // 混合路由（主向同期交互显著 + 半段不对称 + logprob 同步偏离）比泛化 mismatch 更具体，优先标注 mixed_routing。
    const mixed = failMixed;
    const reason = failMixed
      ? '主端点前后半段分布分裂且仅一半偏离参考端点，同时 logprob 首 token 分布偏离'
      : logprobDivergent && !bothHalvesReplicate
        ? '行为分布显著偏离且 logprob 首 token 分布/概率质量同步偏离（双证据）'
        : bothHalvesReplicate && !logprobDivergent
          ? '行为分布显著偏离且前后半段独立复现'
          : '行为分布显著偏离，前后半段独立复现且 logprob 首 token 分布同步偏离（双证据）';
    findings.push({
      level: 'fail',
      message:
        `随机数行为分布与参考端点显著不一致：${reason}。${baseSummary}。` +
        '提示该端点疑似替换了模型/权重，或按请求路由到不同后端（混合路由）。',
      evidenceIds: combinedIds,
    });
    if (logprobDisclosure !== null) findings.push(logprobDisclosure);
    if (sampleDisclosure !== null) findings.push(sampleDisclosure);
    metrics['fp_verdict'] = mixed ? 'mixed_routing' : 'mismatch';
    return {
      id: 'fingerprint',
      status: 'ok',
      score: mixed ? 40 : 30,
      level: 'fail',
      headline: mixed
        ? `疑似混合路由：主端点前后半段分布分裂且 logprob 与参考端点偏离（${routingBins} 桶 JSD ${routingJsdBits.toFixed(3)} bits）`
        : `随机数分布与参考端点显著不一致（${effectBins} 桶 JSD ${effectJsdBits.toFixed(3)} bits，p_adj=${effectPAdj.toFixed(4)}）${logprobDivergent ? '且 logprob 分布偏离' : '且前后半段独立复现'}：疑似模型/权重被替换`,
      findings,
      metrics,
    };
  }

  if (splitRouting && !behaviorContaminated) {
    findings.push({
      level: 'warn',
      message:
        `疑似混合路由/权重分裂：主端点相对参考端点出现额外的正向时间相关分布变化（十位桶交互 Δ ${interaction.jsdDelta.toFixed(3)}、` +
        `有符号超额 ${interaction.excessSignedDelta.toFixed(3)}，正向 p_adj=${formatP(interactionPAdj)}；100 桶交互 Δ ${fineInteraction.jsdDelta.toFixed(3)}、` +
        `有符号超额 ${fineInteraction.excessSignedDelta.toFixed(3)}，正向 p_adj=${formatP(fineInteractionPAdj)}），` +
        `且同一分辨率下仅有一半显著偏离参考端点（十位桶前半/后半 p_adj=${formatP(half1PAdj)}/${formatP(half2PAdj)}；` +
        `100 桶前半/后半 p_adj=${formatP(fineHalf1PAdj)}/${formatP(fineHalf2PAdj)}）。${baseSummary}。` +
        '常见于按比例/按时间把部分流量路由到不同权重；建议增加样本复测。',
      evidenceIds: combinedIds,
    });
    if (logprobDisclosure !== null) findings.push(logprobDisclosure);
    if (sampleDisclosure !== null) findings.push(sampleDisclosure);
    metrics['fp_verdict'] = 'mixed_routing';
    return {
      id: 'fingerprint',
      status: 'ok',
      score: 55,
      level: 'warn',
      headline: `疑似混合路由/权重分裂：主端点前后半段分布不一致且仅一半偏离参考端点（${routingBins} 桶 JSD ${routingJsdBits.toFixed(3)} bits）`,
      findings,
      metrics,
    };
  }

  if (strongEffect || warnEffect || logprobDivergent || unstableMain || behaviorContaminated) {
    const reasons: string[] = [];
    if (behaviorContaminated) {
      reasons.push(
        `行为采样受污染（主/参考 temperature 被剥除 ${sampled.tempDroppedMain}/${sampled.tempDroppedRef} 次，` +
          `唯一取值 ${mainSummary.uniqueValues}/${refSummary.uniqueValues} 个）：疑似中转响应缓存或网关参数改写，行为分布差异不归因于权重`,
      );
    }
    if (strongEffect || warnEffect) reasons.push(`随机数分布与参考端点存在${strongEffect ? '强' : '中等'}偏差`);
    if (logprobDivergent) reasons.push('logprob 首 token 分布偏离');
    if (unstableMain) reasons.push('主端点前后半段变化显著大于参考端点（相对参考路由不稳定）');
    // 污染场景下仍须披露参考基线不稳（此时 early insufficient 分支被污染门跳过），否则报告会漏掉「参考不可作定罪依据」。
    if (referenceUnstable) reasons.push('参考端点自身前后半段漂移强显著（参考基线不稳，行为差异不归因于主端点）');
    const detail = behaviorContaminated
      ? '存在采样污染，行为维度不作定罪依据'
      : reasons.length === 1 && !logprobDivergent
        ? '仅单一维度或未复现的分布偏差，不作定罪'
        : reasons.length === 1 && logprobDivergent
          ? '仅 logprob 维度偏离，不作定罪'
          : '多项提示异常但未满足“双证据/半段复现”定罪条件，不作定罪';
    findings.push({
      level: 'warn',
      message: `专业统计指纹发现异常但未定罪：${reasons.join('、')}。${baseSummary}。${detail}（warn 分项分仍参与总分聚合）。`,
      evidenceIds: combinedIds,
    });
    if (logprobDisclosure !== null) findings.push(logprobDisclosure);
    if (sampleDisclosure !== null) findings.push(sampleDisclosure);
    metrics['fp_verdict'] = 'inconclusive';
    return {
      id: 'fingerprint',
      status: 'ok',
      score: 65,
      level: 'warn',
      headline: `专业统计指纹警告：${reasons.join('、').slice(0, 120)}（未达定罪门槛，判 warn）`,
      findings,
      metrics,
    };
  }

  // 半段级强显著偏离但主向交互不显著：既不能归责主端点（交互才是归责证据），也不能判「一致」。
  // 判 inconclusive（warn 65）而非 match/pass 100，避免报告出现「某一半段 p_adj ≤ 0.01 却判一致」的自相矛盾。
  if (halfStrongAny) {
    findings.push({
      level: 'warn',
      message:
        `专业统计指纹未定罪但存在半段级显著偏离：${halfAsymmetryStrong ? '同一分辨率下仅一半段' : '存在半段'}与参考端点强显著偏离` +
        `（十位桶前半/后半 p_adj=${formatP(half1PAdj)}/${formatP(half2PAdj)}、超额 ${half1.excessJsdBits.toFixed(3)}/${half2.excessJsdBits.toFixed(3)}；` +
        `100 桶前半/后半 p_adj=${formatP(fineHalf1PAdj)}/${formatP(fineHalf2PAdj)}、超额 ${fineHalf1.excessJsdBits.toFixed(3)}/${fineHalf2.excessJsdBits.toFixed(3)}），` +
        `而整轮与主向同期交互均未达显著（整轮 p_adj=${behavioralPAdj.toFixed(4)}/${fineBehavioralPAdj.toFixed(4)}，交互正向 p_adj=${formatP(interactionPAdj)}/${formatP(fineInteractionPAdj)}）：` +
        `无法归责主端点，也无法排除参考端点自身时段漂移。${baseSummary}。不作定罪、不判“一致”，建议增加样本并换稳定参考端点复测。`,
      evidenceIds: combinedIds,
    });
    if (logprobDisclosure !== null) findings.push(logprobDisclosure);
    if (sampleDisclosure !== null) findings.push(sampleDisclosure);
    metrics['fp_verdict'] = 'inconclusive';
    return {
      id: 'fingerprint',
      status: 'ok',
      score: 65,
      level: 'warn',
      headline: '统计指纹存在半段级显著偏离但整轮与主向交互不显著（未达定罪门槛，判 warn）',
      findings,
      metrics,
    };
  }

  findings.push({
    level: 'info',
    message:
      `统计指纹与参考端点一致：${baseSummary}。主端点唯一取值 ${mainSummary.uniqueValues} 个、top1 占比 ${(mainSummary.top1Share * 100).toFixed(0)}%；` +
      `参考端点唯一取值 ${refSummary.uniqueValues} 个、top1 占比 ${(refSummary.top1Share * 100).toFixed(0)}%。` +
      '该证据支持同模型/同权重或差异很小的量化部署，但单次运行不能证明身份。',
    evidenceIds: combinedIds,
  });
  if (logprobDisclosure !== null) findings.push(logprobDisclosure);
  if (sampleDisclosure !== null) findings.push(sampleDisclosure);
  metrics['fp_verdict'] = 'match';
  return {
    id: 'fingerprint',
    status: 'ok',
    score: 100,
    level: 'pass',
    headline: `随机数分布与参考端点一致（${effectBins} 桶 JSD ${effectJsdBits.toFixed(3)} bits，p_adj=${effectPAdj.toFixed(4)}）`,
    findings,
    metrics,
  };
}
