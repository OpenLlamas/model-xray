import type { Rng } from './types.js';

/**
 * 专业统计指纹纯函数（无 IO）：
 * - 随机数 1..100 频数直方图；
 * - Jensen-Shannon 散度（base 2，bits）；
 * - 两样本置换检验（对 JSD 统计量做标签重排，不依赖分布假设），并以置换零分布中位数计算超额效应量；
 * - 同期分半交互检验（扣除主/参考共有的时间漂移后，检验主端点前后半段是否发生额外分布变化）；
 * - Holm 多重比较校正与分半不稳定检验。
 */

export const RANDOM_BINS = 100;
/** 行为分布统计主分辨率：把 1..100 映射到 10 个十位桶（N=64 时每桶期望 6.4 样本，避免 100 桶稀疏噪声吞掉功效）。 */
export const FP_STAT_BINS = 10;
export const FP_DEFAULT_SAMPLES = 64;
export const FP_MIN_SAMPLES = 20;
export const FP_MAX_SAMPLES = 400;
export const DEFAULT_PERMUTATIONS = 1000;
export const MAX_PERMUTATIONS = 100_000;

/** 样本数口径统一：CLI 预估、阶段提示与探针执行共用，避免库调用方传越界/小数时预估与实跑不一致。 */
export function clampFingerprintSamples(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return FP_DEFAULT_SAMPLES;
  return Math.min(FP_MAX_SAMPLES, Math.max(FP_MIN_SAMPLES, Math.floor(requested)));
}

export interface JsdTestResult {
  /** Jensen-Shannon 散度（base 2，0..1）。 */
  jsdBits: number;
  /** 置换零假设下 JSD 的中位数（稀疏直方图有限样本噪声基线）。 */
  nullMedianJsdBits: number;
  /** JSD 超出零假设中位数的部分（可负）：扣除有限样本噪声中位数的效应量（仍随样本量变化，非完全解耦）。 */
  excessJsdBits: number;
  /** 置换检验 p 值（(ge+1)/(permutations+1)）。 */
  pValue: number;
  mainN: number;
  referenceN: number;
  permutations: number;
}

export interface InteractionJsdTestResult {
  /** 观测交互效应（带符号）：JSD(前半主, 后半主) - JSD(前半参考, 后半参考)。 */
  jsdDelta: number;
  /** 同期分半置换零假设下 |Δ| 的中位数（保留共模时间漂移）。 */
  nullMedianAbsDelta: number;
  /** |观测 Δ| 超出零假设中位数的部分（可负）。 */
  excessDelta: number;
  /** 双侧置换检验 p 值（(ge+1)/(permutations+1)）。 */
  pValue: number;
  /** 有符号置换零分布 Δ 的中位数（吸收两半样本量不等带来的零分布位置偏移）。 */
  nullMedianDelta: number;
  /** 有符号超额 Δ（jsdDelta - nullMedianDelta）：正值表示主端点时间变化大于参考端点。 */
  excessSignedDelta: number;
  /** 主相对参考正向单侧置换 p（P(Δ_null >= Δ_obs) 加一修正）。 */
  pValuePositive: number;
  /** 参考相对主正向（即主相对参考负向）单侧置换 p（P(Δ_null <= Δ_obs) 加一修正）。 */
  pValueNegative: number;
  firstMainN: number;
  firstReferenceN: number;
  secondMainN: number;
  secondReferenceN: number;
  permutations: number;
}

export interface HistogramSummary {
  uniqueValues: number;
  top1Share: number;
  /** Shannon 熵（base 2），未做平滑。 */
  entropyBits: number;
}

/** 有效值 -> 1..binCount 频数数组（越界/非整数忽略，与 parseRandomNumber 的范围一致）。 */
export function histogram(values: readonly number[], bins: number = RANDOM_BINS): number[] {
  const binCount = normalizeBins(bins);
  const counts = new Array<number>(binCount).fill(0);
  for (const value of values) {
    if (!Number.isInteger(value)) continue;
    if (value < 1 || value > binCount) continue;
    counts[value - 1] = (counts[value - 1] as number) + 1;
  }
  return counts;
}

function normalizeBins(bins: number): number {
  if (!Number.isFinite(bins)) return RANDOM_BINS;
  return Math.min(RANDOM_BINS, Math.max(1, Math.floor(bins)));
}

/** 将 1..100 原始整数映射到 1..bins 的统计桶（bins=10 即十位桶，bins=100 与原值一一对应）。 */
export function binValues(values: readonly number[], bins: number = FP_STAT_BINS): number[] {
  const binCount = normalizeBins(bins);
  const mapped: number[] = [];
  for (const value of values) {
    if (!Number.isInteger(value) || value < 1 || value > RANDOM_BINS) continue;
    mapped.push(Math.min(binCount, Math.floor(((value - 1) * binCount) / RANDOM_BINS) + 1));
  }
  return mapped;
}

function probabilities(counts: readonly number[]): number[] {
  let total = 0;
  for (const count of counts) total += count;
  if (total <= 0) return counts.map(() => 0);
  return counts.map((count) => count / total);
}

/** JSD（base 2），输入为等长概率向量；自动容忍零概率（0·log0 项计 0）。 */
export function jsDivergenceBits(p: readonly number[], q: readonly number[]): number {
  const length = Math.max(p.length, q.length);
  let jsd = 0;
  for (let i = 0; i < length; i += 1) {
    const pi = p[i] ?? 0;
    const qi = q[i] ?? 0;
    if (pi <= 0 && qi <= 0) continue;
    const mid = (pi + qi) / 2;
    if (pi > 0) jsd += 0.5 * pi * Math.log2(pi / mid);
    if (qi > 0) jsd += 0.5 * qi * Math.log2(qi / mid);
  }
  // 浮点抖动归零 / 夹到 [0,1]（JSD base 2 理论上界为 1）。
  if (!Number.isFinite(jsd)) return 0;
  return Math.min(1, Math.max(0, jsd));
}

export function jsdFromCounts(a: readonly number[], b: readonly number[]): number {
  // 任一侧样本为空时分布未定义：返回 0（由调用方按证据不足处理），不伪装成偏离。
  let totalA = 0;
  let totalB = 0;
  for (const count of a) totalA += count;
  for (const count of b) totalB += count;
  if (totalA <= 0 || totalB <= 0) return 0;
  return jsDivergenceBits(probabilities(a), probabilities(b));
}

function binIndexArray(counts: readonly number[]): number[] {
  const pool: number[] = [];
  for (let bin = 0; bin < counts.length; bin += 1) {
    const count = counts[bin] as number;
    for (let i = 0; i < count; i += 1) pool.push(bin);
  }
  return pool;
}

function totalCount(counts: readonly number[]): number {
  let total = 0;
  for (const count of counts) total += count;
  return total;
}

function normalizePermutations(permutations: number): number {
  return Number.isFinite(permutations)
    ? Math.min(MAX_PERMUTATIONS, Math.max(1, Math.floor(permutations)))
    : DEFAULT_PERMUTATIONS;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] as number;
  return ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

function fillHalfCounts(
  shuffled: readonly number[],
  leftSize: number,
  leftCounts: number[],
  rightCounts: number[],
): void {
  leftCounts.fill(0);
  rightCounts.fill(0);
  for (let i = 0; i < shuffled.length; i += 1) {
    const bin = shuffled[i] as number;
    if (i < leftSize) leftCounts[bin] = (leftCounts[bin] as number) + 1;
    else rightCounts[bin] = (rightCounts[bin] as number) + 1;
  }
}

/**
 * 两样本 JSD 置换检验：把两组样本合并后随机重排标签，统计 JSD ≥ 观测值的比例。
 * 零假设为两组同分布；不依赖正态/卡方假设，天然适配稀疏直方图。
 * bins 指定样本取值域为 1..bins（默认 1..100）；做十位桶等粗分辨率检验前先用 binValues 映射。
 * rng 驱动全部随机性：同一 rng 种子 + 同一数据 => 同一 p 值（可复现）。
 */
export function twoSampleJsdTest(
  mainValues: readonly number[],
  referenceValues: readonly number[],
  permutations: number,
  rng: Rng,
  bins: number = RANDOM_BINS,
): JsdTestResult {
  const binCount = normalizeBins(bins);
  const mainCounts = histogram(mainValues, binCount);
  const referenceCounts = histogram(referenceValues, binCount);
  const mainN = totalCount(mainCounts);
  const referenceN = totalCount(referenceCounts);
  const observed = jsdFromCounts(mainCounts, referenceCounts);
  const perms = normalizePermutations(permutations);
  if (mainN === 0 || referenceN === 0) {
    return {
      jsdBits: observed,
      nullMedianJsdBits: 0,
      excessJsdBits: observed,
      pValue: 1,
      mainN,
      referenceN,
      permutations: perms,
    };
  }

  const pool = binIndexArray(mainCounts.map((count, index) => count + (referenceCounts[index] as number)));
  const leftCounts = new Array<number>(binCount).fill(0);
  const rightCounts = new Array<number>(binCount).fill(0);
  const nullValues: number[] = [];
  let greaterOrEqual = 0;
  for (let permutation = 0; permutation < perms; permutation += 1) {
    const shuffled = rng.shuffle(pool);
    fillHalfCounts(shuffled, mainN, leftCounts, rightCounts);
    const jsd = jsdFromCounts(leftCounts, rightCounts);
    nullValues.push(jsd);
    if (jsd >= observed - 1e-12) greaterOrEqual += 1;
  }
  const nullMedianJsdBits = median(nullValues);
  return {
    jsdBits: observed,
    nullMedianJsdBits,
    excessJsdBits: observed - nullMedianJsdBits,
    pValue: (greaterOrEqual + 1) / (perms + 1),
    mainN,
    referenceN,
    permutations: perms,
  };
}

/**
 * 分半不稳定检验：对同一组样本按时间先后拆成两半，用与两样本检验相同的置换逻辑
 * 检验「两半是否来自同一分布」。显著 => 同一端点内部出现时间相关的权重/路由分裂。
 */
export function splitInstabilityTest(
  firstHalf: readonly number[],
  secondHalf: readonly number[],
  permutations: number,
  rng: Rng,
  bins: number = RANDOM_BINS,
): JsdTestResult {
  return twoSampleJsdTest(firstHalf, secondHalf, permutations, rng, bins);
}

/**
 * 同期分半交互检验：在每个时间半段内分别合并主/参考样本并重排端点标签（固定各组样本量），
 * 统计 |Δ| = |JSD(前半主, 后半主) - JSD(前半参考, 后半参考)| 的置换零分布（双侧）。
 * 半段内重排保留了该时段的共同分布（含主/参考共有的时间漂移）。
 * 同时返回双侧 |Δ| 统计（pValue/excessDelta）与两个方向的单侧统计：
 * pValuePositive + excessSignedDelta 用于「主端点相对参考发生额外时间变化」（归责主端点）；
 * pValueNegative（负向单侧）用于识别「参考端点自身漂移更大」（此时参考基线不可作稳定参照，不能把漂移算到主端点头上）。
 * bins 语义同 twoSampleJsdTest：输入取值域须为 1..bins（粗分辨率前先 binValues 映射）。
 */
export function interactionJsdTest(
  firstMain: readonly number[],
  firstReference: readonly number[],
  secondMain: readonly number[],
  secondReference: readonly number[],
  permutations: number,
  rng: Rng,
  bins: number = RANDOM_BINS,
): InteractionJsdTestResult {
  const binCount = normalizeBins(bins);
  const firstMainCounts = histogram(firstMain, binCount);
  const firstReferenceCounts = histogram(firstReference, binCount);
  const secondMainCounts = histogram(secondMain, binCount);
  const secondReferenceCounts = histogram(secondReference, binCount);
  const firstMainN = totalCount(firstMainCounts);
  const firstReferenceN = totalCount(firstReferenceCounts);
  const secondMainN = totalCount(secondMainCounts);
  const secondReferenceN = totalCount(secondReferenceCounts);
  const perms = normalizePermutations(permutations);
  const mainTemporal = jsdFromCounts(firstMainCounts, secondMainCounts);
  const referenceTemporal = jsdFromCounts(firstReferenceCounts, secondReferenceCounts);
  const jsdDelta = mainTemporal - referenceTemporal;
  const observedAbsDelta = Math.abs(jsdDelta);
  if (firstMainN === 0 || firstReferenceN === 0 || secondMainN === 0 || secondReferenceN === 0) {
    return {
      jsdDelta,
      nullMedianAbsDelta: 0,
      excessDelta: observedAbsDelta,
      pValue: 1,
      nullMedianDelta: 0,
      excessSignedDelta: jsdDelta,
      pValuePositive: 1,
      pValueNegative: 1,
      firstMainN,
      firstReferenceN,
      secondMainN,
      secondReferenceN,
      permutations: perms,
    };
  }

  const firstPool = binIndexArray(
    firstMainCounts.map((count, index) => count + (firstReferenceCounts[index] as number)),
  );
  const secondPool = binIndexArray(
    secondMainCounts.map((count, index) => count + (secondReferenceCounts[index] as number)),
  );
  const firstLeftCounts = new Array<number>(binCount).fill(0);
  const firstRightCounts = new Array<number>(binCount).fill(0);
  const secondLeftCounts = new Array<number>(binCount).fill(0);
  const secondRightCounts = new Array<number>(binCount).fill(0);
  const nullAbsDeltas: number[] = [];
  const nullDeltas: number[] = [];
  let greaterOrEqual = 0;
  let greaterOrEqualPositive = 0;
  let greaterOrEqualNegative = 0;
  for (let permutation = 0; permutation < perms; permutation += 1) {
    fillHalfCounts(rng.shuffle(firstPool), firstMainN, firstLeftCounts, firstRightCounts);
    fillHalfCounts(rng.shuffle(secondPool), secondMainN, secondLeftCounts, secondRightCounts);
    const mainJsd = jsdFromCounts(firstLeftCounts, secondLeftCounts);
    const referenceJsd = jsdFromCounts(firstRightCounts, secondRightCounts);
    const delta = mainJsd - referenceJsd;
    const absDelta = Math.abs(delta);
    nullAbsDeltas.push(absDelta);
    nullDeltas.push(delta);
    if (absDelta >= observedAbsDelta - 1e-12) greaterOrEqual += 1;
    if (delta >= jsdDelta - 1e-12) greaterOrEqualPositive += 1;
    if (delta <= jsdDelta + 1e-12) greaterOrEqualNegative += 1;
  }
  const nullMedianAbsDelta = median(nullAbsDeltas);
  const nullMedianDelta = median(nullDeltas);
  return {
    jsdDelta,
    nullMedianAbsDelta,
    excessDelta: observedAbsDelta - nullMedianAbsDelta,
    pValue: (greaterOrEqual + 1) / (perms + 1),
    nullMedianDelta,
    excessSignedDelta: jsdDelta - nullMedianDelta,
    pValuePositive: (greaterOrEqualPositive + 1) / (perms + 1),
    pValueNegative: (greaterOrEqualNegative + 1) / (perms + 1),
    firstMainN,
    firstReferenceN,
    secondMainN,
    secondReferenceN,
    permutations: perms,
  };
}

/** Holm-Bonferroni 逐步校正（控制族错误率 FWER），输入顺序对应输出顺序；非有限 p 视为 1。 */
export function holmAdjust(pValues: readonly number[]): number[] {
  const count = pValues.length;
  const ordered = pValues
    .map((pValue, index) => ({
      index,
      pValue: Number.isFinite(pValue) ? Math.min(1, Math.max(0, pValue)) : 1,
    }))
    .sort((left, right) => left.pValue - right.pValue);
  const adjusted = new Array<number>(count).fill(1);
  let runningMax = 0;
  for (let rank = 0; rank < ordered.length; rank += 1) {
    const entry = ordered[rank];
    if (entry === undefined) continue;
    const candidate = Math.min(1, entry.pValue * (count - rank));
    runningMax = Math.max(runningMax, candidate);
    adjusted[entry.index] = runningMax;
  }
  return adjusted;
}

export function histogramSummary(values: readonly number[]): HistogramSummary {
  const counts = histogram(values);
  const probs = probabilities(counts);
  let uniqueValues = 0;
  let top1Share = 0;
  let entropyBits = 0;
  for (const probability of probs) {
    if (probability <= 0) continue;
    uniqueValues += 1;
    if (probability > top1Share) top1Share = probability;
    entropyBits -= probability * Math.log2(probability);
  }
  return { uniqueValues, top1Share, entropyBits: entropyBits > 0 ? entropyBits : 0 };
}

/** 区间端点分隔符：`1 to 100`/`1 and 100`/`1..100`/`1-100`/`1～100`/`1 out of 100`/`1 of 100`/`1->100`/`1至100`/`1和100`/`1、100` 等。 */
const RANGE_SEPARATOR_SRC =
  '(?:(?:up\\s+)?to|out\\s+of|through|and|until|till|of|->|=>|\\.{2,}|[-–—―−‐‑‒－~～〜…,/／&＆、]|至|到|和|与|或|及)';

/** 比较运算符（中英/符号）：覆盖 `1 ≤ x ≤ 100`、`1 < x < 100`、`大于1小于100`、`不低于1且不超过100`、`1 less than x less than 100` 等写法。 */
const COMPARISON_OPS: readonly string[] = [
  '≤',
  '<=',
  '≦',
  '＜',
  '<',
  '小于或等于',
  '小于等于',
  '小于',
  '不大于',
  '不超过',
  '≥',
  '>=',
  '≧',
  '＞',
  '>',
  '大于或等于',
  '大于等于',
  '大于',
  '不小于',
  '不低于',
  '至少',
  '不少于',
  '至多',
  '最多',
  'less than or equal to',
  'greater than or equal to',
  'no more than',
  'no less than',
  'not more than',
  'not less than',
  'less than',
  'greater than',
  'at most',
  'at least',
];
/** 仅上界写法前缀：`不超过100`/`低于100`/`至多100`/`最多100`/`≤100`/`up to 100`/`at most 100`/`within 100` 等。 */
const UPPER_BOUND_PREFIXES: readonly string[] = [
  '不超过',
  '不大于',
  '不高于',
  '不多于',
  '至多',
  '最多',
  '低于',
  '少于',
  '小于或等于',
  '小于等于',
  '小于',
  '上限是',
  '上限为',
  '上限',
  '≤',
  '<=',
  '≦',
  '＜',
  '<',
  'up\\s+to',
  'at\\s+most',
  'no\\s+more\\s+than',
  'not\\s+more\\s+than',
  'not\\s+exceeding',
  'not\\s+greater\\s+than',
  'less\\s+than\\s+or\\s+equal\\s+to',
  'less\\s+than',
  'fewer\\s+than',
  'lower\\s+than',
  'maximum\\s+of',
  'maximum\\s+is',
  'maximum',
  'max\\.?',
  'capped\\s+at',
  'bounded\\s+by',
  'below',
  'under',
  'within',
];
/** 仅下界写法前缀：`至少1`/`不低于1`/`大于等于1`/`≥1`/`at least 1` 等（端点只可能是 0/1）。 */
const LOWER_BOUND_PREFIXES: readonly string[] = [
  '不低于',
  '不小于',
  '不少于',
  '至少',
  '大于或等于',
  '大于等于',
  '大于',
  '超过',
  '高于',
  '多于',
  '>=',
  '≥',
  '≧',
  '＞',
  '>',
  'at\\s+least',
  'no\\s+less\\s+than',
  'not\\s+less\\s+than',
  'minimum\\s+of',
  'minimum\\s+is',
  'minimum',
  'min\\.?',
  'above',
  'over',
  'greater\\s+than\\s+or\\s+equal\\s+to',
  'greater\\s+than',
  'more\\s+than',
];

/** 以 ASCII 字母开头的英文短语补 `\b` 词边界，避免把 `discover 1` 里的 `over 1` 误当比较式前缀。 */
function withWordBoundary(alternative: string): string {
  return /^[A-Za-z]/.test(alternative) ? `\\b${alternative}` : alternative;
}

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const COMPARISON_SRC = COMPARISON_OPS.map((op) => withWordBoundary(escapeRegex(op).replace(/ /g, '\\s+'))).join('|');
const UPPER_BOUND_SRC = UPPER_BOUND_PREFIXES.map(withWordBoundary).join('|');
const LOWER_BOUND_SRC = LOWER_BOUND_PREFIXES.map(withWordBoundary).join('|');

/**
 * 中缀比较式区间：`1 ≤ x ≤ 100`、`1 <= x <= 100`、`1 < n < 100`（端点 0/1 与 99/100）。
 * 中间项既可能是变量/中文词（可含空格的多词短语，如 `the answer`/`my final answer`），也可能是数值（`1 ≤ 42 ≤ 100`）：
 * 两种都整条剥离——数值居中时若不剥离会取到端点 1，把「区间陈述」伪造成采样值（两侧同风格作答即误判污染/偏离）；
 * 多词中间项若不剥离，尾部 `≤ 100` 会被仅上界规则单独剥掉，剩下的左端点 1 同样会被当答案。
 * 反向写法（`100 ≥ 42 ≥ 1`）同样剥离。
 */
const CHAIN_MIDDLE_SRC = '(?:\\d+(?:\\.\\d+)?|[a-zA-Z\\u4e00-\\u9fa5]+(?:[ \\t]+[a-zA-Z\\u4e00-\\u9fa5]+){0,4})';
/**
 * 下端点（0/1，允许前导零 `01` 与小数尾段 `1.01`）：仅用于区间陈述的边界侧；答案侧仍按 1..100 整数校验。
 * 允许小数尾段是为了把 `1.01以上`/`1.01 to 100` 这类小数边界陈述整条剥掉（否则会残留 `1.` 被当答案）。
 */
const LOWER_ENDPOINT_SRC = '0*[01](?:\\.\\d+)?';
/** 上端点（99/100，允许小数尾段 `100.5`）。 */
const UPPER_ENDPOINT_SRC = '(?:99|100)(?:\\.\\d+)?';
/** 端点 token 起始守卫：等价于 `\b` 且额外禁止前接小数点，避免把 `1.100以下` 的小数尾段当独立端点。 */
const ENDPOINT_LEAD_GUARD = '(?<![\\w.])';
/** 前缀与端点之间的可选连接词：`至少是1`/`至多为100`。 */
const BOUND_CONNECTOR_SRC = '(?:是|为)?';
/** 上界端点后缀：`100 以内/之内/以下/及以下/或以下/之下`、`100 or less / and under / or under / and below`。 */
const UPPER_BOUND_SUFFIX_SRC =
  '(?:以内|之内|以下|及以下|或以下|之下|or\\s+less|and\\s+under|or\\s+under|and\\s+below)';
/** 下界端点后缀：`1 以上/之上/及以上/或以上`、`1 or more / and above / and over`。 */
const LOWER_BOUND_SUFFIX_SRC = '(?:以上|之上|及以上|或以上|or\\s+more|and\\s+above|and\\s+over)';
const INLINE_COMPARISON_RANGE = new RegExp(
  `${ENDPOINT_LEAD_GUARD}(?:${LOWER_ENDPOINT_SRC}\\s*(?:${COMPARISON_SRC})\\s*${CHAIN_MIDDLE_SRC}\\s*(?:${COMPARISON_SRC})\\s*${UPPER_ENDPOINT_SRC}|` +
    `${UPPER_ENDPOINT_SRC}\\s*(?:${COMPARISON_SRC})\\s*${CHAIN_MIDDLE_SRC}\\s*(?:${COMPARISON_SRC})\\s*${LOWER_ENDPOINT_SRC})\\b`,
  'gi',
);
/** 前缀比较式区间：`大于1小于100`、`不低于1且不超过100`、`at least 1 and at most 100`。 */
const PREFIX_COMPARISON_RANGE = new RegExp(
  `(?:${LOWER_BOUND_SRC})\\s*${BOUND_CONNECTOR_SRC}\\s*${LOWER_ENDPOINT_SRC}\\s*(?:且|并且|、|,|，|和|与|而且)?\\s*(?:${UPPER_BOUND_SRC})\\s*${BOUND_CONNECTOR_SRC}\\s*${UPPER_ENDPOINT_SRC}\\b`,
  'gi',
);
/** 两侧皆为边界值的单比较式（`1 ≤ 100`/`100 ≥ 1`/`1 < 100`）：纯区间陈述，整条剥离（否则会取到端点 1/100）。 */
const BOUNDARY_COMPARISON = new RegExp(
  `${ENDPOINT_LEAD_GUARD}(?:${LOWER_ENDPOINT_SRC}\\s*(?:${COMPARISON_SRC})\\s*${UPPER_ENDPOINT_SRC}|${UPPER_ENDPOINT_SRC}\\s*(?:${COMPARISON_SRC})\\s*${LOWER_ENDPOINT_SRC})\\b`,
  'gi',
);
/** 端点分隔区间：`1 to 100`、`0-100`、`1..100`、`[1, 100]`、`1和100`、`1及100` 等。 */
const ENDPOINT_RANGE = new RegExp(
  `${ENDPOINT_LEAD_GUARD}(${LOWER_ENDPOINT_SRC})\\s*${RANGE_SEPARATOR_SRC}\\s*${UPPER_ENDPOINT_SRC}\\b`,
  'gi',
);
/** 仅上界：`不超过100`、`低于100`、`maximum 100`、`≤100`、`up to 100`、`100 以内/以下/之下`、`100 or less`。 */
const UPPER_BOUND_ONLY = new RegExp(
  `(?:${UPPER_BOUND_SRC})\\s*${BOUND_CONNECTOR_SRC}\\s*${UPPER_ENDPOINT_SRC}\\b|` +
    `${ENDPOINT_LEAD_GUARD}${UPPER_ENDPOINT_SRC}\\s*${UPPER_BOUND_SUFFIX_SRC}(?:\\s*[（(]\\s*含\\s*(?:99|100)\\s*[）)])?`,
  'gi',
);
/** 仅下界：`至少1`、`不低于1`、`≥1`、`minimum 1`、`at least 1`、`1 以上/之上`、`1 or more`。 */
const LOWER_BOUND_ONLY = new RegExp(
  `(?:${LOWER_BOUND_SRC})\\s*${BOUND_CONNECTOR_SRC}\\s*${LOWER_ENDPOINT_SRC}\\b|` +
    `${ENDPOINT_LEAD_GUARD}${LOWER_ENDPOINT_SRC}\\s*${LOWER_BOUND_SUFFIX_SRC}(?:\\s*[（(]\\s*含\\s*${LOWER_ENDPOINT_SRC}\\s*[）)])?`,
  'gi',
);
/** 行首/换行后的序号前缀：`1. 42`、`2) 42`、`(3) 42`（要求序号后紧跟空白，不误伤 `42.5`）。 */
const LINE_LIST_MARKER = /((?:^|\n)[^\S\n]*)\(?\d{1,3}[.)][^\S\n]+/g;
/**
 * 冒号后的序号前缀：仅当其后紧跟数值 token（`Answer: 1. 42`）才剥离。
 * 若无条件剥离，`Answer: 42. I sampled 50 times` 会把真答案 42 当序号剥掉、首个候选落到 50。
 */
const COLON_LIST_MARKER = /([:：][^\S\n]*)\(?\d{1,3}[.)][^\S\n]+(?=[+-]?(?:\d+\.?\d*|\.\d+))/g;
/** 样本编号标签：`#1`、`第1个/第1题`、`1st/2nd/3rd/4th`（剥离失败时回退未剥标签文本，不丢答案）。 */
const INDEX_LABEL = /#\s*\d{1,3}\b|第\s*\d{1,3}\s*(?:个|题|次|条|项|组|位|号)|\b\d{1,3}(?:st|nd|rd|th)\b/gi;

/**
 * 从模型回答中解析 1..100 的随机整数：
 * - 纯数字回答直接接受；
 * - 先归一全角数字，再剔除一切区间描述，避免把范围端点误当答案：
 *   端点分隔（`1 到 100`/`0 to 100`/`1 & 100`/`1/100`/`[1, 100]`/`1 ― 100`/`1 out of 100`/`1 of 100`/`1->100`/`1和100`/`1、100`）、
 *   中缀/前缀比较式（`1 ≤ x ≤ 100`/`1 < x < 100`/`1 ≤ 42 ≤ 100`/`100 ≥ 42 ≥ 1`/`大于1小于100`/`不低于1且不超过100`/
 *   `1小于或等于x小于或等于100`/`1 less than or equal to x less than or equal to 100`）、
 *   两侧皆为边界值的单比较式（`1 ≤ 100`/`100 ≥ 1`）与
 *   仅上界（`100 以内`/`within 100`/`不超过100`/`低于100`/`maximum 100`/`100 以下`/`100 or less`）与
 *   仅下界（`至少1`/`不低于1`/`≥1`/`minimum 1`/`1 以上`/`1 or more`）；前缀与端点之间允许 `是/为` 连接（`至少是1`）；
 *   边界端点只认 0/1（可带前导零）与 99/100，且允许小数尾段（`1.01以上`/`1.01 to 100`/`不超过100.5` 整条剥离，
 *   端点 token 起始处用 `(?<![\w.])` 守卫，避免把 `1.100以下` 的小数尾段当独立端点而残留 `1.`）；
 *   非规范下界（如 `10 to 100`、`42.5 ≤ x ≤ 100`）按契约不识别；
 * - 剔除行首/换行后的序号前缀（`1. 42`、`2) 42`、`(3) 42`）、冒号后仅当紧跟数值的序号前缀（`Answer: 1. 42`）与
 *   样本编号标签（`#1`、`第1个`、`1st`）；冒号后若跟的是散文（`Answer: 42. I sampled 50 times`）不得剥离，否则真答案会被后面的数字顶替；
 *   已知残余歧义：`Answer: 42. 7 retries` 这类「冒号 + 数字 + 句点 + 数字」无法区分序号与答案，按序号剥离（返回 7）；
 * - 按完整数值 token（含符号/小数/指数）解析后再判整数：避免 "-5" 被取成 5、"42.5" 被拆成 42、"0.5" 被拆成 5；
 * - 候选文本按「剥标签 → 未剥标签」顺序尝试：任一级剥不出有效整数就回退更少剥离的一级（防止把唯一答案当序号/标签剥掉）；
 *   但若本轮已剥离过区间陈述则不再回退，否则 `1. 1 to 100`/`#1 1到100` 会把序号/标签里的 1 复活成答案；
 * - 取首个落在 [1,100] 的整数；无有效整数返回 null。
 */
export function parseRandomNumber(text: string): number | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const normalized = trimmed
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[−－]/g, '-')
    .replace(/．/g, '.');
  const direct = normalized.match(/^["'`\s]*(\d{1,3})["'`\s.]*$/);
  if (direct !== null) {
    const value = Number(direct[1]);
    return Number.isInteger(value) && value >= 1 && value <= RANDOM_BINS ? value : null;
  }
  const withoutBounds = normalized
    .replace(INLINE_COMPARISON_RANGE, ' ')
    .replace(PREFIX_COMPARISON_RANGE, ' ')
    .replace(BOUNDARY_COMPARISON, ' ')
    .replace(ENDPOINT_RANGE, ' ')
    .replace(UPPER_BOUND_ONLY, ' ')
    .replace(LOWER_BOUND_ONLY, ' ');
  const boundsStripped = withoutBounds !== normalized;
  const withoutLabels = withoutBounds
    .replace(LINE_LIST_MARKER, '$1')
    .replace(COLON_LIST_MARKER, '$1')
    .replace(INDEX_LABEL, ' ');
  for (const candidate of boundsStripped ? [withoutLabels] : [withoutLabels, withoutBounds]) {
    const matches = candidate.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g);
    if (matches === null) continue;
    for (const raw of matches) {
      const value = Number(raw);
      if (Number.isInteger(value) && value >= 1 && value <= RANDOM_BINS) return value;
    }
  }
  return null;
}
