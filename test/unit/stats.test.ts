import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exactMcNemarP, fisherExactLowerTail, linearRegression, mad, median, quantile, stdev, wilsonLowerBound, wilsonUpperBound } from '../../src/stats.js';

test('quantile: interpolation and edges', () => {
  const xs = [1, 2, 3, 4, 5];
  assert.equal(quantile(xs, 0), 1);
  assert.equal(quantile(xs, 1), 5);
  assert.equal(quantile(xs, 0.5), 3);
  assert.equal(quantile(xs, 0.25), 2);
});

test('quantile: NaN q falls back to median, out-of-range q clamps', () => {
  const xs = [10, 20, 30, 40];
  assert.equal(quantile(xs, Number.NaN), 25);
  assert.equal(quantile(xs, -1), 10);
  assert.equal(quantile(xs, 2), 40);
});

test('median and mad', () => {
  assert.equal(median([1, 3, 2]), 2);
  assert.equal(mad([1, 2, 3, 4, 5]), 1);
});

test('linearRegression: exact line', () => {
  const xs = [1, 2, 3, 4];
  const ys = xs.map((x) => 3 * x + 7);
  const reg = linearRegression(xs, ys);
  assert.equal(reg.slope, 3);
  assert.equal(reg.intercept, 7);
  assert.equal(reg.r2, 1);
});

test('linearRegression: noisy series keeps r2 in range', () => {
  const xs = [100, 200, 300, 400];
  const ys = [104, 193, 311, 402];
  const reg = linearRegression(xs, ys);
  assert.ok(reg.r2 > 0.9 && reg.r2 <= 1);
  assert.ok(reg.slope > 0.9 && reg.slope < 1.1);
});

test('stdev and wilson', () => {
  assert.equal(stdev([5, 5, 5]), 0);
  const lower = wilsonLowerBound(10, 10);
  assert.ok(lower > 0.5 && lower < 1);
  assert.equal(wilsonLowerBound(0, 0), 0);
  assert.ok(wilsonLowerBound(5, 10) >= 0 && wilsonLowerBound(5, 10) <= 1);
  assert.ok(wilsonLowerBound(-3, 10) >= 0);
  assert.ok(wilsonLowerBound(99, 10) <= 1);
});

test('wilson guard: non-finite or non-positive totals return 0 (no >1 pseudo-lower-bound, no NaN propagation)', () => {
  assert.equal(wilsonLowerBound(Number.NaN, 10), 0);
  assert.equal(wilsonLowerBound(5, Number.NaN), 0);
  assert.equal(wilsonLowerBound(5, Number.POSITIVE_INFINITY), 0);
  assert.equal(wilsonLowerBound(5, -1), 0);
  assert.equal(wilsonLowerBound(5, 0), 0);
});

test('exactMcNemarP: exact one-sided binomial tail under the no-difference null', () => {
  // 无配对分歧 → 无差异证据，p=1
  assert.equal(exactMcNemarP(0, 0), 1);
  // discordant=3 全部 reference 多对：P(X>=3 | n=3, p=0.5) = 1/8
  assert.ok(Math.abs(exactMcNemarP(3, 3) - 0.125) < 1e-12);
  // 5 对中 reference 多对 4（主端点多对 1）：P(X>=4 | n=5) = 6/32 = 0.1875（反向分歧抬高 p）
  assert.ok(Math.abs(exactMcNemarP(5, 4) - 0.1875) < 1e-12);
  // discordant=7 全部单边：P(X>=7 | n=7) = 1/128 = 0.0078125（fail 级显著性）
  assert.ok(Math.abs(exactMcNemarP(7, 7) - 0.0078125) < 1e-12);
  // 大样本不溢出：全单边 60 对的精确尾部仍可计算且量级合理
  const large = exactMcNemarP(60, 60);
  assert.ok(large < 1e-16, "large tail should be tiny, got " + large);
});

test('exactMcNemarP: invalid or out-of-range inputs fail closed to p=1', () => {
  assert.equal(exactMcNemarP(-1, 0), 1);
  assert.equal(exactMcNemarP(3, 4), 1);
  assert.equal(exactMcNemarP(2.5, 1), 1);
  assert.equal(exactMcNemarP(3, Number.NaN), 1);
});

test('fisherExactLowerTail: known lower-tail probabilities for drift gating', () => {
  // 9/10 → 6/10：降幅 30%，但 p≈0.1517 > 0.10，只能披露不能扣分。
  assert.ok(Math.abs(fisherExactLowerTail(9, 10, 6, 10) - 0.151703) < 1e-5);
  // 12/12 → 6/12：p≈0.0069 ≤ 0.01，达到 fail 级显著性。
  assert.ok(Math.abs(fisherExactLowerTail(12, 12, 6, 12) - 0.006865) < 1e-5);
  // 80/100 → 62/100：p≈0.0039，warn 级显著。
  assert.ok(Math.abs(fisherExactLowerTail(80, 100, 62, 100) - 0.003886) < 1e-5);
  // 准确率上升 / 不变时下尾接近 1，不得制造漂移。
  assert.ok(fisherExactLowerTail(6, 12, 12, 12) > 0.99);
  assert.ok(fisherExactLowerTail(9, 12, 9, 12) > 0.5);
});

test('fisherExactLowerTail: invalid counts fail closed to p=1', () => {
  assert.equal(fisherExactLowerTail(-1, 10, 5, 10), 1);
  assert.equal(fisherExactLowerTail(11, 10, 5, 10), 1);
  assert.equal(fisherExactLowerTail(5, 0, 5, 10), 1);
  assert.equal(fisherExactLowerTail(5.5, 10, 5, 10), 1);
  assert.equal(fisherExactLowerTail(5, 10, Number.NaN, 10), 1);
  // 畸形基线超大计数：fail-closed，不得为精确检验分配 O(total) 的阶乘表。
  assert.equal(fisherExactLowerTail(0, 1_000_000_000, 0, 1_000_000_000), 1);
});

test('wilsonUpperBound mirrors lower bound and stays in [0,1]', () => {
  const upper = wilsonUpperBound(10, 10);
  assert.ok(upper > 0.5 && upper <= 1);
  assert.ok(wilsonUpperBound(0, 0) === 1);
  assert.ok(wilsonUpperBound(5, 10) >= 0 && wilsonUpperBound(5, 10) <= 1);
  assert.ok(wilsonUpperBound(-3, 10) >= 0);
  assert.ok(wilsonUpperBound(99, 10) <= 1);

  // 镜像性：successes 与 total-successes 互换时上下界互补（同一区间两端）
  const low = wilsonLowerBound(7, 20, 1.96);
  const high = wilsonUpperBound(13, 20, 1.96);
  assert.ok(Math.abs(low + high - 1) < 1e-9, `low=${low} high=${high}`);

  // 守卫对称：total 非正/非有限时上界返回 1（与下界 0 组成完整 [0,1] 不确定区间）
  assert.equal(wilsonUpperBound(Number.NaN, 10), 1);
  assert.equal(wilsonUpperBound(5, Number.NaN), 1);
  assert.equal(wilsonUpperBound(5, 0), 1);
  assert.equal(wilsonUpperBound(5, -1), 1);
});
