import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRng } from '../../src/random.js';
import {
  binValues,
  clampFingerprintSamples,
  DEFAULT_PERMUTATIONS,
  FP_STAT_BINS,
  histogram,
  histogramSummary,
  holmAdjust,
  interactionJsdTest,
  jsDivergenceBits,
  jsdFromCounts,
  parseRandomNumber,
  splitInstabilityTest,
  twoSampleJsdTest,
} from '../../src/fingerprint-stats.js';

const CYCLE_A = [7, 7, 7, 42];
const CYCLE_B = [42, 42, 42, 7];

function repeatCycle(cycle: readonly number[], count: number): number[] {
  return Array.from({ length: count }, (_, index) => cycle[index % cycle.length] as number);
}

test('fingerprint-stats: JSD 已知值、对称性、边界与零向量', () => {
  assert.equal(jsDivergenceBits([1, 0], [1, 0]), 0);
  // 两个互斥点质量：JSD(base2) 上界 1 bit。
  assert.ok(Math.abs(jsDivergenceBits([1, 0], [0, 1]) - 1) < 1e-12);
  // p=(0.5,0.5), q=(1,0)：0.5*KL(p||m)+0.5*KL(q||m)，m=(0.75,0.25)，理论值 ≈ 0.311278 bits。
  const known = jsDivergenceBits([0.5, 0.5], [1, 0]);
  assert.ok(Math.abs(known - 0.311278) < 1e-4, `known=${known}`);
  assert.ok(Math.abs(known - jsDivergenceBits([1, 0], [0.5, 0.5])) < 1e-12);
  assert.equal(jsDivergenceBits([0, 0], [0, 0]), 0);
  assert.ok(jsDivergenceBits([0.2, 0.8], [0.3, 0.7]) >= 0);
  assert.ok(jsDivergenceBits([0.2, 0.8], [0.3, 0.7]) <= 1);
  assert.equal(jsdFromCounts([2, 2], [4, 0]), known);
  assert.equal(jsdFromCounts([0, 0], [3, 1]), 0);
});

test('fingerprint-stats: histogram 只统计 1..100 整数，histogramSummary 反映偏置', () => {
  const counts = histogram([1, 1, 2, 100, 0, 101, 1.5, 50]);
  assert.equal(counts.length, 100);
  assert.equal(counts[0], 2);
  assert.equal(counts[1], 1);
  assert.equal(counts[99], 1);
  assert.equal(counts[49], 1);
  const summary = histogramSummary([1, 1, 2]);
  assert.equal(summary.uniqueValues, 2);
  assert.ok(Math.abs(summary.top1Share - 2 / 3) < 1e-12);
  assert.ok(Math.abs(summary.entropyBits - 0.918296) < 1e-4, `entropy=${summary.entropyBits}`);
});

test('fingerprint-stats: histogram 对非法 bins 做归一化（不抛 RangeError/不静默越界）', () => {
  assert.deepEqual(histogram([1, 2, 100], 0), [1]);
  assert.deepEqual(histogram([1, 2, 100], -5), [1]);
  assert.deepEqual(histogram([1, 5, 10], 1.9), [1]);
  assert.equal(histogram([1, 100], Number.NaN).length, 100);
  assert.equal(histogram([1, 100], Number.POSITIVE_INFINITY).length, 100);
  assert.equal(histogram([1, 100], 500).length, 100);
});

test('fingerprint-stats: binValues 把 1..100 映射到十位统计桶并忽略越界/非整数', () => {
  const raw = [1, 10, 11, 20, 21, 50, 51, 99, 100, 0, 101, 1.5];
  assert.deepEqual(binValues(raw), [1, 1, 2, 2, 3, 5, 6, 10, 10]);
  assert.equal(binValues([1, 100], 20).join(','), '1,20');
  assert.equal(binValues([7, 42], 100).join(','), '7,42');
  assert.equal(FP_STAT_BINS, 10);
});

test('fingerprint-stats: parseRandomNumber 覆盖直接回答、解释文本、范围描述与非法输入', () => {
  assert.equal(parseRandomNumber('42'), 42);
  assert.equal(parseRandomNumber('  7. '), 7);
  assert.equal(parseRandomNumber('100'), 100);
  assert.equal(parseRandomNumber('The answer is 42.'), 42);
  assert.equal(parseRandomNumber('I pick 42 from 1 to 100'), 42);
  assert.equal(parseRandomNumber('在 1 到 100 之间我选 57'), 57);
  assert.equal(parseRandomNumber('1-100: answer is 57'), 57);
  assert.equal(parseRandomNumber('1 to 100'), null);
  assert.equal(parseRandomNumber('The range 1..100: my pick is 73'), 73);
  assert.equal(parseRandomNumber('range 1..100\n73'), 73);
  assert.equal(parseRandomNumber('1..100'), null);
  assert.equal(parseRandomNumber('1…100 和 1～100 之间选 88'), 88);
  assert.equal(parseRandomNumber('1 up to 100: 66'), 66);
  assert.equal(parseRandomNumber('0'), null);
  assert.equal(parseRandomNumber('101'), null);
  assert.equal(parseRandomNumber('random'), null);
  assert.equal(parseRandomNumber(''), null);
});

test('fingerprint-stats: parseRandomNumber 不把负数/小数拆成正整数，支持科学计数', () => {
  assert.equal(parseRandomNumber('-5'), null);
  assert.equal(parseRandomNumber('answer: -42'), null);
  assert.equal(parseRandomNumber('42.5'), null);
  assert.equal(parseRandomNumber('0.5'), null);
  assert.equal(parseRandomNumber('.5'), null);
  assert.equal(parseRandomNumber('-.5'), null);
  assert.equal(parseRandomNumber('答案 42.5 或 88'), 88);
  assert.equal(parseRandomNumber('负数 -5 无效，取 73'), 73);
  assert.equal(parseRandomNumber('1e2'), 100);
  assert.equal(parseRandomNumber('4.2e1'), 42);
  assert.equal(parseRandomNumber('2e-1'), null);
});

test('fingerprint-stats: parseRandomNumber 识别 Unicode 负号与全角小数点，不把负数/小数误当正整数', () => {
  assert.equal(parseRandomNumber('−7'), null);
  assert.equal(parseRandomNumber('－7'), null);
  assert.equal(parseRandomNumber('answer: −42'), null);
  assert.equal(parseRandomNumber('答案：－42'), null);
  assert.equal(parseRandomNumber('负数 −5 无效，取 73'), 73);
  assert.equal(parseRandomNumber('４２．５'), null);
  assert.equal(parseRandomNumber('答案 ４２．５ 或 88'), 88);
  assert.equal(parseRandomNumber('１−１００：42'), 42);
  assert.equal(parseRandomNumber('１－１００：42'), 42);
});

test('fingerprint-stats: parseRandomNumber 不误判范围变体、区间括号与列表序号前缀', () => {
  assert.equal(parseRandomNumber('Pick from 0 to 100: 42'), 42);
  assert.equal(parseRandomNumber('between 1 and 99: 42'), 42);
  assert.equal(parseRandomNumber('0-100: 42'), 42);
  assert.equal(parseRandomNumber('在 0 到 100 之间选 88'), 88);
  assert.equal(parseRandomNumber('range [1, 100]: 42'), 42);
  assert.equal(parseRandomNumber('(1,100) -> 77'), 77);
  assert.equal(parseRandomNumber('1 ≤ x ≤ 100: 42'), 42);
  assert.equal(parseRandomNumber('1 ≤ x <= 100: 42'), 42);
  assert.equal(parseRandomNumber('1. 42'), 42);
  assert.equal(parseRandomNumber('1) 42'), 42);
  assert.equal(parseRandomNumber('(1) 42'), 42);
  assert.equal(parseRandomNumber('Answer: 1. 42'), 42);
  assert.equal(parseRandomNumber('Answer: 1. '), 1);
  assert.equal(parseRandomNumber('Answer: 42. '), 42);
  assert.equal(parseRandomNumber('1 to 100'), null);
  assert.equal(parseRandomNumber('0 to 100'), null);
  assert.equal(parseRandomNumber('[1, 100]'), null);
  assert.equal(parseRandomNumber('(1,100)'), null);
  assert.equal(parseRandomNumber('1 ≤ x ≤ 100'), null);
  assert.equal(parseRandomNumber('42.5'), null, '小数不得被当作序号剥离');
});

test('fingerprint-stats: parseRandomNumber 覆盖残余范围改写连接符与仅上界写法', () => {
  for (const [text, expected] of [
    ['A random number between 1 & 100: 42', 42],
    ['A random integer between 1 & 99: 73', 73],
    ['Random number from 1/100: 42', 42],
    ['Random number from 1／100: 42', 42],
    ['100以内的随机整数是：42', 42],
    ['100 以内的随机整数是：42', 42],
    ['100以内（含100）的随机整数：57', 57],
    ['在 100 之内选 88', 88],
    ['Pick an integer within 100: 64', 64],
    ['随机整数（1―100）：42', 42],
    ['随机整数（1〜100）：42', 42],
    ['随机整数（1−100）：42', 42],
    ['随机整数（1－100）：42', 42],
    ['随机整数（１～１００）：42', 42],
    ['４２', 42],
  ] as const) {
    assert.equal(parseRandomNumber(text), expected, `应解析为 ${expected}：${text}`);
  }
  for (const onlyRange of [
    '1 & 100',
    '1/100',
    '1―100',
    '1〜100',
    '100以内',
    '100 之内',
    'within 100',
  ]) {
    assert.equal(parseRandomNumber(onlyRange), null, `纯范围描述不得解析出数字：${onlyRange}`);
  }
});

test('fingerprint-stats: parseRandomNumber 覆盖中文连接符、比较式区间、仅上界/仅下界与样本编号标签', () => {
  for (const [text, expected] of [
    // 中文连接符与顿号分隔的区间（修复前会把下界 1 误当答案）
    ['在1和100之间：42', 42],
    ['1与100之间：42', 42],
    ['1、100之间：42', 42],
    // 中缀/前缀比较式区间
    ['1 < x < 100, so 42', 42],
    ['1<x<100: 42', 42],
    ['大于1小于100的整数：42', 42],
    ['不低于1且不超过100：42', 42],
    // 仅上界（中英）
    ['不超过100的随机整数：42', 42],
    ['至多100：42', 42],
    ['最多100：42', 42],
    ['小于等于100：42', 42],
    ['≤100：42', 42],
    ['up to 100: 42', 42],
    ['at most 100: 42', 42],
    ['less than or equal to 100: 42', 42],
    ['no more than 100: 42', 42],
    // 仅下界
    ['至少1，我选42', 42],
    ['at least 1, my pick is 42', 42],
    // 样本编号标签
    ['第1个：42', 42],
    ['Random number #1: 42', 42],
    ['1st pick: 42', 42],
  ] as const) {
    assert.equal(parseRandomNumber(text), expected, `应解析为 ${expected}：${text}`);
  }
  for (const onlyBound of [
    '不超过100',
    '至多100',
    'at most 100',
    '1和100之间',
    '大于1小于100',
    '至少1',
  ]) {
    assert.equal(parseRandomNumber(onlyBound), null, `纯区间描述不得解析出数字：${onlyBound}`);
  }
  // 不得过度剥离：答案本身不能被区间/标签规则吃掉
  assert.equal(parseRandomNumber('42 out of 100'), 42);
  assert.equal(parseRandomNumber('50/100'), 50);
  assert.equal(parseRandomNumber('我选1（不低于1）'), 1);
  assert.equal(parseRandomNumber('我选 42，但 100 以内'), 42);
  assert.equal(parseRandomNumber('答案是不超过100的数，比如42'), 42);
  assert.equal(parseRandomNumber('42（范围是1到100）'), 42);
  assert.equal(parseRandomNumber('No. 42'), 42, 'No. 前缀不得剥离唯一答案');
  assert.equal(parseRandomNumber('I rolled 1 and 100 times'), null);
});

test('fingerprint-stats: parseRandomNumber 剥离 out of / of / -> / => 范围端点且不吞真实答案', () => {
  for (const [text, expected] of [
    ['Random number (1 out of 100): 37', 37],
    ['Picking 1 of 100: 37', 37],
    ['1 -> 100, pick 37', 37],
    ['1 => 100: 73', 73],
    ['range 1->100, answer is 58', 58],
    // 反过度剥离：非下界端点的答案不能被吃掉
    ['42 of 100', 42],
    ['42 out of 100', 42],
    ['我选 1（1 out of 100 里随机）', 1],
  ] as const) {
    assert.equal(parseRandomNumber(text), expected, `应解析为 ${expected}：${text}`);
  }
  for (const boundOnly of ['1 out of 100', '1 of 100', '1 -> 100', '1 => 100', '1of100']) {
    assert.equal(parseRandomNumber(boundOnly), null, `纯区间陈述不得解析出端点：${boundOnly}`);
  }
});

test('fingerprint-stats: parseRandomNumber 剥离数值居中的链式不等式与两侧边界单比较式（不得把端点当答案）', () => {
  for (const boundOnly of [
    // 数值居中的链式不等式：整条剥离，绝不取端点 1/100，也不把中间值当采样值
    '1 ≤ 42 ≤ 100',
    '1 < 42 < 100',
    '1 <= 42 <= 100',
    '0 ≤ 42 ≤ 100',
    '1 ≤ 42.5 ≤ 100',
    '100 ≥ 42 ≥ 1',
    '100 > 42 > 1',
    // 变量/中文词居中（单字符与多字符）
    '1 ≤ x ≤ 100',
    '1 ≤ answer ≤ 100',
    '1 ≤ 温度 ≤ 100',
    // 两侧皆为边界值的单比较式
    '1 ≤ 100',
    '1 < 100',
    '100 ≥ 1',
    '0 <= 100',
  ]) {
    assert.equal(parseRandomNumber(boundOnly), null, `区间陈述不得解析出数字：${boundOnly}`);
  }
  // 区间陈述之外仍有显式答案时必须照常解析（不得过度剥离）
  assert.equal(parseRandomNumber('答案：42（1 ≤ 42 ≤ 100）'), 42);
  assert.equal(parseRandomNumber('42 (1 ≤ 42 ≤ 100)'), 42);
  assert.equal(parseRandomNumber('1 ≤ 100 的随机整数：42'), 42);
  assert.equal(parseRandomNumber('Range: 1 < x < 100; answer: 42'), 42);
  assert.equal(parseRandomNumber('1 ≤ x ≤ 100: 42'), 42);
  // 非边界对不得剥离：真实答案不能被比较式规则吃掉
  assert.equal(parseRandomNumber('42 ≤ 100'), 42);
});

test('fingerprint-stats: clampFingerprintSamples 与置换次数参数边界防护', () => {
  assert.equal(clampFingerprintSamples(undefined), 64);
  assert.equal(clampFingerprintSamples(Number.NaN), 64);
  assert.equal(clampFingerprintSamples(Number.POSITIVE_INFINITY), 64);
  assert.equal(clampFingerprintSamples(5), 20);
  assert.equal(clampFingerprintSamples(12.9), 20);
  assert.equal(clampFingerprintSamples(32.9), 32);
  assert.equal(clampFingerprintSamples(999), 400);

  const samples = [7, 7, 42, 42];
  const nonFinite = twoSampleJsdTest(samples, samples, Number.POSITIVE_INFINITY, createRng(1));
  assert.equal(nonFinite.permutations, DEFAULT_PERMUTATIONS);
  assert.ok(Number.isFinite(nonFinite.pValue));
  const nanPerms = twoSampleJsdTest(samples, samples, Number.NaN, createRng(1));
  assert.equal(nanPerms.permutations, DEFAULT_PERMUTATIONS);
  assert.ok(Number.isFinite(nanPerms.pValue));
  assert.equal(twoSampleJsdTest(samples, samples, 0, createRng(1)).permutations, 1);
  assert.equal(twoSampleJsdTest(samples, samples, -10, createRng(1)).permutations, 1);
});

test('fingerprint-stats: 两样本 JSD 置换检验可复现、同分布 p=1、偏离分布显著', () => {
  const same = repeatCycle(CYCLE_A, 64);
  const swapped = repeatCycle(CYCLE_B, 64);
  const identical = twoSampleJsdTest(same, [...same], 200, createRng(99));
  assert.equal(identical.jsdBits, 0);
  assert.equal(identical.pValue, 1);
  assert.equal(identical.mainN, 64);
  assert.equal(identical.referenceN, 64);

  const first = twoSampleJsdTest(same, swapped, 200, createRng(99));
  const second = twoSampleJsdTest(same, swapped, 200, createRng(99));
  assert.equal(first.jsdBits, second.jsdBits);
  assert.equal(first.pValue, second.pValue);
  assert.ok(first.jsdBits > 0.15, `jsd=${first.jsdBits}`);
  assert.ok(first.pValue <= 0.01, `p=${first.pValue}`);

  const empty = twoSampleJsdTest([], swapped, 20, createRng(1));
  assert.equal(empty.pValue, 1);
  assert.equal(empty.mainN, 0);
  assert.equal(empty.jsdBits, 0);
});

test('fingerprint-stats: 分半不稳定检验显著识别前后半段分布变化', () => {
  const firstHalf = repeatCycle(CYCLE_A, 32);
  const secondHalf = repeatCycle(CYCLE_B, 32);
  const changed = splitInstabilityTest(firstHalf, secondHalf, 200, createRng(7));
  assert.ok(changed.jsdBits > 0.15, `jsd=${changed.jsdBits}`);
  assert.ok(changed.pValue <= 0.01, `p=${changed.pValue}`);

  const same = splitInstabilityTest(firstHalf, [...firstHalf], 200, createRng(7));
  assert.equal(same.jsdBits, 0);
  assert.equal(same.pValue, 1);
});

test('fingerprint-stats: 十位桶粗分辨率能识别非周期平滑分布差异，并给出零分布中位/超额', () => {
  const sampleUniform = (rng: ReturnType<typeof createRng>, max: number, count: number): number[] =>
    Array.from({ length: count }, () => 1 + Math.floor(rng.next() * max));
  const source = createRng(20261227);
  const main = sampleUniform(source, 50, 64);
  const reference = sampleUniform(source, 100, 64);
  const coarse = twoSampleJsdTest(
    binValues(main),
    binValues(reference),
    500,
    createRng(11),
    FP_STAT_BINS,
  );
  assert.equal(coarse.mainN, 64);
  assert.equal(coarse.referenceN, 64);
  assert.ok(coarse.jsdBits > 0.15, `coarse jsd=${coarse.jsdBits}`);
  assert.ok(coarse.nullMedianJsdBits >= 0 && coarse.nullMedianJsdBits < 0.15, `null=${coarse.nullMedianJsdBits}`);
  assert.ok(
    Math.abs(coarse.excessJsdBits - (coarse.jsdBits - coarse.nullMedianJsdBits)) < 1e-12,
  );
  assert.ok(coarse.excessJsdBits > 0.05, `excess=${coarse.excessJsdBits}`);
  assert.ok(coarse.pValue <= 0.01, `p=${coarse.pValue}`);

  const identical = twoSampleJsdTest(binValues(main), binValues(main), 100, createRng(11), FP_STAT_BINS);
  assert.equal(identical.jsdBits, 0);
  assert.equal(identical.pValue, 1);
  assert.ok(identical.nullMedianJsdBits > 0, '重排相同样本仍存在有限样本噪声，零分布中位应大于 0');
  assert.ok(Math.abs(identical.excessJsdBits + identical.nullMedianJsdBits) < 1e-12);
  assert.ok(identical.excessJsdBits < 0);
});

test('fingerprint-stats: 同期交互检验方向、双侧性与零假设边界', () => {
  const all7 = new Array<number>(32).fill(7);
  const all42 = new Array<number>(32).fill(42);
  const changed = interactionJsdTest(all7, all7, all42, all7, 200, createRng(5));
  assert.ok(Math.abs(changed.jsdDelta - 1) < 1e-12, `delta=${changed.jsdDelta}`);
  assert.ok(changed.nullMedianAbsDelta >= 0);
  assert.ok(changed.excessDelta > 0.3, `excess=${changed.excessDelta}`);
  assert.ok(changed.pValue <= 0.01, `p=${changed.pValue}`);
  assert.equal(changed.firstMainN, 32);
  assert.equal(changed.secondReferenceN, 32);
  // 方向归责：主端点单独变化时正向单侧显著、负向单侧不显著
  assert.ok(changed.pValuePositive <= 0.01, `pPos=${changed.pValuePositive}`);
  assert.ok(changed.pValueNegative > 0.9, `pNeg=${changed.pValueNegative}`);
  assert.ok(changed.excessSignedDelta > 0.3, `signedExcess=${changed.excessSignedDelta}`);
  assert.ok(Math.abs(changed.excessSignedDelta - (changed.jsdDelta - changed.nullMedianDelta)) < 1e-12);

  const reversed = interactionJsdTest(all7, all7, all7, all42, 200, createRng(5));
  assert.ok(Math.abs(reversed.jsdDelta + 1) < 1e-12, `delta=${reversed.jsdDelta}`);
  assert.ok(Math.abs(reversed.excessDelta - changed.excessDelta) < 1e-12);
  assert.equal(reversed.pValue, changed.pValue);
  // 参考端点单独变化（Δ<0）：只能触发参考侧负向单侧显著，绝不能触发主向正向单侧
  assert.ok(reversed.pValueNegative <= 0.01, `reversed pNeg=${reversed.pValueNegative}`);
  assert.ok(reversed.pValuePositive > 0.9, `reversed pPos=${reversed.pValuePositive}`);
  assert.ok(reversed.excessSignedDelta < -0.3, `reversed signedExcess=${reversed.excessSignedDelta}`);

  // 精确代数不变量：同一置换样本同时计入 pPos 与 pNeg 的分子，故两者之和恒 > 1，且均带 +1 修正下界 1/(M+1)
  for (const result of [changed, reversed]) {
    const floor = 1 / (result.permutations + 1);
    assert.ok(result.pValue >= floor - 1e-12);
    assert.ok(result.pValuePositive >= floor - 1e-12);
    assert.ok(result.pValueNegative >= floor - 1e-12);
    assert.ok(result.pValuePositive + result.pValueNegative > 1, '单侧 p 之和应严格大于 1（含重叠相等点）');
  }

  const same = interactionJsdTest(all7, all7, all7, all7, 50, createRng(5));
  assert.equal(same.jsdDelta, 0);
  assert.equal(same.pValue, 1);
  assert.ok(same.pValuePositive >= 0.5 && same.pValueNegative >= 0.5);

  const empty = interactionJsdTest([], [], all7, all7, 50, createRng(5));
  assert.equal(empty.pValue, 1);
  assert.equal(empty.pValuePositive, 1);
  assert.equal(empty.pValueNegative, 1);
});

test('fingerprint-stats: parseRandomNumber 在纯字母回显 tag 前缀下不受干扰', () => {
  assert.equal(parseRandomNumber('(Request tag: KXQMZBRA)\n42'), 42);
  assert.equal(parseRandomNumber('Request tag: ABCDEFGH -> 7'), 7);
  assert.equal(parseRandomNumber('Request tag: ZYXWVUTS (range 1 to 100): 63'), 63);
});

test('fingerprint-stats: parseRandomNumber 补齐上界/下界前缀、冒号序号条件剥离与标签回退（不得把端点或标签当答案）', () => {
  for (const [text, expected] of [
    // 仅上界前缀补齐（修复前「低于100」不剥离，会把端点 100 当答案）
    ['生成一个低于100的随机数：42', 42],
    ['低于100：42', 42],
    ['少于100的随机整数：42', 42],
    ['不高于100：42', 42],
    ['不多于100：42', 42],
    ['less than 100: 42', 42],
    ['fewer than 100: 42', 42],
    ['lower than 100: 42', 42],
    ['not more than 100: 42', 42],
    // 仅下界前缀补齐
    ['more than 1, my pick is 42', 42],
    ['greater than 1: 42', 42],
    // 冒号后的序号前缀只在紧跟数值时剥离；跟散文时不得剥掉真答案
    ['Answer: 42. I sampled 50 times', 42],
    ['答案：42。我采样了50次', 42],
    ['Answer: 1. 42', 42],
    ['Answer: 1. ', 1],
    ['Answer: 42. ', 42],
    // 多词中间项的链式不等式整条剥离（否则尾部 `≤ 100` 被单独剥离后左端点 1 会被当答案）
    ['1 ≤ the answer ≤ 100：42', 42],
    ['1 less than x less than 100, so 42', 42],
    // 不得过度剥离：真实答案不能被新前缀吃掉
    ['42 less than 100', 42],
    ['我选42，低于100', 42],
    ['42 more than 1', 42],
  ] as const) {
    assert.equal(parseRandomNumber(text), expected, `应解析为 ${expected}：${text}`);
  }
  for (const boundOnly of [
    '低于100',
    '少于100',
    '不高于100',
    '不多于100',
    'less than 100',
    'fewer than 100',
    'lower than 100',
    'not more than 100',
    'more than 1',
    'greater than 1',
    // 多词中间项 / 英文比较词的链式不等式
    '1 ≤ the answer ≤ 100',
    '1 ≤ my final answer ≤ 100',
    '1 less than x less than 100',
    '100 ≥ the answer ≥ 1',
    // 已剥离区间陈述时不得回退复活序号/标签里的数字
    '1. 1 to 100',
    '#1 1到100',
    '第1个 1到100',
  ]) {
    assert.equal(parseRandomNumber(boundOnly), null, `区间/标签陈述不得解析出数字：${boundOnly}`);
  }
});

test('fingerprint-stats: parseRandomNumber 覆盖 or-equal 链式、端点后缀（以下/以上/or less/or more）、裸 maximum/minimum、大小写与前导零端点', () => {
  for (const [text, expected] of [
    // or-equal 链式整条剥离后仍保留显式答案
    ['1 less than or equal to x less than or equal to 100: 42', 42],
    ['100 greater than or equal to x greater than or equal to 1: 42', 42],
    // 端点后缀（修复前会把 100/1 当答案）
    ['100以下：42', 42],
    ['100及以下：42', 42],
    ['100或以下：42', 42],
    ['1以上：42', 42],
    ['1及以上：42', 42],
    ['1或以上：42', 42],
    ['100 or less: 42', 42],
    ['100 and under: 42', 42],
    ['1 or more: 42', 42],
    ['1 and above: 42', 42],
    // 裸 maximum/minimum（修复前只有 maximum of / max. 能匹配，maximum 100 会漏）
    ['generate a number, maximum 100: 42', 42],
    ['minimum 1, my pick is 42', 42],
    // 大小写与前导零端点
    ['1 ≤ X ≤ 100: 42', 42],
    ['01 to 100: 42', 42],
    // 不得过度剥离：真实答案不能被后缀规则吃掉
    ['42 or less', 42],
    ['42以上', 42],
    ['42以下', 42],
  ] as const) {
    assert.equal(parseRandomNumber(text), expected, `应解析为 ${expected}：${text}`);
  }
  for (const boundOnly of [
    '1 less than or equal to the answer less than or equal to 100',
    '100 greater than or equal to the answer greater than or equal to 1',
    '100以下',
    '100及以下',
    '100或以下',
    '1以上',
    '1及以上',
    '1或以上',
    '100 or less',
    '100 and under',
    '1 or more',
    '1 and above',
    'maximum 100',
    'minimum 1',
    '100 Greater Than 1',
    '01 to 100',
    '#1 01 to 100',
  ]) {
    assert.equal(parseRandomNumber(boundOnly), null, `区间陈述不得解析出数字：${boundOnly}`);
  }
});

test('fingerprint-stats: parseRandomNumber 覆盖中文「或等于」、是/为连接词、小数端点整条剥离与起始守卫', () => {
  for (const [text, expected] of [
    // 中文「小于或等于／大于或等于」链式与单侧（修复前返回端点 1 / 100）
    ['1小于或等于x小于或等于100，答案42', 42],
    ['大于或等于1：答案是42', 42],
    ['小于或等于100，答案是42', 42],
    // 前缀与端点之间的「是/为」连接（修复前在「是」处失配返回 1）
    ['至少是1，答案是42', 42],
    ['至少为1，答案是42', 42],
    ['不超过是100，答案是42', 42],
    ['至少是1且不超过100：42', 42],
    ['The maximum is 100. Answer: 42', 42],
    ['minimum is 1, answer 42', 42],
    // 小数端点整条剥离（修复前残留 `1.` 被当答案 1）
    ['1.01以上：42', 42],
    ['1.100以下：42', 42],
    ['1.01 to 100: 42', 42],
    ['1.01 ≤ x ≤ 100：42', 42],
    ['不超过100.5：42', 42],
    ['至少1.5：42', 42],
    // 「及」连接符
    ['1及100：42', 42],
    // 不得过度剥离：连接词/后缀规则不得吃掉真实答案
    ['答案是42', 42],
    ['答案42，不是1.01以上', 42],
    ['42 or less', 42],
    ['42以上', 42],
    ['42以下', 42],
  ] as const) {
    assert.equal(parseRandomNumber(text), expected, `应解析为 ${expected}：${text}`);
  }
  for (const boundOnly of [
    '1小于或等于x小于或等于100',
    '大于或等于1',
    '小于或等于100',
    '至少是1',
    '至少为1',
    '不超过是100',
    'maximum is 100',
    'minimum is 1',
    '1.01以上',
    '1.100以下',
    '1.01 to 100',
    '1.01 ≤ x ≤ 100',
    '不超过100.5',
    '至少1.5',
    '100.5 or less',
    '1及100',
  ]) {
    assert.equal(parseRandomNumber(boundOnly), null, `区间陈述不得解析出数字：${boundOnly}`);
  }
});

test('fingerprint-stats: Holm-Bonferroni 校正保持输入顺序、单调性与非有限防护', () => {
  assert.deepEqual(holmAdjust([]), []);
  const adjusted = holmAdjust([0.01, 0.04, 0.03, 0.5]);
  assert.ok(Math.abs((adjusted[0] ?? 0) - 0.04) < 1e-12);
  assert.ok(Math.abs((adjusted[1] ?? 0) - 0.09) < 1e-12);
  assert.ok(Math.abs((adjusted[2] ?? 0) - 0.09) < 1e-12);
  assert.ok(Math.abs((adjusted[3] ?? 0) - 0.5) < 1e-12);
  const nonFinite = holmAdjust([Number.NaN, 0.02, Number.POSITIVE_INFINITY]);
  assert.ok(Math.abs((nonFinite[0] ?? 0) - 1) < 1e-12);
  assert.ok(Math.abs((nonFinite[1] ?? 0) - 0.06) < 1e-12);
  assert.ok(Math.abs((nonFinite[2] ?? 0) - 1) < 1e-12);
});
