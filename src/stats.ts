export function mean(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function variance(xs: readonly number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return xs.reduce((acc, x) => acc + (x - m) * (x - m), 0) / (xs.length - 1);
}

export function stdev(xs: readonly number[]): number {
  return Math.sqrt(variance(xs));
}

// 以下 quantile/median/mad/variance/stdev 为保留导出：当前评分主链路仅用 mean/linearRegression/
// wilsonLowerBound/clampScore，统计族为未来评分升级预留（如 TTFT 分位已用 quantile，波动度可接 stdev/mad）。
// 修改判定语义前先 grep 调用方，勿凭「看起来没人用」直接删除。
export function quantile(xs: readonly number[], q: number): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  if (Number.isNaN(q)) return quantile(sorted, 0.5);
  const clamped = Math.min(1, Math.max(0, q));
  const pos = (sorted.length - 1) * clamped;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  if (lower === upper) return sorted[lower] as number;
  const weight = pos - lower;
  return (sorted[lower] as number) * (1 - weight) + (sorted[upper] as number) * weight;
}

export function median(xs: readonly number[]): number {
  return quantile(xs, 0.5);
}

export function mad(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  const m = median(xs);
  return median(xs.map((x) => Math.abs(x - m)));
}

export interface Regression {
  slope: number;
  intercept: number;
  r2: number;
  n: number;
}

export function linearRegression(xs: readonly number[], ys: readonly number[]): Regression {
  if (xs.length !== ys.length || xs.length < 2) {
    return { slope: 0, intercept: 0, r2: 0, n: Math.min(xs.length, ys.length) };
  }
  const mx = mean(xs);
  const my = mean(ys);
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < xs.length; i += 1) {
    const dx = (xs[i] as number) - mx;
    const dy = (ys[i] as number) - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  if (sxx === 0) return { slope: 0, intercept: my, r2: 0, n: xs.length };
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  const r2 = syy === 0 ? 1 : (sxy * sxy) / (sxx * syy);
  return { slope, intercept, r2, n: xs.length };
}

export function wilsonLowerBound(successes: number, total: number, z = 1.64): number {
  // 入口守卫：total 非正/非有限、successes 非有限一律返回 0（下界 0 恒安全），
  // 防止 total<0 产生 >1 的伪下界、NaN 全程污染公式。
  if (!Number.isFinite(successes) || !Number.isFinite(total) || total <= 0) return 0;
  const clampedSuccesses = Math.max(0, Math.min(total, successes));
  const p = clampedSuccesses / total;
  const denom = 1 + (z * z) / total;
  const center = p + (z * z) / (2 * total);
  const spread = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return Math.max(0, (center - spread) / denom);
}

/** Wilson 区间上界（与 wilsonLowerBound 同公式镜像，clamp 到 [0,1]）；仅供披露，不参与判定阈值。 */
export function wilsonUpperBound(successes: number, total: number, z = 1.64): number {
  if (!Number.isFinite(successes) || !Number.isFinite(total) || total <= 0) return 1;
  const clampedSuccesses = Math.max(0, Math.min(total, successes));
  const p = clampedSuccesses / total;
  const denom = 1 + (z * z) / total;
  const center = p + (z * z) / (2 * total);
  const spread = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return Math.min(1, (center + spread) / denom);
}

function logFactorial(n: number): number {
  let acc = 0;
  for (let i = 2; i <= n; i += 1) acc += Math.log(i);
  return acc;
}

/**
 * McNemar 精确单侧检验：在「两侧无差异」（Binomial(0.5)）零假设下，discordant 对配对分歧样本中
 * reference 侧恰好多对 ≥ referenceBetter 题的概率。p 越小，差分越不可能是随机噪声；
 * 反向分歧（主端点反而多对）会被正确计入分母、显著性随之下降。非法入参返回 1（不显著，fail-closed）。
 */
export function exactMcNemarP(discordant: number, referenceBetter: number): number {
  if (
    !Number.isInteger(discordant) ||
    discordant < 0 ||
    !Number.isInteger(referenceBetter) ||
    referenceBetter < 0 ||
    referenceBetter > discordant
  ) {
    return 1;
  }
  const logN = logFactorial(discordant);
  let p = 0;
  for (let k = referenceBetter; k <= discordant; k += 1) {
    p += Math.exp(logN - logFactorial(k) - logFactorial(discordant - k) - discordant * Math.LN2);
  }
  return Math.min(1, p);
}

/**
 * Fisher 精确检验（单侧下尾）：在「本次与基线同准确率」的零假设下，
 * 观察到的本次正确数不多于实际值的概率（超几何分布）。
 * 用于基线漂移判定：只有降幅与显著性同时达标才扣分，避免小样本随机波动误伤。
 * 非法入参返回 1（不显著，fail-closed）。
 */
export function fisherExactLowerTail(
  baselineCorrect: number,
  baselineTotal: number,
  currentCorrect: number,
  currentTotal: number,
): number {
  if (
    !Number.isInteger(baselineCorrect) ||
    !Number.isInteger(baselineTotal) ||
    !Number.isInteger(currentCorrect) ||
    !Number.isInteger(currentTotal) ||
    baselineTotal <= 0 ||
    currentTotal <= 0 ||
    baselineCorrect < 0 ||
    currentCorrect < 0 ||
    baselineCorrect > baselineTotal ||
    currentCorrect > currentTotal
  ) {
    return 1;
  }

  const totalCorrect = baselineCorrect + currentCorrect;
  const totalIncorrect = baselineTotal + currentTotal - totalCorrect;
  const total = baselineTotal + currentTotal;
  // 畸形基线可能携带超大计数；精确检验的阶乘表是 O(total) 内存，必须 fail-closed 防止 OOM。
  // 真实质量题集最多 5 轮 × 12 主问题 = 60，1e6 只作防御性上限。
  if (total > 1_000_000) return 1;
  const kMin = Math.max(0, currentTotal - totalIncorrect);
  const kMax = Math.min(currentCorrect, totalCorrect);
  if (kMin > kMax) return 1;

  const logFacts = new Float64Array(total + 1);
  for (let i = 2; i <= total; i += 1) logFacts[i] = (logFacts[i - 1] as number) + Math.log(i);
  const logChoose = (n: number, k: number): number => {
    if (k < 0 || k > n) return Number.NEGATIVE_INFINITY;
    return (logFacts[n] as number) - (logFacts[k] as number) - (logFacts[n - k] as number);
  };

  let p = 0;
  for (let k = kMin; k <= kMax; k += 1) {
    p += Math.exp(
      logChoose(totalCorrect, k) +
        logChoose(totalIncorrect, currentTotal - k) -
        logChoose(total, currentTotal),
    );
  }
  return Math.min(1, Math.max(0, p));
}

export function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}
