import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeTotal, WEIGHTS } from '../../src/scoring.js';
import type { ProbeOutcome } from '../../src/types.js';

function outcome(id: ProbeOutcome['id'], score: number | null, status: ProbeOutcome['status'] = 'ok'): ProbeOutcome {
  return {
    id,
    status,
    score,
    level: score === null ? 'unknown' : score >= 90 ? 'pass' : score >= 60 ? 'warn' : 'fail',
    headline: `${id} headline`,
    findings: [],
    metrics: {},
  };
}

test('weights sum to 95 across scored probes; TTFT is observation-only (weight 0)', () => {
  const sum =
    WEIGHTS.billing +
    WEIGHTS.quality +
    WEIGHTS.identity +
    WEIGHTS.context +
    WEIGHTS.capability +
    WEIGHTS.tokenizer;
  assert.equal(sum, 95);
  assert.equal(WEIGHTS.tokenizer, 5);
  assert.equal(WEIGHTS.ttft, 0);
  assert.equal(WEIGHTS.decoy, 0);
});

test('all perfect scores produce 100 and pass', () => {
  const result = computeTotal([
    outcome('identity', 100),
    outcome('context', 100),
    outcome('billing', 100),
    outcome('capability', 100),
    outcome('quality', 100),
    outcome('ttft', null, 'insufficient'),
  ]);
  assert.equal(result.total, 100);
  assert.equal(result.overall, 'pass');
});

test('a zero score short-circuits the total to zero', () => {
  const result = computeTotal([
    outcome('identity', 100),
    outcome('context', 100),
    outcome('billing', 0),
    outcome('capability', 100),
    outcome('quality', 100),
    outcome('ttft', null, 'insufficient'),
  ]);
  assert.equal(result.total, 0);
  assert.equal(result.overall, 'fail');
});

test('hard red below 40 caps the total at 45', () => {
  const result = computeTotal([
    outcome('identity', 100),
    outcome('context', 100),
    outcome('billing', 35),
    outcome('capability', 100),
    outcome('quality', 100),
    outcome('ttft', null, 'insufficient'),
  ]);
  assert.equal(result.total, 45);
  assert.equal(result.overall, 'fail');
});

test('unscorable probes are excluded and logged, weights renormalize', () => {
  const result = computeTotal([
    outcome('identity', 90),
    outcome('context', null, 'insufficient'),
    outcome('billing', 90),
    outcome('capability', 90),
    outcome('quality', 90),
    outcome('ttft', null, 'insufficient'),
  ]);
  assert.equal(result.total, 90);
  assert.ok(result.notes.some((n) => n.includes('未判定项')));
  assert.ok(result.notes.some((n) => n.includes('评分覆盖：已判定 75/90 权重')), JSON.stringify(result.notes));
});

test('geometric mean penalizes a single low score', () => {
  const result = computeTotal([
    outcome('identity', 100),
    outcome('context', 100),
    outcome('billing', 100),
    outcome('capability', 100),
    outcome('quality', 49),
    outcome('ttft', null, 'insufficient'),
  ]);
  assert.ok(result.total !== null && result.total < 85);
});

// ---------- 非有限分数守卫 + 可评分项不足分支 ----------

test('non-finite scores (NaN/Infinity) are unscorable, never washed into the log aggregate', () => {
  const result = computeTotal([
    outcome('identity', Number.NaN),
    outcome('context', Number.POSITIVE_INFINITY),
    outcome('billing', 90),
    outcome('capability', 90),
    outcome('quality', 90),
    outcome('ttft', null, 'insufficient'),
  ]);
  // 3 个有限项归一化聚合出分；NaN/Infinity 记入未判定项而非把总分洗成 0
  assert.ok(result.total !== null && result.total > 0 && result.total <= 100);
  assert.ok(result.notes.some((n) => n.includes('identity') && n.includes('context')), JSON.stringify(result.notes));
});

test('fewer than 2 scorable entries: total stays null, unknown unless billing/identity hard fail', () => {
  const singlePass = computeTotal([outcome('identity', 100)]);
  assert.equal(singlePass.total, null);
  assert.equal(singlePass.overall, 'unknown');

  // warn 不再作为结论档派生（无总分且无实锤 → 一律 unknown，展示层只给分数）
  const singleWarn = computeTotal([outcome('identity', 70)]);
  assert.equal(singleWarn.total, null);
  assert.equal(singleWarn.overall, 'unknown');

  // 身份维度 fail（明显换壳）= 实锤：即使无总分也判不通过
  const singleFail = computeTotal([outcome('identity', 10)]);
  assert.equal(singleFail.total, null);
  assert.equal(singleFail.overall, 'fail');
  assert.ok(singleFail.notes.some((n) => n.includes('可评分项不足')));
});

// ---------- capability 被证伪罚（fail 级 finding → 总分上限 60，只压分数不触发不通过） ----------

/** capability outcome 携带指定级别 finding（其余探针默认满分）。 */
function withCapabilityFinding(level: 'warn' | 'fail', score: number): ProbeOutcome[] {
  return [
    outcome('identity', 100),
    outcome('context', 100),
    outcome('billing', 100),
    {
      ...outcome('capability', score),
      findings: [{ level, message: 'vision 未全对：仅 2/3 次识别正确', evidenceIds: [] }],
    },
    outcome('quality', 100),
    outcome('ttft', null, 'insufficient'),
  ];
}

test('capability with a fail finding caps total at 60 (score-only, no overall fail)', () => {
  const result = computeTotal(withCapabilityFinding('fail', 100));
  assert.ok(result.total !== null && result.total <= 60, `total=${result.total}`);
  // 计费/身份均 pass：证伪只封顶分数，不触发整体不通过（60 < 75 → 内部 warn，展示层只出分数）
  assert.equal(result.overall, 'warn');
  assert.ok(result.notes.some((n) => n.includes('标称能力被证伪') && n.includes('60')), JSON.stringify(result.notes));
});

test('capability with only a warn finding does not trigger the falsified penalty', () => {
  const result = computeTotal(withCapabilityFinding('warn', 100));
  assert.equal(result.total, 100);
  assert.equal(result.overall, 'pass');
  assert.ok(!result.notes.some((n) => n.includes('标称能力被证伪')));
});

test('capability falsified penalty takes min with existing low scores (never raises total)', () => {
  // 其他维度已低分（quality 20）：几何聚合总分已低于 60，封顶取 min 不得抬分
  const result = computeTotal([
    outcome('identity', 100),
    outcome('context', 100),
    outcome('billing', 100),
    {
      ...outcome('capability', 100),
      findings: [{ level: 'fail', message: '标称支持 vision，但端点明确拒绝', evidenceIds: [] }],
    },
    outcome('quality', 20),
    outcome('ttft', null, 'insufficient'),
  ]);
  assert.ok(result.total !== null && result.total < 60, `total=${result.total}`);
  assert.equal(result.overall, 'warn');
});

test('billing hard fail forces overall fail even when total is already capped by hard red', () => {
  const result = computeTotal([
    outcome('identity', 100),
    outcome('context', 100),
    outcome('billing', 35),
    {
      ...outcome('capability', 100),
      findings: [{ level: 'fail', message: '工具调用参数错误', evidenceIds: [] }],
    },
    outcome('quality', 100),
    outcome('ttft', null, 'insufficient'),
  ]);
  // 硬红线 45 与 capability 证伪 60 并列取 min → 45
  assert.equal(result.total, 45);
  // 计费维度 fail（乱收费实锤）→ 整体不通过
  assert.equal(result.overall, 'fail');
});

// ---------- 整体不通过的唯一触发面：计费/身份维度 fail（乱收费/明显换壳） ----------

test('non-billing/non-identity dim fails (context/quality) stay score-only, never overall fail', () => {
  const result = computeTotal([
    outcome('identity', 100),
    outcome('context', 30),
    outcome('billing', 100),
    outcome('capability', 100),
    outcome('quality', 10),
    outcome('ttft', null, 'insufficient'),
  ]);
  // 上下文/质量双双跌破 40 → 硬红线封顶 45，但不通过不触发（仅计费/身份实锤触发）
  assert.ok(result.total !== null && result.total <= 45, `total=${result.total}`);
  assert.equal(result.overall, 'warn');
});

test('分项 fail（45）不得配 pass 总评：硬红线把总分压到 45，整体 warn', () => {
  // 质量 6/12 → fail 50，封顶 45；fail 档位本身就是实锤，不能再靠 45 绕过 <40 硬红线。
  const result = computeTotal([
    outcome('identity', 100),
    outcome('context', 100),
    outcome('billing', 100),
    outcome('capability', 100),
    outcome('tokenizer', 100),
    outcome('quality', 45),
    outcome('ttft', null, 'insufficient'),
  ]);
  assert.equal(result.total, 45, `total=${result.total}`);
  assert.equal(result.scores.find((s) => s.id === 'quality')?.level, 'fail');
  assert.equal(result.overall, 'warn', '「分项 FAIL + 总评 pass」是自相矛盾报告');
  assert.ok(result.notes.some((n) => n.includes('硬红线') && n.includes('quality 档位 fail')), JSON.stringify(result.notes));
});

test('分项 fail 但分项分未触顶（42）同样触发硬红线，总分不得超过 45', () => {
  const result = computeTotal([
    outcome('identity', 100),
    outcome('context', 100),
    outcome('billing', 100),
    outcome('capability', 100),
    outcome('tokenizer', 100),
    { ...outcome('quality', 42), level: 'fail' as const },
    outcome('ttft', null, 'insufficient'),
  ]);
  assert.equal(result.total, 45, `total=${result.total}`);
  assert.equal(result.overall, 'warn');
});

test('identity hard fail (明显换壳) forces overall fail', () => {
  const result = computeTotal([
    outcome('identity', 0),
    outcome('context', 100),
    outcome('billing', 100),
    outcome('capability', 100),
    outcome('quality', 100),
    outcome('ttft', null, 'insufficient'),
  ]);
  assert.equal(result.overall, 'fail');
});

// ---------- 实锤封顶：定罪维度不保留及格分 ----------

test('实锤 fail 维度分项分与总分均封顶 45（billing 70 → 45，硬红线单次封顶）', () => {
  const result = computeTotal([
    outcome('identity', 100),
    outcome('context', 100),
    // 真机口径：换芯回显 fail 由 billing.ts 封顶 PRICING_FAILED_SCORE=70，档位 fail；
    // 70 是及格分，违反「定罪维度不保留及格分」的常理，必须在聚合层压到 45。
    { ...outcome('billing', 70), level: 'fail' as const },
    outcome('capability', 100),
    outcome('quality', 100),
    outcome('ttft', null, 'insufficient'),
  ]);
  const billing = result.scores.find((s) => s.id === 'billing');
  assert.equal(billing?.level, 'fail');
  assert.equal(billing?.score, 45, `定罪维度分项分必须封顶 45，实得 ${billing?.score}`);
  assert.equal(result.total, 45, `hardFail 时总分同样封顶 45（不通过不得配及格区总分），实得 ${result.total}`);
  assert.equal(result.overall, 'fail');
  assert.ok(result.notes.some((n) => n.includes('实锤封顶')), JSON.stringify(result.notes));
  assert.ok(
    result.notes.some((n) => n.includes('硬红线') && n.includes('billing 档位 fail')),
    JSON.stringify(result.notes),
  );
  assert.ok(!result.notes.some((n) => n.includes('可信度总分上限 45')), '总分已被硬红线压到 45，不再重复注记');
});

test('实锤封顶与 null 总分路径的顺序锁定：唯一 fail 项（70）封顶 45，总分仍 null/不通过', () => {
  // 锁定顺序：分项封顶在任何总分早退（可评分项不足/核心维度未判定/覆盖率不足）之前执行；
  // null 总分路径绝不允许 Math.min(null, 45) 把「未判定」洗成 0。
  const result = computeTotal([
    { ...outcome('billing', 70), level: 'fail' as const },
    outcome('identity', null, 'insufficient'),
    outcome('context', null, 'insufficient'),
    outcome('capability', null, 'insufficient'),
    outcome('quality', null, 'insufficient'),
  ]);
  const billing = result.scores.find((s) => s.id === 'billing');
  assert.equal(billing?.score, 45, `null 总分路径下分项仍必须封顶：${billing?.score}`);
  assert.equal(result.total, null, '唯一可评分项 <2 → 总分必须保持 null，不得被封顶逻辑洗成 0');
  assert.equal(result.overall, 'fail');
  assert.ok(result.notes.some((n) => n.includes('实锤封顶')), JSON.stringify(result.notes));
  assert.ok(!result.notes.some((n) => n.includes('可信度总分上限 45')), '总分封顶注记不得出现在 null 总分路径');
});

test('实锤总分封顶注记仅在封顶实际生效时出现（几何聚合已低于 45 不加注）', () => {
  const result = computeTotal([
    outcome('identity', 100),
    outcome('context', 100),
    { ...outcome('billing', 35), level: 'fail' as const },
    outcome('capability', 100),
    outcome('quality', 10),
    outcome('ttft', null, 'insufficient'),
  ]);
  assert.equal(result.overall, 'fail');
  assert.ok(result.total !== null && result.total < 45, `几何聚合实值应低于 45：${result.total}`);
  assert.ok(!result.notes.some((n) => n.includes('可信度总分上限 45')), JSON.stringify(result.notes));
  assert.ok(result.notes.some((n) => n.includes('硬红线')), '低分走既有硬红线口径');
});

test('非实锤维度 fail（context/quality）不受实锤总分封顶影响（硬红线 45 照旧）', () => {
  const result = computeTotal([
    outcome('identity', 100),
    outcome('context', 30),
    outcome('billing', 100),
    outcome('capability', 100),
    outcome('quality', 10),
    outcome('ttft', null, 'insufficient'),
  ]);
  // context/quality 已跌破 40：分项分本身 ≤45 不触发封顶，总分走硬红线 45（非 hardFail 路径）；
  // 几何聚合实值 43 < 45，封顶取 min 不抬分
  assert.ok(result.total !== null && result.total <= 45, `total=${result.total}`);
  assert.equal(result.overall, 'warn');
  assert.ok(!result.notes.some((n) => n.includes('可信度总分上限 45')), JSON.stringify(result.notes));
});

// ---------- 覆盖率门槛：核心维度不可测 / 覆盖不足时不得出总分 ----------

test('核心维度 quality 未判定时总分不出（billing+identity 高分不得外推为整体可信度）', () => {
  const result = computeTotal(
    [
      outcome('identity', 80),
      outcome('context', null, 'insufficient'),
      outcome('billing', 100),
      outcome('capability', null, 'insufficient'),
      outcome('quality', null, 'insufficient'),
    ],
    { claimedContext: false, expectedCapabilities: [] },
  );
  assert.equal(result.total, null, '真机实证：quality 全空 + billing 100 曾报 96，必须改为未判定');
  // warn 不再作为结论档：无总分且无计费/身份实锤 → 一律 unknown（展示层只给分数）
  assert.equal(result.overall, 'unknown');
  assert.ok(result.notes.some((n) => n.includes('核心维度 quality')), JSON.stringify(result.notes));
});

test('核心维度 billing 未判定时总分同样不出', () => {
  const result = computeTotal(
    [
      outcome('identity', 100),
      outcome('billing', null, 'insufficient'),
      outcome('quality', 100),
    ],
    { claimedContext: false, expectedCapabilities: [] },
  );
  assert.equal(result.total, null);
  assert.ok(result.notes.some((n) => n.includes('核心维度 billing')), JSON.stringify(result.notes));
});

test('未声明的 context/capability 不计入覆盖率分母（默认命令仍可给出总分）', () => {
  const result = computeTotal(
    [
      outcome('identity', null, 'insufficient'),
      outcome('context', null, 'insufficient'),
      outcome('billing', 100),
      outcome('capability', null, 'insufficient'),
      outcome('quality', 100),
    ],
    { claimedContext: false, expectedCapabilities: [] },
  );
  assert.equal(result.total, 100);
  assert.ok(result.notes.some((n) => n.includes('已判定 50/65 权重')), JSON.stringify(result.notes));
});

test('未声明 capability 时，capability fail 不得触发「标称能力被证伪」封顶', () => {
  const capabilityFail = {
    ...outcome('capability', 10),
    findings: [{ level: 'fail' as const, message: 'capability failed', evidenceIds: [] }],
  };
  const result = computeTotal(
    [
      outcome('identity', 100),
      outcome('context', 100),
      outcome('billing', 100),
      capabilityFail,
      outcome('quality', 100),
    ],
    { claimedContext: false, expectedCapabilities: [] },
  );
  assert.equal(result.total, 100);
  assert.ok(!result.notes.some((n) => n.includes('标称能力被证伪')), JSON.stringify(result.notes));
});

test('覆盖率低于 60% 时总分不出（即使核心维度已判定）', () => {
  const result = computeTotal([
    outcome('identity', null, 'insufficient'),
    outcome('context', null, 'insufficient'),
    outcome('billing', 100),
    outcome('capability', null, 'insufficient'),
    outcome('quality', 100),
  ]);
  // 默认 scope 包含 context/capability：50/90 = 56%
  assert.equal(result.total, null);
  assert.ok(result.notes.some((n) => n.includes('评分覆盖不足')), JSON.stringify(result.notes));
});

test('opt-in fingerprint 权重为 5，全部可评分维度权重和 100', () => {
  assert.equal(WEIGHTS.fingerprint, 5);
  const total =
    WEIGHTS.billing +
    WEIGHTS.quality +
    WEIGHTS.identity +
    WEIGHTS.context +
    WEIGHTS.capability +
    WEIGHTS.tokenizer +
    WEIGHTS.fingerprint;
  assert.equal(total, 100);
});

test('fingerprint 未启用（不在 outcomes 中）不计入权重分母：总分与权重和按原 95 口径归一', () => {
  const baseOutcomes = [
    outcome('identity', 100),
    outcome('context', 90),
    outcome('billing', 90),
    outcome('capability', 80),
    outcome('tokenizer', 80),
    outcome('quality', 70),
    outcome('ttft', null, 'insufficient'),
  ];
  const result = computeTotal(baseOutcomes);
  assert.ok(!result.scores.some((s) => s.id === 'fingerprint'));
  assert.ok(!result.notes.some((n) => n.includes('fingerprint')));
  assert.ok(result.notes.every((n) => !n.includes('/100')));
  const expected = Math.round(
    Math.exp(
      (15 * Math.log(100) + 15 * Math.log(90) + 25 * Math.log(90) + 10 * Math.log(80) + 5 * Math.log(80) + 25 * Math.log(70)) /
        95,
    ),
  );
  assert.equal(result.total, expected);
  assert.ok(expected > 80, `几何均值应远高于硬红线，实得 ${expected}`);
  // 对照：仅当 fingerprint outcome 显式进入 outcomes 且未判定时，分母才会变成 100（默认路径不发生）。
  const withUnscoredFp = computeTotal([...baseOutcomes, outcome('fingerprint', null, 'insufficient')]);
  assert.ok(withUnscoredFp.notes.some((n) => n.includes('95/100 权重')), JSON.stringify(withUnscoredFp.notes));
});

test('fingerprint 参与几何均值（七维全可评分时分母 100）；fail 触发硬红线 45 但不触发整体 fail', () => {
  const build = (fpScore: number): ProbeOutcome[] => [
    outcome('identity', 100),
    outcome('context', 100),
    outcome('billing', 100),
    outcome('capability', 100),
    outcome('tokenizer', 100),
    outcome('quality', 100),
    outcome('fingerprint', fpScore),
  ];

  const allPass = computeTotal(build(100));
  assert.equal(allPass.total, 100);
  assert.equal(allPass.overall, 'pass');
  assert.ok(allPass.scores.some((s) => s.id === 'fingerprint' && s.weight === 5));

  // 权重 5 的 warn 65：按几何均值拉低总分，不触发硬红线；anyWarn 使总评降到 warn
  const warn = computeTotal(build(65));
  assert.equal(warn.total, Math.round(Math.exp((95 * Math.log(100) + 5 * Math.log(65)) / 100)));
  assert.equal(warn.overall, 'warn');
  assert.ok(!warn.notes.some((n) => n.includes('硬红线')), JSON.stringify(warn.notes));

  // fingerprint fail → 硬红线封顶 45；fingerprint 不属于 billing/identity，故整体只到 warn（不判不通过）
  const fail = computeTotal(build(30));
  assert.equal(fail.total, 45);
  assert.equal(fail.overall, 'warn');
  assert.ok(
    fail.notes.some((n) => n.includes('硬红线触发') && n.includes('fingerprint')),
    JSON.stringify(fail.notes),
  );
});

test('fingerprint insufficient（参考基线不稳特例 level=warn）仍计入覆盖率分母：可把覆盖率压到 60% 以下而不出总分', () => {
  const scope = { claimedContext: false };
  const base: ProbeOutcome[] = [
    outcome('identity', null, 'insufficient'),
    outcome('capability', null, 'insufficient'),
    outcome('tokenizer', null, 'insufficient'),
    outcome('billing', 100),
    outcome('quality', 100),
  ];
  const withoutFp = computeTotal(base, scope);
  assert.equal(withoutFp.total, 100, JSON.stringify(withoutFp.notes));
  assert.ok(withoutFp.notes.some((n) => n.includes('已判定 50/80 权重')), JSON.stringify(withoutFp.notes));
  assert.ok(!withoutFp.notes.some((n) => n.includes('fingerprint')), JSON.stringify(withoutFp.notes));

  const fpUnstable: ProbeOutcome = {
    id: 'fingerprint',
    status: 'insufficient',
    score: null,
    level: 'warn',
    headline: '参考端点自身前后半段漂移强显著，基线不稳',
    findings: [],
    metrics: { fp_verdict: 'insufficient' },
  };
  const withFp = computeTotal([...base, fpUnstable], scope);
  assert.equal(withFp.total, null, JSON.stringify(withFp.notes));
  assert.equal(withFp.overall, 'unknown');
  assert.ok(withFp.notes.some((n) => n.includes('评分覆盖不足')), JSON.stringify(withFp.notes));
  assert.ok(withFp.notes.some((n) => n.includes('fingerprint')), JSON.stringify(withFp.notes));
  assert.ok(withFp.scores.some((s) => s.id === 'fingerprint' && s.score === null && s.level === 'warn'));
});
