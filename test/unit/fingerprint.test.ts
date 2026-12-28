import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEvidenceRecorder } from '../../src/evidence.js';
import { createRng } from '../../src/random.js';
import { parseRandomNumber } from '../../src/fingerprint-stats.js';
import { QuotaExhaustedError } from '../../src/client.js';
import {
  FP_CONCURRENCY,
  FP_LOGPROB_ROUND,
  FP_RANDOM_MAX_TOKENS,
  FP_RANDOM_PROMPTS,
  logprobDistributionJsd,
  probeFingerprint,
  rankGap3,
} from '../../src/probes/fingerprint.js';
import type { LogprobPosition } from '../../src/probes/logprob.js';
import type { ChatRequest, ChatResult, OpenAIClient, ProbeCtx, ProbeOutcome, RunConfig } from '../../src/types.js';

const TEXT_A = ['7', '7', '7', '42'];
const TEXT_B = ['42', '42', '42', '7'];

interface LogprobSpec {
  token: string;
  logprob: number;
  top: Array<{ token: string; logprob: number }>;
}

const LOGPROB_A: LogprobSpec = {
  token: 'A',
  logprob: -0.5,
  top: [
    { token: 'A', logprob: -0.5 },
    { token: 'B', logprob: -1.5 },
    { token: 'C', logprob: -2.2 },
    { token: 'D', logprob: -3.0 },
  ],
};

const LOGPROB_B: LogprobSpec = {
  token: 'Z',
  logprob: -0.5,
  top: [
    { token: 'Z', logprob: -0.5 },
    { token: 'Y', logprob: -1.5 },
    { token: 'X', logprob: -2.2 },
    { token: 'W', logprob: -3.0 },
  ],
};

function okResult(text: string, promptTokens = 10): ChatResult {
  return {
    ok: true,
    status: 200,
    finishReason: 'stop',
    model: null,
    text,
    reasoning: null,
    usage: { prompt_tokens: promptTokens, completion_tokens: 1, total_tokens: promptTokens + 1 },
    usageRejected: null,
    attempts: 1,
    toolCalls: [],
    ttftMs: null,
    durationMs: 1,
    error: null,
    raw: '',
  };
}

function fakeClient(
  randomTexts: readonly string[],
  requests: ChatRequest[],
  logprob: LogprobSpec | null,
  options?: {
    tempDropped?: boolean;
    logprobAt?: (index: number) => LogprobSpec | null;
    randomAt?: (index: number) => { text: string; finishReason?: string | null };
  },
): OpenAIClient {
  let randomIndex = 0;
  let logprobIndex = 0;
  return {
    baseUrl: 'http://127.0.0.1:0/v1',
    async chat(request: ChatRequest): Promise<ChatResult> {
      requests.push(request);
      if (request.logprobs === true) {
        const index = logprobIndex;
        logprobIndex += 1;
        const spec = options?.logprobAt !== undefined ? options.logprobAt(index) : logprob;
        if (spec === null) return okResult('', 12);
        return {
          ...okResult(spec.token, 12),
          logprobs: {
            content: [{ token: spec.token, logprob: spec.logprob, top_logprobs: spec.top }],
          },
        };
      }
      const override = options?.randomAt?.(randomIndex);
      const text = override?.text ?? (randomTexts[randomIndex % randomTexts.length] as string);
      randomIndex += 1;
      const result = okResult(text, 10);
      if (override?.finishReason !== undefined) result.finishReason = override.finishReason;
      if (options?.tempDropped === true) result.temperatureDropped = true;
      return result;
    },
  };
}

function fingerprintCtx(options: {
  main: OpenAIClient;
  reference?: OpenAIClient | null;
  referenceModel?: string | null;
  samples?: number;
  seed?: number;
}): ProbeCtx {
  const reference = options.reference ?? null;
  const referenceModel =
    options.referenceModel === undefined ? (reference === null ? null : 'gpt-4o') : options.referenceModel;
  const cfg: RunConfig = {
    baseUrl: 'http://127.0.0.1:0/v1',
    apiKey: 'main-key',
    model: 'gpt-4o',
    referenceBaseUrl: reference === null ? null : 'http://127.0.0.1:0/v1',
    referenceApiKey: reference === null ? null : 'ref-key',
    referenceModel,
    fingerprint: true,
    fingerprintSamples: options.samples ?? 64,
    claimedContext: null,
    expect: [],
    deep: false,
    seed: options.seed ?? 7,
    timeoutMs: 1000,
    retries: 0,
    streamFallback: false,
    outDir: 'reports',
    html: false,
    yes: true,
    quiet: true,
  };
  return {
    client: options.main,
    referenceClient: reference,
    referenceModel,
    cfg,
    rng: createRng(options.seed ?? 7),
    evidence: createEvidenceRecorder(),
  };
}

function repeatText(pattern: readonly string[], count: number): string[] {
  return Array.from({ length: count }, (_, index) => pattern[index % pattern.length] as string);
}

function randomTexts(seed: number, max: number, count: number): string[] {
  const rng = createRng(seed);
  return Array.from({ length: count }, () => String(1 + Math.floor(rng.next() * max)));
}

function positionFrom(spec: LogprobSpec): LogprobPosition {
  return { token: spec.token, logprob: spec.logprob, top: spec.top };
}

async function runPass(): Promise<ProbeOutcome> {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(TEXT_A, mainRequests, LOGPROB_A),
    reference: fakeClient(TEXT_A, refRequests, LOGPROB_A),
  });
  return probeFingerprint(ctx);
}

test('fingerprint: logprob 辅助函数 JSD 与 ℓ3−ℓ4 间隙', () => {
  const posA = positionFrom(LOGPROB_A);
  const posB = positionFrom(LOGPROB_B);
  assert.equal(logprobDistributionJsd(posA, posA), 0);
  assert.ok(logprobDistributionJsd(posA, posB) > 0.25, 'disjoint top tokens must diverge');
  assert.ok(Math.abs((rankGap3(posA) ?? 0) - 0.8) < 1e-12);
  assert.equal(rankGap3({ token: 'A', logprob: -0.1, top: [{ token: 'A', logprob: -0.1 }] }), null);
});

test('fingerprint: 同分布 + 同 logprob → pass 100，证据按主/参考成对记录', async () => {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(TEXT_A, mainRequests, LOGPROB_A),
    reference: fakeClient(TEXT_A, refRequests, LOGPROB_A),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['fp_verdict'], 'match');
  assert.equal(outcome.metrics['fp_jsd_bits'], 0);
  assert.equal(outcome.metrics['fp_jsd_p'], 1);
  assert.equal(outcome.metrics['fp_logprob_supported'], 1);
  assert.equal(outcome.metrics['fp_logprob_divergent'], 0);
  assert.equal(outcome.metrics['fp_logprob_comparable'], 6);
  assert.equal(outcome.metrics['fp_logprob_agreement'], 1);
  assert.equal(outcome.metrics['fp_logprob_gap3_main'], 0.8);
  assert.equal(outcome.metrics['fp_logprob_gap3_reference'], 0.8);
  assert.ok(outcome.findings.some((finding) => finding.level === 'info' && /统计指纹与参考端点一致/.test(finding.message)));
  // headline 必须引用与 fp_effect_resolution 一致的桶数（两侧均无显著触发时用粗桶）。
  assert.equal(outcome.metrics['fp_effect_resolution'], 'coarse');
  assert.ok(
    outcome.headline.includes(`${String(outcome.metrics['fp_histogram_bins'])} 桶 JSD`),
    `headline=${outcome.headline}`,
  );

  // 64 对随机数 + 6 题 × 2 侧 logprob：主 70 / 参考 70 = 140 条证据。
  assert.equal(mainRequests.length, 70);
  assert.equal(refRequests.length, 70);
  assert.equal(mainRequests.filter((request) => request.logprobs === true).length, 6);
  const randomRequest = mainRequests.find((request) => request.logprobs !== true);
  assert.ok(randomRequest !== undefined);
  assert.equal(randomRequest.temperature, 1);
  assert.equal(randomRequest.max_tokens, FP_RANDOM_MAX_TOKENS);
  assert.equal(randomRequest.max_tokens, 256);
  const records = ctx.evidence.all();
  assert.equal(records.length, 140);
  assert.ok(records.every((record) => record.probe === 'fingerprint'));
  assert.equal(records.filter((record) => record.endpoint === 'main').length, 70);
  assert.equal(records.filter((record) => record.endpoint === 'reference').length, 70);
  // 证据顺序按样本序号固定：随机数证据在前，logprob 在后，成对 main→reference。
  assert.match(records[0]?.label ?? '', /^fp-random main #1$/);
  assert.match(records[1]?.label ?? '', /^fp-random reference #1$/);
  assert.match(records[128]?.label ?? '', /^fp-logprob main /);
  assert.match(records[129]?.label ?? '', /^fp-logprob reference /);
});

test('fingerprint: 分布显著偏离且前后半段复现 → fail 30（logprobs 被剥除也成立）', async () => {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(TEXT_B, mainRequests, null),
    reference: fakeClient(TEXT_A, refRequests, null),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'fail');
  assert.equal(outcome.score, 30);
  assert.equal(outcome.metrics['fp_verdict'], 'mismatch');
  assert.equal(outcome.metrics['fp_logprob_supported'], 0);
  assert.equal(outcome.metrics['fp_logprob_untrusted'], 1);
  assert.equal(outcome.metrics['fp_logprob_divergent'], 0);
  assert.equal(outcome.metrics['fp_halves_replicate'], 1);
  assert.equal(outcome.metrics['fp_routing_split'], 0);
  assert.ok((outcome.metrics['fp_jsd_bits'] as number) > 0.15);
  assert.ok((outcome.metrics['fp_jsd_p'] as number) <= 0.01);
  assert.ok(outcome.findings.some((finding) => finding.level === 'fail' && /前后半段独立复现/.test(finding.message)));
  assert.ok(
    outcome.findings.some(
      (finding) => finding.level === 'info' && /未返回可用 logprobs/.test(finding.message),
    ),
  );
  // logprobs 不可用时首条即提前退出：每侧只发 1 次 logprob 请求（64 随机 + 1 = 65）。
  assert.equal(mainRequests.filter((request) => request.logprobs === true).length, 1);
  assert.equal(refRequests.filter((request) => request.logprobs === true).length, 1);
  assert.equal(ctx.evidence.all().length, 130);
  // headline 必须引用与 fp_effect_resolution 一致的桶数（本例由粗桶强显著触发）。
  assert.equal(outcome.metrics['fp_effect_resolution'], 'coarse');
  assert.ok(
    outcome.headline.includes(`${String(outcome.metrics['fp_histogram_bins'])} 桶 JSD`),
    `headline=${outcome.headline}`,
  );
});

test('fingerprint: 主端点前半匹配/后半偏离且自身分半显著 → 疑似混合路由 warn 55', async () => {
  const mainTexts = [...repeatText(TEXT_A, 32), ...repeatText(TEXT_B, 32)];
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(mainTexts, mainRequests, null),
    reference: fakeClient(TEXT_A, refRequests, null),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.score, 55);
  assert.equal(outcome.metrics['fp_verdict'], 'mixed_routing');
  assert.equal(outcome.metrics['fp_routing_split'], 1);
  assert.equal(outcome.metrics['fp_halves_replicate'], 0);
  assert.equal(outcome.metrics['fp_unstable'], 1);
  assert.equal(outcome.metrics['fp_half1_jsd_bits'], 0);
  assert.ok((outcome.metrics['fp_half2_p'] as number) <= 0.05);
  assert.ok((outcome.metrics['fp_split_p_main'] as number) <= 0.05);
  assert.equal(outcome.metrics['fp_split_p_reference'], 1);
  assert.ok(outcome.findings.some((finding) => finding.level === 'warn' && /疑似混合路由\/权重分裂/.test(finding.message)));
  // 路由分裂出口的 headline 必须引用触发该结论的分辨率（warn 55 与 fail 40 同口径）。
  const routingResolution = outcome.metrics['fp_routing_resolution'];
  assert.ok(routingResolution === 'coarse' || routingResolution === 'fine', `resolution=${String(routingResolution)}`);
  const routingBins =
    routingResolution === 'fine' ? outcome.metrics['fp_fine_histogram_bins'] : outcome.metrics['fp_histogram_bins'];
  assert.ok(outcome.headline.includes(`${String(routingBins)} 桶 JSD`), `headline=${outcome.headline}`);
});

test('fingerprint: 未配置参考端点/模型不一致 → insufficient 且零请求、零证据', async () => {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const noReferenceCtx = fingerprintCtx({ main: fakeClient(TEXT_A, mainRequests, null), reference: null });
  const noReference = await probeFingerprint(noReferenceCtx);
  assert.equal(noReference.status, 'insufficient');
  assert.equal(noReference.score, null);
  assert.equal(noReference.level, 'unknown');
  assert.equal(noReference.metrics['fp_skipped'], 1);
  assert.equal(noReference.metrics['fp_verdict'], 'insufficient');
  assert.equal(mainRequests.length, 0);
  assert.equal(noReferenceCtx.evidence.size(), 0);
  assert.ok(noReference.findings[0]?.message.includes('未配置参考端点'));

  const mismatchCtx = fingerprintCtx({
    main: fakeClient(TEXT_A, mainRequests, null),
    reference: fakeClient(TEXT_A, refRequests, null),
    referenceModel: 'gpt-4o-mini',
  });
  const mismatched = await probeFingerprint(mismatchCtx);
  assert.equal(mismatched.status, 'insufficient');
  assert.equal(mismatched.score, null);
  assert.equal(mismatched.level, 'unknown');
  assert.equal(mismatched.metrics['reference_configured'], 1);
  assert.equal(mismatched.metrics['fp_skipped'], 1);
  assert.match(mismatched.headline, /不是同一模型/);
  assert.equal(mainRequests.length, 0);
  assert.equal(refRequests.length, 0);
  assert.equal(mismatchCtx.evidence.size(), 0);
});

test('fingerprint: 随机数解析率不足 → insufficient 不扣分', async () => {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(['I will not answer'], mainRequests, null),
    reference: fakeClient(TEXT_A, refRequests, null),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'unknown');
  assert.equal(outcome.metrics['fp_verdict'], 'insufficient');
  assert.equal(outcome.metrics['parse_rate_main'], 0);
  assert.equal(outcome.metrics['sample_usable_main'], 0);
  assert.equal(outcome.metrics['sample_usable_reference'], 64);
  assert.equal(outcome.metrics['fp_logprob_supported'], 0);
  assert.equal(outcome.metrics['fp_behavior_contaminated'], 0);
  assert.equal(outcome.metrics['fp_output_degenerate'], 0);
  assert.ok(outcome.findings[0]?.message.includes('样本解析不足'));
  // 仍记录已发生的 64 对随机数 + 每侧 1 次提前退出的 logprob。
  assert.equal(ctx.evidence.all().length, 130);
});

test('fingerprint: 仅 logprob 维度偏离（行为一致）→ 单维度只 warn 65 不定罪', async () => {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(TEXT_A, mainRequests, LOGPROB_A),
    reference: fakeClient(TEXT_A, refRequests, LOGPROB_B),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.score, 65);
  assert.equal(outcome.metrics['fp_verdict'], 'inconclusive');
  assert.equal(outcome.metrics['fp_jsd_bits'], 0);
  assert.equal(outcome.metrics['fp_jsd_p'], 1);
  assert.equal(outcome.metrics['fp_logprob_supported'], 1);
  assert.equal(outcome.metrics['fp_logprob_divergent'], 1);
  assert.ok(outcome.findings.some((finding) => finding.level === 'warn' && /仅 logprob 维度偏离/.test(finding.message)));
});

test('fingerprint: 同一 seed + 同一端点行为 → 指标逐项可复现', async () => {
  const first = await runPass();
  const second = await runPass();
  assert.deepEqual(first.metrics, second.metrics);
  assert.equal(first.score, second.score);
  assert.equal(first.level, second.level);
});

function randomPromptStrings(requests: readonly ChatRequest[]): string[] {
  return requests
    .filter((request) => request.logprobs !== true)
    .map((request) => JSON.stringify(request.messages));
}

test('fingerprint: 随机数请求带唯一配对 tag（主/参考同 prompt 防缓存），同 seed 可复现', async () => {
  const collect = async (seed: number) => {
    const mainRequests: ChatRequest[] = [];
    const refRequests: ChatRequest[] = [];
    await probeFingerprint(
      fingerprintCtx({
        main: fakeClient(TEXT_A, mainRequests, LOGPROB_A),
        reference: fakeClient(TEXT_A, refRequests, LOGPROB_A),
        seed,
      }),
    );
    return { main: randomPromptStrings(mainRequests), reference: randomPromptStrings(refRequests) };
  };
  const first = await collect(7);
  const second = await collect(7);
  const otherSeed = await collect(8);

  assert.equal(first.main.length, 64);
  assert.equal(new Set(first.main).size, 64, '每个随机数请求必须有不同 prompt 以防中转响应缓存');
  assert.deepEqual(first.main, first.reference, '同一对主/参考 prompt 必须逐字一致');
  assert.deepEqual(first.main, second.main, '同 seed 的 tag 序列必须可复现');
  assert.notDeepEqual(first.main, otherSeed.main, '不同 seed 的 tag 序列应不同');

  const tags = first.main.map((serialized) => {
    const match = /\(Request tag: ([A-Z]{8})\)/.exec(serialized);
    assert.ok(match !== null, `tag 必须为纯 8 位大写字母（不含数字）：${serialized}`);
    return match[1] as string;
  });
  assert.equal(new Set(tags).size, 64, '64 个纯字母 tag 本身也应互不重复');
});

test('fingerprint: 模型回显纯字母 tag 前缀不产生数字污染（与非回显结果指标完全一致）', async () => {
  const plainTexts = randomTexts(2026, 100, 64);
  const runWithEcho = async (echo: boolean) => {
    const tagRe = /\(Request tag: ([A-Za-z0-9]+)\)/;
    let index = 0;
    const client: OpenAIClient = {
      baseUrl: 'http://127.0.0.1:0/v1',
      async chat(request: ChatRequest): Promise<ChatResult> {
        if (request.logprobs === true) {
          return {
            ...okResult(LOGPROB_A.token, 12),
            logprobs: {
              content: [{ token: LOGPROB_A.token, logprob: LOGPROB_A.logprob, top_logprobs: LOGPROB_A.top }],
            },
          };
        }
        const i = index;
        index += 1;
        const value = plainTexts[i % plainTexts.length] as string;
        const promptText = String(request.messages[0]?.content ?? '');
        const tag = tagRe.exec(promptText)?.[1] ?? '';
        return okResult(echo ? `Request tag: ${tag} -> answer is ${value}` : value);
      },
    };
    const referenceClient = fakeClient(plainTexts, [], LOGPROB_A);
    const outcome = await probeFingerprint(
      fingerprintCtx({ main: client, reference: referenceClient, seed: 77 }),
    );
    assert.equal(outcome.metrics['sample_usable_main'], 64);
    return outcome.metrics;
  };

  assert.deepEqual(await runWithEcho(true), await runWithEcho(false));
});

test('fingerprint: 主端点 temperature 被剥除时即使分布偏离+半段复现也不判 fail（降 warn 65）', async () => {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(TEXT_B, mainRequests, null, { tempDropped: true }),
    reference: fakeClient(TEXT_A, refRequests, null),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.score, 65);
  assert.equal(outcome.metrics['fp_temp_dropped_main'], 64);
  assert.equal(outcome.metrics['fp_temp_dropped_reference'], 0);
  assert.equal(outcome.metrics['fp_behavior_contaminated'], 1);
  assert.equal(outcome.metrics['fp_verdict'], 'inconclusive');
  assert.ok(outcome.findings.every((finding) => finding.level !== 'fail'));
  assert.ok(outcome.findings.some((finding) => finding.level === 'warn' && /temperature 被剥除/.test(finding.message)));
});

test('fingerprint: 主/参考各自塌缩为不同单一取值（疑似缓存）不误判换权重，只 warn 65', async () => {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(['7'], mainRequests, null),
    reference: fakeClient(['42'], refRequests, null),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.score, 65);
  assert.equal(outcome.metrics['fp_output_degenerate'], 1);
  assert.equal(outcome.metrics['fp_behavior_contaminated'], 1);
  assert.ok(outcome.findings.every((finding) => finding.level !== 'fail'));
});

test('fingerprint: 混合路由分裂且 logprob 同步偏离 → fail 40（优先标 mixed_routing）', async () => {
  const mainTexts = [...repeatText(TEXT_A, 32), ...repeatText(TEXT_B, 32)];
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(mainTexts, mainRequests, LOGPROB_A),
    reference: fakeClient(TEXT_A, refRequests, LOGPROB_B),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'fail');
  assert.equal(outcome.score, 40);
  assert.equal(outcome.metrics['fp_verdict'], 'mixed_routing');
  assert.equal(outcome.metrics['fp_routing_split'], 1);
  assert.equal(outcome.metrics['fp_logprob_divergent'], 1);
  const coarseSig = (outcome.metrics['fp_interaction_p_adj'] as number) <= 0.05;
  const fineSig = (outcome.metrics['fp_fine_interaction_p_adj'] as number) <= 0.05;
  assert.ok(coarseSig || fineSig, '路由分裂必须由至少一个分辨率的主向正向交互显著触发');
  if (coarseSig) {
    assert.ok((outcome.metrics['fp_interaction_excess_signed'] as number) >= 0.05);
    assert.ok((outcome.metrics['fp_interaction_ref_neg_p_adj'] as number) > 0.05);
  }
  if (fineSig) {
    assert.ok((outcome.metrics['fp_fine_interaction_excess_signed'] as number) >= 0.05);
    assert.ok((outcome.metrics['fp_fine_interaction_ref_neg_p_adj'] as number) > 0.05);
  }
  assert.equal(outcome.metrics['fp_interaction_p_pos_adj'], outcome.metrics['fp_interaction_p_adj']);
  assert.equal(outcome.metrics['fp_fine_interaction_p_pos_adj'], outcome.metrics['fp_fine_interaction_p_adj']);
  assert.ok(outcome.findings.some((finding) => finding.level === 'fail' && /前后半段分布分裂/.test(finding.message)));
  // 路由分裂出口的 headline 必须引用触发该结论的分辨率（fail 40 与 warn 55 同口径）。
  const routingResolution = outcome.metrics['fp_routing_resolution'];
  assert.ok(routingResolution === 'coarse' || routingResolution === 'fine', `resolution=${String(routingResolution)}`);
  const routingBins =
    routingResolution === 'fine' ? outcome.metrics['fp_fine_histogram_bins'] : outcome.metrics['fp_histogram_bins'];
  assert.ok(outcome.headline.includes(`${String(routingBins)} 桶 JSD`), `headline=${outcome.headline}`);
});

test('fingerprint: 主端点自身前后半段显著不同但整体与参考一致 → 仅 warn 65 标路由不稳定（fp_unstable）', async () => {
  // 主端点前半全为偶数、后半全为奇数（各自均匀），参考端点前后半段都是同一混合分布（稳定）；
  // 主端点整体直方图与参考完全一致（JSD≈0），但自身分半显著（JSD=1, p=0.001）→ 只按路由不稳定警告，不判 fail。
  const pattern = Array.from({ length: 16 }, (_, i) => [String(i * 4 + 2), String(i * 4 + 1)]).flat();
  const evens = pattern.filter((_, i) => i % 2 === 0);
  const odds = pattern.filter((_, i) => i % 2 === 1);
  const mainTexts = [...repeatText(evens, 32), ...repeatText(odds, 32)];
  const refTexts = repeatText(pattern, 64);
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(mainTexts, mainRequests, null),
    reference: fakeClient(refTexts, refRequests, null),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.score, 65);
  assert.equal(outcome.metrics['fp_verdict'], 'inconclusive');
  assert.equal(outcome.metrics['fp_unstable'], 1);
  assert.equal(outcome.metrics['fp_routing_split'], 0);
  assert.equal(outcome.metrics['fp_histogram_bins'], 10);
  assert.equal(outcome.metrics['fp_fine_histogram_bins'], 100);
  assert.ok((outcome.metrics['fp_fine_interaction_p'] as number) <= 0.01);
  assert.ok((outcome.metrics['fp_fine_interaction_p_adj'] as number) <= 0.05);
  assert.ok((outcome.metrics['fp_split_jsd_main'] as number) > 0.15);
  assert.ok((outcome.metrics['fp_split_p_main'] as number) <= 0.01);
  assert.ok((outcome.metrics['fp_jsd_bits'] as number) < 0.02, `整体 JSD 应接近 0，实得 ${outcome.metrics['fp_jsd_bits']}`);
  assert.ok(outcome.findings.every((finding) => finding.level !== 'fail'));
  assert.ok(outcome.findings.some((finding) => finding.level === 'warn' && /路由不稳定/.test(finding.message)));
});

test('fingerprint: 主端点全部 finish=length 截断（正文含数字）按证据不足剔除，绝不误解析为分布 fail', async () => {
  // 截断文本内含可解析数字：修复前 parseRandomNumber 会把这些半截回答当有效样本，
  // 与参考分布显著不同 → 误判 mismatch fail 30。修复后全部剔除并披露，走 insufficient 不扣分。
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(['1'], mainRequests, null, {
      randomAt: (index) => ({ text: `Candidate ${(index % 50) + 1} under review`, finishReason: 'length' }),
    }),
    reference: fakeClient(TEXT_A, refRequests, null),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'unknown');
  assert.equal(outcome.metrics['starved_main'], 64);
  assert.equal(outcome.metrics['starved_reference'], 0);
  assert.equal(outcome.metrics['sample_usable_main'], 0);
  assert.equal(outcome.metrics['parse_rate_main'], 0);
  assert.equal(outcome.metrics['fp_verdict'], 'insufficient');
  assert.ok(outcome.findings.every((finding) => finding.level !== 'fail'));
  assert.ok(outcome.findings.some((finding) => /推理截断/.test(finding.message)));
});

test('fingerprint: 主端点前半截断后半正常 → 仅用后半有效样本判 pass 100 并披露截断剔除', async () => {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(TEXT_A, mainRequests, null, {
      randomAt: (index) =>
        index < 32
          ? { text: '42', finishReason: 'length' }
          : { text: TEXT_A[index % TEXT_A.length] as string, finishReason: 'stop' },
    }),
    reference: fakeClient(TEXT_A, refRequests, null),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['starved_main'], 32);
  assert.equal(outcome.metrics['sample_usable_main'], 32);
  assert.ok(outcome.findings.some((finding) => finding.level === 'info' && /推理截断/.test(finding.message)));
});

test('fingerprint: ℓ3−ℓ4 间隙均值按同题配对（一侧 top<4 时该题两侧均不计入）', async () => {
  const mainWide: LogprobSpec = {
    token: 'A',
    logprob: -0.5,
    top: [
      { token: 'A', logprob: -0.5 },
      { token: 'B', logprob: -1.5 },
      { token: 'C', logprob: -2.0 },
      { token: 'D', logprob: -4.0 },
    ],
  };
  const refNarrow: LogprobSpec = {
    token: 'A',
    logprob: -0.5,
    top: [
      { token: 'A', logprob: -0.5 },
      { token: 'B', logprob: -1.5 },
      { token: 'C', logprob: -2.2 },
    ],
  };
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(TEXT_A, mainRequests, LOGPROB_A, {
      logprobAt: (index) => (index === 0 ? mainWide : LOGPROB_A),
    }),
    reference: fakeClient(TEXT_A, refRequests, LOGPROB_A, {
      logprobAt: (index) => (index === 0 ? refNarrow : LOGPROB_A),
    }),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'ok');
  // 首题 main 间隙 2.0 被配对规则排除：两侧均值均取其余 5 题的 0.8，差值为 0。
  assert.equal(outcome.metrics['fp_logprob_gap3_main'], 0.8);
  assert.equal(outcome.metrics['fp_logprob_gap3_reference'], 0.8);
  assert.equal(outcome.metrics['fp_logprob_gap_abs_diff'], 0);
});

test('fingerprint: 行为解析不足但 logprob 显著偏离 → insufficient 且 level=warn、score=null（不扣分）', async () => {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(['I cannot give a number'], mainRequests, LOGPROB_A),
    reference: fakeClient(TEXT_A, refRequests, LOGPROB_B),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.metrics['fp_verdict'], 'insufficient');
  assert.equal(outcome.metrics['fp_logprob_divergent'], 1);
  assert.ok('fp_logprob_untrusted' in outcome.metrics);
  assert.ok('fp_logprob_mae' in outcome.metrics);
  assert.equal(outcome.metrics['fp_logprob_mae'], null);
  assert.ok(outcome.findings.some((finding) => finding.level === 'warn' && /logprob 首 token 分布显著偏离/.test(finding.message)));
});

test('fingerprint: 非周期同分布随机流 → pass 100，十位桶与 100 桶双重统计不误报', async () => {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(randomTexts(101, 100, 64), mainRequests, LOGPROB_A),
    reference: fakeClient(randomTexts(202, 100, 64), refRequests, LOGPROB_A),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['fp_verdict'], 'match');
  assert.equal(outcome.metrics['fp_histogram_bins'], 10);
  assert.equal(outcome.metrics['fp_fine_histogram_bins'], 100);
  assert.ok((outcome.metrics['fp_jsd_p_adj'] as number) > 0.05);
  assert.ok((outcome.metrics['fp_fine_jsd_p_adj'] as number) > 0.05);
  assert.equal(outcome.metrics['fp_routing_split'], 0);
  // 两侧均无显著触发 → headline 引用粗桶。
  assert.equal(outcome.metrics['fp_effect_resolution'], 'coarse');
  assert.ok(
    outcome.headline.includes(`${String(outcome.metrics['fp_histogram_bins'])} 桶 JSD`),
    `headline=${outcome.headline}`,
  );
});

test('fingerprint: 非周期平滑范围差异（主仅 1..50、参考 1..100）→ 十位桶统计判 fail 30 mismatch', async () => {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(randomTexts(303, 50, 64), mainRequests, null),
    reference: fakeClient(randomTexts(404, 100, 64), refRequests, null),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'fail');
  assert.equal(outcome.score, 30);
  assert.equal(outcome.metrics['fp_verdict'], 'mismatch');
  assert.equal(outcome.metrics['fp_halves_replicate'], 1);
  assert.equal(outcome.metrics['fp_routing_split'], 0);
  assert.ok((outcome.metrics['fp_jsd_excess'] as number) > 0.05);
  assert.ok((outcome.metrics['fp_jsd_p_adj'] as number) <= 0.01);
  assert.ok(outcome.findings.some((finding) => finding.level === 'fail' && /前后半段独立复现/.test(finding.message)));
  // headline 必须引用触发 fail 的分辨率（本例由粗桶强显著触发）。
  assert.equal(outcome.metrics['fp_effect_resolution'], 'coarse');
  assert.ok(
    outcome.headline.includes(`${String(outcome.metrics['fp_histogram_bins'])} 桶 JSD`),
    `headline=${outcome.headline}`,
  );
});

test('fingerprint: 非周期混合路由（前半均匀、后半平滑偏移）且 logprob 偏离 → fail 40 mixed_routing', async () => {
  const mainTexts = [...randomTexts(505, 100, 32), ...randomTexts(606, 50, 32)];
  const refTexts = [...randomTexts(707, 100, 32), ...randomTexts(808, 100, 32)];
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(mainTexts, mainRequests, LOGPROB_A),
    reference: fakeClient(refTexts, refRequests, LOGPROB_B),
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'fail');
  assert.equal(outcome.score, 40);
  assert.equal(outcome.metrics['fp_verdict'], 'mixed_routing');
  assert.equal(outcome.metrics['fp_routing_split'], 1);
  assert.equal(outcome.metrics['fp_logprob_divergent'], 1);
  const coarseSig = (outcome.metrics['fp_interaction_p_adj'] as number) <= 0.05;
  const fineSig = (outcome.metrics['fp_fine_interaction_p_adj'] as number) <= 0.05;
  assert.ok(coarseSig || fineSig, '路由分裂必须由至少一个分辨率的主向正向交互显著触发');
  if (coarseSig) {
    assert.ok((outcome.metrics['fp_interaction_excess_signed'] as number) >= 0.05);
    assert.ok((outcome.metrics['fp_interaction_ref_neg_p_adj'] as number) > 0.05);
  }
  if (fineSig) {
    assert.ok((outcome.metrics['fp_fine_interaction_excess_signed'] as number) >= 0.05);
    assert.ok((outcome.metrics['fp_fine_interaction_ref_neg_p_adj'] as number) > 0.05);
  }
  assert.equal(outcome.metrics['fp_interaction_p_pos_adj'], outcome.metrics['fp_interaction_p_adj']);
  assert.equal(outcome.metrics['fp_fine_interaction_p_pos_adj'], outcome.metrics['fp_fine_interaction_p_adj']);
  assert.ok(outcome.findings.some((finding) => finding.level === 'fail' && /前后半段分布分裂/.test(finding.message)));
  // 路由分裂出口的 headline 必须引用触发该结论的分辨率（fail 40 与 warn 55 同口径）。
  const routingResolution = outcome.metrics['fp_routing_resolution'];
  assert.ok(routingResolution === 'coarse' || routingResolution === 'fine', `resolution=${String(routingResolution)}`);
  const routingBins =
    routingResolution === 'fine' ? outcome.metrics['fp_fine_histogram_bins'] : outcome.metrics['fp_histogram_bins'];
  assert.ok(outcome.headline.includes(`${String(routingBins)} 桶 JSD`), `headline=${outcome.headline}`);
});

test('fingerprint: N=20 低于分半门槛 → 无半段统计，行为强偏离且无 logprob 时仅 warn 65', async () => {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(TEXT_B, mainRequests, null),
    reference: fakeClient(TEXT_A, refRequests, null),
    samples: 20,
  });
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.score, 65);
  assert.equal(outcome.metrics['fp_verdict'], 'inconclusive');
  assert.equal(outcome.metrics['fp_split_enabled'], 0);
  assert.equal(outcome.metrics['fp_half1_p_adj'], null);
  assert.equal(outcome.metrics['fp_half2_p_adj'], null);
  assert.equal(outcome.metrics['fp_halves_replicate'], 0);
  assert.equal(outcome.metrics['fp_reference_unstable'], 0);
  assert.ok((outcome.metrics['fp_jsd_excess'] as number) > 0.1);
  assert.ok(outcome.findings.every((finding) => finding.level !== 'fail'));
});

test('fingerprint: 仅参考端点前后半段漂移（主端点恒定）时归责参考基线，不作主端点 split/fail 或扣分', async () => {
  const mainTexts = randomTexts(101, 100, 64);
  const refTexts = [...randomTexts(601, 100, 32), ...randomTexts(1001, 50, 32)];

  for (const [mainLp, refLp, expectLogprobDiv] of [
    [LOGPROB_A, LOGPROB_A, 0],
    [LOGPROB_A, LOGPROB_B, 1],
  ] as const) {
    const outcome = await probeFingerprint(
      fingerprintCtx({
        main: fakeClient(mainTexts, [], mainLp),
        reference: fakeClient(refTexts, [], refLp),
        seed: 101,
      }),
    );

    assert.equal(outcome.metrics['fp_reference_unstable'], 1);
    assert.ok((outcome.metrics['fp_interaction_delta'] as number) < 0, '参考漂移时交互 Δ 应为负（主变化小于参考）');
    assert.equal(outcome.status, 'insufficient');
    assert.equal(outcome.score, null);
    assert.equal(outcome.level, 'warn');
    assert.equal(outcome.metrics['fp_verdict'], 'insufficient');
    assert.equal(outcome.metrics['fp_logprob_divergent'], expectLogprobDiv);
    assert.equal(outcome.metrics['fp_routing_split'], 0);
    assert.equal(outcome.metrics['fp_unstable'], 0);
    assert.ok(
      (outcome.metrics['fp_interaction_ref_neg_p_adj'] as number) <= 0.05 ||
        (outcome.metrics['fp_fine_interaction_ref_neg_p_adj'] as number) <= 0.05,
    );
    assert.ok((outcome.metrics['fp_interaction_excess_signed'] as number) <= -0.05);
    assert.equal(outcome.metrics['fp_interaction_p_pos_adj'], outcome.metrics['fp_interaction_p_adj']);
    assert.match(outcome.headline, /参考.*(漂移|基线不稳定)/);
    assert.ok(outcome.findings.some((finding) => finding.level === 'warn' && /不作主端点.*定罪/.test(finding.message)));
    assert.ok(outcome.findings.every((finding) => finding.level !== 'fail'));
  }
});

test('fingerprint: 半段不对称 + logprob 偏离但交互不显著 → 不得仅凭 logprob 触发路由分裂/fail 40', async () => {
  // 三组固定非周期同分布样本：前半/后半之一显著偏离参考而另一半不显著（splitAsymmetry=true），
  // 同时 logprobDivergent=true；在旧规则 `splitRouting` 含 `|| logprobDivergent` 时三组都会判 fail 40 mixed_routing。
  const fixtures = [
    { mainSeed: 100561, refSeed: 501023, probeSeed: 300033 },
    { mainSeed: 100714, refSeed: 501302, probeSeed: 300042 },
    { mainSeed: 100799, refSeed: 501457, probeSeed: 300047 },
  ];
  for (const fixture of fixtures) {
    const outcome = await probeFingerprint(
      fingerprintCtx({
        main: fakeClient(randomTexts(fixture.mainSeed, 100, 64), [], LOGPROB_A),
        reference: fakeClient(randomTexts(fixture.refSeed, 100, 64), [], LOGPROB_B),
        seed: fixture.probeSeed,
      }),
    );
    assert.equal(outcome.metrics['fp_logprob_divergent'], 1);
    assert.equal(outcome.metrics['fp_routing_split'], 0, `seed=${fixture.mainSeed} 不应判 routing split`);
    assert.equal(outcome.metrics['fp_verdict'], 'inconclusive');
    assert.equal(outcome.level, 'warn');
    assert.equal(outcome.score, 65);
    assert.ok(outcome.findings.every((finding) => finding.level !== 'fail'));
  }
});

test('fingerprint: 五条随机数题面被原样回显时不会被误解析成数字答案', () => {
  assert.equal(FP_RANDOM_PROMPTS.length, 5);
  for (const prompt of FP_RANDOM_PROMPTS) {
    assert.equal(
      parseRandomNumber(`${prompt}\n(Request tag: ABCDEFGH)`),
      null,
      `回显题面不应解析出答案：${prompt}`,
    );
    assert.equal(
      parseRandomNumber(`${prompt}\n(Request tag: ABCDEFGH)\n42`),
      42,
      `回显题面后跟答案应解析为 42：${prompt}`,
    );
  }
});

test('fingerprint: 跨分辨率拼接不得触发路由分裂（粗桶不对称+细桶交互、或反之均不够）', async () => {
  // 固定种子下：十位桶交互显著但十位桶无半段不对称；100 桶有半段不对称但 100 桶交互不显著。
  // 跨分辨率 OR 拼接会误判 splitRouting → warn 55 mixed_routing；同分辨率合取门必须否决。
  const outcome = await probeFingerprint(
    fingerprintCtx({
      main: fakeClient(randomTexts(100497, 100, 64), [], null),
      reference: fakeClient(randomTexts(500781, 100, 64), [], null),
      seed: 300923,
    }),
  );
  assert.equal(outcome.metrics['fp_reference_unstable'], 0);
  assert.equal(outcome.metrics['fp_routing_split'], 0);
  assert.notEqual(outcome.metrics['fp_verdict'], 'mixed_routing');
  assert.notEqual(outcome.score, 55);
  assert.ok(outcome.findings.every((finding) => finding.level !== 'fail'));
});

test('fingerprint: worker 抛出配额异常后停止派发新请求、等待在途请求落停再抛出，无后台悬空流量', async () => {
  interface PendingCall {
    resolve: (result: ChatResult) => void;
    reject: (error: unknown) => void;
  }
  const pendingMain: PendingCall[] = [];
  let mainStarted = 0;
  let refStarted = 0;
  const mainClient: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    chat(): Promise<ChatResult> {
      mainStarted += 1;
      return new Promise<ChatResult>((resolve, reject) => {
        pendingMain.push({ resolve, reject });
      });
    },
  };
  const refBase = fakeClient(randomTexts(11, 100, 64), [], null);
  const refClient: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    chat(request: ChatRequest): Promise<ChatResult> {
      refStarted += 1;
      return refBase.chat(request);
    },
  };
  const ctx = fingerprintCtx({ main: mainClient, reference: refClient });
  let settled = false;
  const probePromise = probeFingerprint(ctx).finally(() => {
    settled = true;
  });
  const flush = async (rounds: number): Promise<void> => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  };
  await flush(10);
  const initialMain = mainStarted;
  const initialRef = refStarted;
  assert.equal(initialMain, FP_CONCURRENCY);
  assert.equal(initialRef, FP_CONCURRENCY);

  const boom = new QuotaExhaustedError('quota exhausted for test');
  pendingMain[0]?.reject(boom);
  await flush(20);
  // 其余在途请求尚未完成时不得提前 reject（否则后台请求在 probe 结束后继续悬空运行）。
  assert.equal(settled, false, '在途请求未落停前不得提前抛出');

  for (const call of pendingMain) call.resolve(okResult('42', 10));
  await assert.rejects(probePromise, (error: unknown) => error === boom);

  // 失败已触发，worker 恢复后不得再领取新任务；所有已发请求结束后不得再出现新请求或新增证据。
  assert.equal(mainStarted, initialMain);
  assert.equal(refStarted, initialRef);
  const evidenceCount = ctx.evidence.size();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(mainStarted, initialMain);
  assert.equal(refStarted, initialRef);
  assert.equal(ctx.evidence.size(), evidenceCount);
});

test('fingerprint: 配额异常 reject 时已落停请求（含仅参考侧落停）按固定顺序落证据，不随异常丢失', async () => {
  interface PendingCall {
    resolve: (result: ChatResult) => void;
    reject: (error: unknown) => void;
  }
  const mainCalls: PendingCall[] = [];
  const refCalls: PendingCall[] = [];
  const mainClient: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    chat(): Promise<ChatResult> {
      return new Promise<ChatResult>((resolve, reject) => mainCalls.push({ resolve, reject }));
    },
  };
  const refClient: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    chat(): Promise<ChatResult> {
      return new Promise<ChatResult>((resolve, reject) => refCalls.push({ resolve, reject }));
    },
  };
  const ctx = fingerprintCtx({ main: mainClient, reference: refClient });
  const flush = async (rounds: number): Promise<void> => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  };
  const probePromise = probeFingerprint(ctx);
  await flush(10);
  assert.equal(mainCalls.length, FP_CONCURRENCY);
  assert.equal(refCalls.length, FP_CONCURRENCY);

  const boom = new QuotaExhaustedError('quota exhausted after partial batch');
  // pair 1 主侧以配额异常 reject、参考侧稍后正常落停（已计费）；其余对在异常触发后才陆续落停
  mainCalls[1]?.reject(boom);
  refCalls[1]?.resolve(okResult('31', 10));
  await flush(10);
  for (let i = 0; i < mainCalls.length; i += 1) {
    if (i !== 1) mainCalls[i]?.resolve(okResult('42', 10));
    refCalls[i]?.resolve(okResult('43', 10));
  }

  await assert.rejects(probePromise, (error: unknown) => error === boom);

  const labels = ctx.evidence.all().map((record) => record.label);
  const expectedLabels: string[] = [];
  for (let i = 0; i < FP_CONCURRENCY; i += 1) {
    if (i !== 1) expectedLabels.push(`fp-random main #${i + 1}`);
    expectedLabels.push(`fp-random reference #${i + 1}`);
  }
  assert.deepEqual(labels, expectedLabels, '已完成/已计费响应的证据不得因兄弟请求配额异常而丢失，且顺序与正常路径一致');
  assert.equal(ctx.evidence.size(), expectedLabels.length, '抛出后不得重复补记或后续再写');
});

test('fingerprint: logprob 阶段主侧配额异常 reject 时参考侧已落停请求仍落证据且不重复补记', async () => {
  interface PendingCall {
    resolve: (result: ChatResult) => void;
    reject: (error: unknown) => void;
  }
  const mainLogprobCalls: PendingCall[] = [];
  const refLogprobCalls: PendingCall[] = [];
  const pairIssued: { resolve?: () => void } = {};
  const firstPairIssued = new Promise<void>((resolve) => {
    pairIssued.resolve = resolve;
  });
  const checkPairIssued = (): void => {
    if (mainLogprobCalls.length > 0 && refLogprobCalls.length > 0) pairIssued.resolve?.();
  };
  const mainBase = fakeClient(randomTexts(11, 100, 64), [], null);
  const refBase = fakeClient(randomTexts(11, 100, 64), [], null);
  const mainClient: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    chat(request: ChatRequest): Promise<ChatResult> {
      if (request.logprobs !== true) return mainBase.chat(request);
      return new Promise<ChatResult>((resolve, reject) => {
        mainLogprobCalls.push({ resolve, reject });
        checkPairIssued();
      });
    },
  };
  const refClient: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    chat(request: ChatRequest): Promise<ChatResult> {
      if (request.logprobs !== true) return refBase.chat(request);
      return new Promise<ChatResult>((resolve, reject) => {
        refLogprobCalls.push({ resolve, reject });
        checkPairIssued();
      });
    },
  };
  const ctx = fingerprintCtx({ main: mainClient, reference: refClient });
  const probePromise = probeFingerprint(ctx);
  await firstPairIssued;
  assert.equal(mainLogprobCalls.length, 1);
  assert.equal(refLogprobCalls.length, 1);

  const promptId = `r${FP_LOGPROB_ROUND}-add`;
  const boom = new QuotaExhaustedError('quota exhausted in logprob phase');
  mainLogprobCalls[0]?.reject(boom);
  refLogprobCalls[0]?.resolve(okResult('42', 12));
  for (let i = 1; i < mainLogprobCalls.length; i += 1) mainLogprobCalls[i]?.resolve(okResult('42', 12));
  for (let i = 1; i < refLogprobCalls.length; i += 1) refLogprobCalls[i]?.resolve(okResult('42', 12));

  await assert.rejects(probePromise, (error: unknown) => error === boom);

  const labels = ctx.evidence.all().map((record) => record.label);
  assert.ok(labels.includes(`fp-logprob reference ${promptId}`), JSON.stringify(labels.slice(-5)));
  assert.ok(!labels.includes(`fp-logprob main ${promptId}`), JSON.stringify(labels.slice(-5)));
  const evidenceCount = ctx.evidence.size();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ctx.evidence.size(), evidenceCount, '抛出后不得再追加证据');
});

function failResult(status: number, error: string): ChatResult {
  return {
    ...okResult('', 0),
    ok: false,
    status,
    finishReason: null,
    usage: null,
    error,
  };
}

test('fingerprint: 单侧 60% 残余范围前缀不误判为范围端点（分布一致仍 pass 100/match）', async () => {
  const base = randomTexts(4242, 100, 64);
  const prefixers: Array<(n: string) => string> = [
    (n) => `A random number between 1 & 100: ${n}`,
    (n) => `Random number from 1/100: ${n}`,
    (n) => `100以内的随机整数是：${n}`,
    (n) => `随机整数（1―100）：${n}`,
    (n) => `随机整数（1〜100）：${n}`,
  ];
  // 每 5 条取前 3 条加范围前缀（60%），前缀家族轮换覆盖全部残余变体。
  const wrappedMain = base.map((n, index) =>
    index % 5 < 3 ? (prefixers[Math.floor(index / 5) % prefixers.length] as (v: string) => string)(n) : n,
  );
  const outcome = await probeFingerprint(
    fingerprintCtx({
      main: fakeClient(wrappedMain, [], LOGPROB_A),
      reference: fakeClient(base, [], LOGPROB_A),
    }),
  );
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['fp_verdict'], 'match');
  assert.equal(outcome.metrics['parse_rate_main'], 1);
});

test('fingerprint: 两侧同为残余范围前缀不塌缩成端点值，不判采样污染', async () => {
  const base = randomTexts(8181, 100, 64);
  const prefixers: Array<(n: string) => string> = [
    (n) => `A random number between 1 & 100: ${n}`,
    (n) => `Random number from 1/100: ${n}`,
    (n) => `100以内的随机整数是：${n}`,
    (n) => `随机整数（1―100）：${n}`,
    (n) => `随机整数（1〜100）：${n}`,
  ];
  const prefixed = base.map((n, index) =>
    (prefixers[index % prefixers.length] as (v: string) => string)(n),
  );
  const outcome = await probeFingerprint(
    fingerprintCtx({
      main: fakeClient(prefixed, [], LOGPROB_A),
      reference: fakeClient(prefixed, [], LOGPROB_A),
    }),
  );
  assert.equal(outcome.metrics['fp_output_degenerate'], 0);
  assert.equal(outcome.metrics['fp_behavior_contaminated'], 0);
  assert.equal(outcome.metrics['fp_verdict'], 'match');
  assert.equal(outcome.level, 'pass');
});

test('fingerprint: 参考端持续 401 硬失败立即早停（主端请求数不超过并发度）并披露失败数与原因', async () => {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const refClient: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    async chat(request: ChatRequest): Promise<ChatResult> {
      refRequests.push(request);
      return failResult(401, 'invalid api key provided');
    },
  };
  const outcome = await probeFingerprint(
    fingerprintCtx({
      main: fakeClient(randomTexts(11, 100, 64), mainRequests, LOGPROB_A),
      reference: refClient,
    }),
  );
  const mainRandomCalls = mainRequests.filter((req) => req.logprobs !== true).length;
  const refRandomCalls = refRequests.filter((req) => req.logprobs !== true).length;
  assert.ok(mainRandomCalls <= FP_CONCURRENCY, `主端随机请求数应 ≤ ${FP_CONCURRENCY}，实得 ${mainRandomCalls}`);
  assert.ok(refRandomCalls <= FP_CONCURRENCY, `参考随机请求数应 ≤ ${FP_CONCURRENCY}，实得 ${refRandomCalls}`);
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'unknown');
  assert.equal(outcome.metrics['fp_verdict'], 'insufficient');
  assert.equal(outcome.metrics['http_failed_reference'], refRandomCalls);
  assert.equal(outcome.metrics['http_failed_main'], 0);
  assert.equal(outcome.metrics['fp_sample_early_stopped'], 1);
  assert.match(outcome.headline, /请求失败主\/参 0\/\d+ 条/);
  assert.ok(
    outcome.findings.some(
      (finding) => /HTTP 401/.test(finding.message) && /invalid api key/.test(finding.message) && /参考/.test(finding.message),
    ),
    `findings 应披露参考 401 失败数与原因：${outcome.findings.map((f) => f.message).join(' | ')}`,
  );
  const logprobFinding = outcome.findings.find((finding) =>
    finding.message.includes('logprob 分布/几何间隙维度不可用'),
  );
  assert.ok(logprobFinding, '应有 logprob 不可用披露');
  assert.match(logprobFinding.message, /logprob 请求失败/);
  assert.match(logprobFinding.message, /HTTP 401/);
  assert.ok(!logprobFinding.message.includes('网关常见剥除'), 'HTTP 401 不得归因为网关剥除 logprobs');
  assert.ok(outcome.findings.every((finding) => finding.level !== 'fail'));
});

test('fingerprint: 参考端配额耗尽返回 429 错误结果（guard 不抛错路径）同样立即早停并披露原因', async () => {
  let mainRandomCalls = 0;
  let refRandomCalls = 0;
  const refClient: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    async chat(request: ChatRequest): Promise<ChatResult> {
      if (request.logprobs !== true) refRandomCalls += 1;
      return failResult(429, 'quota exhausted（熔断：后续请求未发送）：insufficient_quota');
    },
  };
  const mainBase = fakeClient(randomTexts(11, 100, 64), [], LOGPROB_A);
  const mainClient: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    chat(request: ChatRequest): Promise<ChatResult> {
      if (request.logprobs !== true) mainRandomCalls += 1;
      return mainBase.chat(request);
    },
  };
  const outcome = await probeFingerprint(fingerprintCtx({ main: mainClient, reference: refClient }));
  assert.ok(mainRandomCalls <= FP_CONCURRENCY, `guard 配额熔断后主端请求数应 ≤ ${FP_CONCURRENCY}，实得 ${mainRandomCalls}`);
  assert.ok(refRandomCalls <= FP_CONCURRENCY);
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.ok(outcome.findings.some((finding) => /HTTP 429/.test(finding.message) && /quota exhausted/.test(finding.message)));
});

test('fingerprint: 单侧连续非硬失败（503）达到阈值后早停；零星 503 不早停且剔除出分布', async () => {
  let main503Random = 0;
  let ref503Random = 0;
  const ref503: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    async chat(request: ChatRequest): Promise<ChatResult> {
      if (request.logprobs !== true) ref503Random += 1;
      return failResult(503, 'upstream overloaded');
    },
  };
  const mainFor503 = fakeClient(randomTexts(12, 100, 64), [], LOGPROB_A);
  const main503: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    chat(request: ChatRequest): Promise<ChatResult> {
      if (request.logprobs !== true) main503Random += 1;
      return mainFor503.chat(request);
    },
  };
  const contOutcome = await probeFingerprint(fingerprintCtx({ main: main503, reference: ref503 }));
  assert.ok(ref503Random < 64 && ref503Random >= FP_CONCURRENCY, `连续 503 应早停，实得 ${ref503Random}`);
  assert.ok(ref503Random <= FP_CONCURRENCY * 3, `连续 503 派发不应远超并发度，实得 ${ref503Random}`);
  assert.equal(main503Random, ref503Random);
  assert.equal(contOutcome.status, 'insufficient');
  assert.equal(contOutcome.metrics['http_failed_reference'], ref503Random);
  assert.ok(contOutcome.findings.some((finding) => /HTTP 503/.test(finding.message) && /upstream overloaded/.test(finding.message)));

  // 零星 2 次 503（第 5、20 次随机请求）不触发早停，64 对全部完成且失败样本不进分布。
  let sporadicMainRandom = 0;
  const sporadicInner = fakeClient(randomTexts(33, 100, 64), [], LOGPROB_A);
  const sporadicMain: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    async chat(request: ChatRequest): Promise<ChatResult> {
      const inner = await sporadicInner.chat(request);
      if (request.logprobs === true) return inner;
      sporadicMainRandom += 1;
      if (sporadicMainRandom === 5 || sporadicMainRandom === 20) return failResult(503, 'temporary bad gateway');
      return inner;
    },
  };
  const sporadicOutcome = await probeFingerprint(
    fingerprintCtx({
      main: sporadicMain,
      reference: fakeClient(randomTexts(33, 100, 64), [], LOGPROB_A),
    }),
  );
  assert.equal(sporadicMainRandom, 64);
  assert.equal(sporadicOutcome.metrics['http_failed_main'], 2);
  assert.equal(sporadicOutcome.metrics['fp_sample_early_stopped'], 0);
  assert.equal(sporadicOutcome.level, 'pass');
  assert.ok(sporadicOutcome.findings.some((finding) => /HTTP\/请求失败主\/参 2\/0 条/.test(finding.message)));
});

test('fingerprint: 主请求抛错时同对参考请求仍在途也不得提前 reject（对内 allSettled）', async () => {
  interface PendingCall {
    resolve: (result: ChatResult) => void;
    reject: (error: unknown) => void;
  }
  const pendingMain: PendingCall[] = [];
  const pendingRef: PendingCall[] = [];
  let mainStarted = 0;
  let refStarted = 0;
  const mainClient: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    chat(): Promise<ChatResult> {
      mainStarted += 1;
      return new Promise<ChatResult>((resolve, reject) => {
        pendingMain.push({ resolve, reject });
      });
    },
  };
  const refClient: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    chat(): Promise<ChatResult> {
      refStarted += 1;
      return new Promise<ChatResult>((resolve, reject) => {
        pendingRef.push({ resolve, reject });
      });
    },
  };
  const ctx = fingerprintCtx({ main: mainClient, reference: refClient });
  let settled = false;
  const probePromise = probeFingerprint(ctx).finally(() => {
    settled = true;
  });
  const flush = async (rounds: number): Promise<void> => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  };
  await flush(10);
  assert.equal(mainStarted, FP_CONCURRENCY);
  assert.equal(refStarted, FP_CONCURRENCY);

  const boom = new QuotaExhaustedError('quota exhausted sibling pair test');
  pendingMain[0]?.reject(boom);
  for (let i = 1; i < pendingMain.length; i += 1) pendingMain[i]?.resolve(okResult('42'));
  for (let i = 1; i < pendingRef.length; i += 1) pendingRef[i]?.resolve(okResult('42'));
  await flush(30);
  assert.equal(settled, false, '同对参考请求尚未落停时探针不得提前 reject');
  assert.equal(mainStarted, FP_CONCURRENCY, 'reject 后其它 worker 不得再领取新对');
  assert.equal(refStarted, FP_CONCURRENCY, 'reject 后不得新发参考请求');
  assert.equal(ctx.evidence.size(), 0);

  pendingRef[0]?.resolve(okResult('42'));
  await assert.rejects(probePromise, (error: unknown) => error === boom);
  assert.equal(mainStarted, FP_CONCURRENCY);
  assert.equal(refStarted, FP_CONCURRENCY);
  // 全部在途对落停后 reject：已落停的请求（pair 0 仅参考、pair 1..N-1 主+参）须按序落证据，不随配额异常丢失
  const expectedAfterReject: string[] = ['fp-random reference #1'];
  for (let i = 2; i <= FP_CONCURRENCY; i += 1) expectedAfterReject.push(`fp-random main #${i}`, `fp-random reference #${i}`);
  assert.deepEqual(ctx.evidence.all().map((record) => record.label), expectedAfterReject);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(mainStarted, FP_CONCURRENCY);
  assert.equal(refStarted, FP_CONCURRENCY);
});

test('fingerprint: 两侧同用链式不等式包装答案时不得把端点当答案（不判 warn 65 / 不标采样污染）', async () => {
  // 两侧都以 `1 ≤ 42 ≤ 100` 风格作答：解析器必须整条剥离链式不等式（不得取端点 1），
  // 两侧样本因此全部不可解析 → 诚实判 insufficient，且不得因「唯一取值=1」被判采样污染或 warn 65。
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const outcome = await probeFingerprint(
    fingerprintCtx({
      main: fakeClient(['1 ≤ 42 ≤ 100'], mainRequests, LOGPROB_A),
      reference: fakeClient(['1 ≤ 42 ≤ 100'], refRequests, LOGPROB_A),
    }),
  );
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'unknown');
  assert.equal(outcome.metrics['fp_verdict'], 'insufficient');
  assert.equal(outcome.metrics['sample_usable_main'], 0);
  assert.equal(outcome.metrics['sample_usable_reference'], 0);
  assert.equal(outcome.metrics['parse_rate_main'], 0);
  assert.equal(outcome.metrics['parse_rate_reference'], 0);
  assert.equal(outcome.metrics['fp_output_degenerate'], 0);
  assert.equal(outcome.metrics['fp_behavior_contaminated'], 0);
  assert.ok(outcome.findings.every((finding) => finding.level !== 'fail' && finding.level !== 'warn'));
});

test('fingerprint: 十位桶一致而 100 桶单独显著时 headline 必须引用细粒度统计（不得显示 JSD 0.000 / p_adj=1.0000）', async () => {
  // 主 1/2 交替、参考 9/10 交替：十位桶两侧同落入第 1 桶（粗分辨率完全一致），100 桶完全分离。
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const outcome = await probeFingerprint(
    fingerprintCtx({
      main: fakeClient(['1', '2'], mainRequests, null),
      reference: fakeClient(['9', '10'], refRequests, null),
    }),
  );
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'fail');
  assert.equal(outcome.score, 30);
  assert.equal(outcome.metrics['fp_verdict'], 'mismatch');
  assert.equal(outcome.metrics['fp_jsd_bits'], 0);
  assert.equal(outcome.metrics['fp_jsd_p_adj'], 1);
  assert.equal(outcome.metrics['fp_effect_resolution'], 'fine');
  assert.ok((outcome.metrics['fp_fine_jsd_bits'] as number) > 0.5);
  assert.ok((outcome.metrics['fp_fine_jsd_p_adj'] as number) <= 0.01);
  assert.equal(outcome.metrics['fp_fine_halves_replicate'], 1);
  assert.match(outcome.headline, /100 桶/);
  assert.doesNotMatch(outcome.headline, /JSD 0\.000 bits/);
  assert.doesNotMatch(outcome.headline, /p_adj=1\.0000/);
  assert.match(
    outcome.headline,
    new RegExp(`JSD ${(outcome.metrics['fp_fine_jsd_bits'] as number).toFixed(3)} bits`),
  );
});

test('fingerprint: logprob 可比≥4 但存在不可信/失败样本时必须披露剔除数与失败原因', async () => {
  // 前 4 题两侧正常、后 2 题两侧 503：comparable=4 已达门槛，但剔除样本与 HTTP 失败必须如实披露。
  let mainLogprobCalls = 0;
  let refLogprobCalls = 0;
  const mainInner = fakeClient(TEXT_A, [], LOGPROB_A);
  const refInner = fakeClient(TEXT_A, [], LOGPROB_A);
  const main: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    async chat(request: ChatRequest): Promise<ChatResult> {
      if (request.logprobs === true) {
        mainLogprobCalls += 1;
        if (mainLogprobCalls > 4) return failResult(503, 'upstream overloaded');
      }
      return mainInner.chat(request);
    },
  };
  const reference: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    async chat(request: ChatRequest): Promise<ChatResult> {
      if (request.logprobs === true) {
        refLogprobCalls += 1;
        if (refLogprobCalls > 4) return failResult(503, 'upstream overloaded');
      }
      return refInner.chat(request);
    },
  };
  const outcome = await probeFingerprint(fingerprintCtx({ main, reference }));
  assert.equal(outcome.metrics['fp_logprob_supported'], 1);
  assert.equal(outcome.metrics['fp_logprob_comparable'], 4);
  assert.equal(outcome.metrics['fp_logprob_untrusted'], 2);
  assert.equal(outcome.metrics['fp_logprob_http_failed_main'], 2);
  assert.equal(outcome.metrics['fp_logprob_http_failed_reference'], 2);
  assert.equal(outcome.level, 'pass');
  const disclosure = outcome.findings.find((finding) => /logprob 维度已剔除/.test(finding.message));
  assert.ok(disclosure, `应披露 logprob 剔除样本：${outcome.findings.map((f) => f.message).join(' | ')}`);
  assert.equal(disclosure?.level, 'info');
  assert.match(disclosure?.message ?? '', /剔除 2 条不可信样本/);
  assert.match(disclosure?.message ?? '', /可比 4 条/);
  assert.match(disclosure?.message ?? '', /HTTP 503/);
  assert.match(disclosure?.message ?? '', /upstream overloaded/);
});

test('fingerprint: logprob 可比 <4 条且含 HTTP 失败时，披露失败侧计数与首次错误而非只写笼统不可信', async () => {
  let mainLogprobCalls = 0;
  const mainInner = fakeClient(TEXT_A, [], LOGPROB_A);
  const main: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    chat(request: ChatRequest): Promise<ChatResult> {
      if (request.logprobs === true) {
        mainLogprobCalls += 1;
        if (mainLogprobCalls > 2) return Promise.resolve(failResult(503, 'logprob upstream overloaded'));
      }
      return mainInner.chat(request);
    },
  };
  const outcome = await probeFingerprint(
    fingerprintCtx({
      main,
      reference: fakeClient(TEXT_A, [], LOGPROB_A),
    }),
  );
  assert.equal(outcome.metrics['fp_logprob_supported'], 1);
  assert.equal(outcome.metrics['fp_logprob_comparable'], 2);
  assert.equal(outcome.metrics['fp_logprob_untrusted'], 4);
  assert.equal(outcome.metrics['fp_logprob_http_failed_main'], 4);
  assert.equal(outcome.metrics['fp_logprob_http_failed_reference'], 0);
  assert.equal(outcome.level, 'pass');
  const disclosure = outcome.findings.find((finding) => finding.message.includes('logprob 可比样本不足'));
  assert.ok(disclosure, `应有 logprob 可比不足披露：${outcome.findings.map((f) => f.message).join(' | ')}`);
  assert.equal(disclosure.level, 'info');
  assert.match(disclosure.message, /主失败 4 条/);
  assert.match(disclosure.message, /HTTP 503/);
  assert.match(disclosure.message, /logprob upstream overloaded/);
});

test('fingerprint: 早停但完成样本达可用门槛时，分半按已完成对数切中点且完成数 <40 不启用 split', async () => {
  // 场景 A：sampleTarget=64，前 32 对主/参均成功（主可用 32 恰达 50% 下限，进入分半路径），随后主端连续 503 触发早停（完成 m∈[40,43] 对）。
  // 旧实现按 sampleTarget/2=32 切，导致后半 mainValues.slice(32) 全为失败 null（后半 0 个可用样本），fp_split_enabled=0。
  const buildMain = (okPairs: number, samples: number) => {
    const inner = fakeClient(randomTexts(51, 100, samples), [], LOGPROB_A);
    let calls = 0;
    return {
      client: {
        baseUrl: 'http://127.0.0.1:0/v1',
        chat(request: ChatRequest): Promise<ChatResult> {
          if (request.logprobs === true) return inner.chat(request);
          const index = calls;
          calls += 1;
          if (index >= okPairs) return Promise.resolve(failResult(503, 'main upstream overloaded'));
          return inner.chat(request);
        },
      } satisfies OpenAIClient,
      calls: () => calls,
    };
  };

  const scenarioA = buildMain(32, 64);
  const outcomeA = await probeFingerprint(
    fingerprintCtx({
      main: scenarioA.client,
      reference: fakeClient(randomTexts(51, 100, 64), [], LOGPROB_A),
      samples: 64,
    }),
  );
  const completedA = scenarioA.calls();
  assert.equal(outcomeA.metrics['fp_sample_early_stopped'], 1);
  assert.ok(completedA >= 40 && completedA < 64, `场景 A 完成对应在 [40,64) 内，实得 ${completedA}`);
  assert.equal(outcomeA.metrics['sample_usable_main'], 32);
  assert.equal(outcomeA.status, 'ok', `可用样本达标时不应落入 insufficient：${outcomeA.headline}`);
  assert.equal(outcomeA.metrics['fp_split_enabled'], 1, '已完成 ≥40 对且前后半各有 ≥6 个可用样本时应启用分半');
  assert.notEqual(outcomeA.metrics['fp_half1_p_adj'], null);
  assert.notEqual(outcomeA.metrics['fp_half2_p_adj'], null);

  // 场景 B：sampleTarget=40，前 20 对成功（主可用 20 恰达 50%），随后连续 503 早停（完成 m∈[28,31] 对，<40）。
  // 旧实现只看 sampleTarget>=40，会在仅 28 对完成、后半仅 8 个样本时启用分半；现按已完成对数不足 40 判 fp_split_enabled=0。
  const scenarioB = buildMain(20, 40);
  const outcomeB = await probeFingerprint(
    fingerprintCtx({
      main: scenarioB.client,
      reference: fakeClient(randomTexts(52, 100, 40), [], LOGPROB_A),
      samples: 40,
    }),
  );
  const completedB = scenarioB.calls();
  assert.equal(outcomeB.metrics['fp_sample_early_stopped'], 1);
  assert.ok(completedB >= 20 && completedB < 40, `场景 B 完成对应在 [20,40) 内，实得 ${completedB}`);
  assert.equal(outcomeB.metrics['sample_usable_main'], 20);
  assert.equal(outcomeB.status, 'ok');
  assert.equal(outcomeB.metrics['fp_split_enabled'], 0, '实际完成对数不足 40 时不应启用分半判定');
  assert.equal(outcomeB.metrics['fp_half1_p_adj'], null);
  assert.equal(outcomeB.metrics['fp_half2_p_adj'], null);
});

test('fingerprint: logprob 非首题遇 401/配额硬失败立即停止后续题目（首题行为保持披露 HTTP 401）', async () => {
  for (const hardFailure of [
    { status: 401, error: 'invalid api key' },
    { status: 429, error: 'quota exhausted: insufficient balance' },
  ]) {
    let mainLogprobCalls = 0;
    let refLogprobCalls = 0;
    const mainInner = fakeClient(randomTexts(61, 100, 64), [], LOGPROB_A);
    const refInner = fakeClient(randomTexts(62, 100, 64), [], LOGPROB_A);
    const main: OpenAIClient = {
      baseUrl: 'http://127.0.0.1:0/v1',
      async chat(request: ChatRequest): Promise<ChatResult> {
        if (request.logprobs === true) {
          mainLogprobCalls += 1;
          if (mainLogprobCalls > 1) return failResult(hardFailure.status, hardFailure.error);
        }
        return mainInner.chat(request);
      },
    };
    const reference: OpenAIClient = {
      baseUrl: 'http://127.0.0.1:0/v1',
      async chat(request: ChatRequest): Promise<ChatResult> {
        if (request.logprobs === true) refLogprobCalls += 1;
        return refInner.chat(request);
      },
    };
    const outcome = await probeFingerprint(fingerprintCtx({ main, reference }));
    assert.equal(mainLogprobCalls, 2, `logprob 第 2 题硬失败后不得继续发第 3-6 题（${JSON.stringify(hardFailure)}）`);
    assert.equal(refLogprobCalls, 2, '成对采样下参考侧 logprob 调用数应与主侧一致');
    assert.equal(outcome.metrics['fp_logprob_supported'], 1, '首题可用故 supported 仍为 1');
    assert.equal(outcome.metrics['fp_logprob_comparable'], 1);
    assert.equal(outcome.metrics['fp_logprob_http_failed_main'], 1);
    assert.equal(outcome.metrics['fp_logprob_http_failed_reference'], 0);
    assert.equal(outcome.metrics['fp_logprob_divergent'], 0);
    assert.ok(
      outcome.findings.some(
        (finding) =>
          finding.message.includes('logprob 可比样本不足') &&
          finding.message.includes('主失败 1 条') &&
          finding.message.includes(`HTTP ${hardFailure.status}`),
      ),
      `应披露 logprob 失败计数与首次错误：${outcome.findings.map((f) => f.message).join(' | ')}`,
    );
  }

  // 首题即 401：仍走 supported:false 分支并明确归因 HTTP 401（不归因「网关常见剥除」）。
  let firstPromptMainLogprob = 0;
  const first401Inner = fakeClient(randomTexts(63, 100, 64), [], LOGPROB_A);
  const first401Main: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    async chat(request: ChatRequest): Promise<ChatResult> {
      if (request.logprobs === true) {
        firstPromptMainLogprob += 1;
        return failResult(401, 'invalid api key');
      }
      return first401Inner.chat(request);
    },
  };
  const first401Outcome = await probeFingerprint(
    fingerprintCtx({
      main: first401Main,
      reference: fakeClient(randomTexts(64, 100, 64), [], LOGPROB_A),
    }),
  );
  assert.equal(firstPromptMainLogprob, 1);
  assert.equal(first401Outcome.metrics['fp_logprob_supported'], 0);
  assert.ok(
    first401Outcome.findings.some(
      (finding) =>
        finding.message.includes('logprob 请求失败') &&
        finding.message.includes('HTTP 401') &&
        !finding.message.includes('网关常见剥除'),
    ),
  );
});

test('fingerprint: 指纹随机流独立于共享 ctx.rng（下游 decoy/quality 题集不受开关、解析率或早停影响）', async () => {
  const seed = 12345;
  const runScenario = async (texts: string[]) => {
    const ctx = fingerprintCtx({
      main: fakeClient(texts, [], LOGPROB_A),
      reference: fakeClient(randomTexts(99, 100, 64), [], LOGPROB_A),
      seed,
      samples: 64,
    });
    const outcome = await probeFingerprint(ctx);
    return { outcome, draws: [ctx.rng.next(), ctx.rng.next(), ctx.rng.next(), ctx.rng.next()] };
  };

  const full = await runScenario(randomTexts(11, 100, 64));
  assert.equal(full.outcome.status, 'ok');

  const oneBlank = randomTexts(11, 100, 64);
  oneBlank[5] = '';
  const partial = await runScenario(oneBlank);
  assert.equal(partial.outcome.metrics['sample_usable_main'], 63);

  // 可用样本不足（20 < 32 且解析率 <50%）→ 提前返回 insufficient、不执行任何置换检验。
  const sparse = Array.from({ length: 64 }, (_, i) => (i < 20 ? String(1 + ((i * 37) % 100)) : ''));
  const insufficientOutcome = await runScenario(sparse);
  assert.equal(insufficientOutcome.outcome.status, 'insufficient');

  // 共享 rng 零消耗：无论全量、掉样本还是未进入置换分支，指纹结束后共享 rng 均停在初始位置。
  const freshRng = createRng(seed);
  const expectedNext = [freshRng.next(), freshRng.next(), freshRng.next(), freshRng.next()];

  assert.deepEqual(full.draws, expectedNext, '指纹探针不得消耗共享 ctx.rng');
  assert.deepEqual(partial.draws, expectedNext, '1 条样本变为空正文不得推移下游共享 rng');
  assert.deepEqual(insufficientOutcome.draws, expectedNext, '未进入置换分支也不得改变下游共享 rng 位置');

  // 同 seed 同数据下独立 rng 自身仍逐项可复现。
  const repeatFull = await runScenario(randomTexts(11, 100, 64));
  assert.deepEqual(repeatFull.outcome.metrics, full.outcome.metrics);
});

// 按样本序号确定性生成「上下半区倾斜」随机数：half1 均匀 1..100，half2 以 pUpperHalf2 概率落 51..100。
// 序号级独立 rng（seed*100003 + index*7919 + 侧偏移）保证与请求完成顺序无关、逐项可复现。
function tiltClient(
  side: 'main' | 'reference',
  samples: number,
  pUpperHalf2: number,
  seed: number,
): OpenAIClient {
  let randomIndex = 0;
  return {
    baseUrl: 'http://127.0.0.1:0/v1',
    async chat(request: ChatRequest): Promise<ChatResult> {
      if (request.logprobs === true) {
        return {
          ...okResult(LOGPROB_A.token, 12),
          logprobs: { content: [{ token: LOGPROB_A.token, logprob: LOGPROB_A.logprob, top_logprobs: LOGPROB_A.top }] },
        };
      }
      const index = randomIndex;
      randomIndex += 1;
      const rng = createRng(seed * 100003 + index * 7919 + (side === 'main' ? 17 : 29));
      const half = index < samples / 2 ? 1 : 2;
      const pUpper = half === 1 ? 0.5 : pUpperHalf2;
      const upper = rng.next() < pUpper;
      const value = upper ? 51 + Math.floor(rng.next() * 50) : 1 + Math.floor(rng.next() * 50);
      return okResult(String(value), 10);
    },
  };
}

test('fingerprint: 主/参考同向同幅漂移（参考自身半段强显著、负向交互不显著）→ 参考基线不稳 insufficient，不判 match/pass 100', async () => {
  const outcome = await probeFingerprint(
    fingerprintCtx({
      main: tiltClient('main', 64, 1, 7),
      reference: tiltClient('reference', 64, 1, 7),
      seed: 7,
      samples: 64,
    }),
  );

  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.metrics['fp_verdict'], 'insufficient');
  assert.equal(outcome.metrics['fp_ref_self_drift_strong'], 1);
  assert.equal(outcome.metrics['fp_reference_unstable'], 1);
  // 触发依据是参考自身半段强显著，而非「参考漂移大于主端点」的负向交互合取门（该门在此不显著）。
  assert.ok((outcome.metrics['fp_split_p_reference_coarse'] as number) <= 0.01);
  assert.ok((outcome.metrics['fp_split_excess_reference_coarse'] as number) >= 0.10);
  assert.ok((outcome.metrics['fp_interaction_ref_neg_p_adj'] as number) > 0.05);
  assert.ok((outcome.metrics['fp_fine_interaction_ref_neg_p_adj'] as number) > 0.05);
  // 整轮与主向交互均干净：仅靠负向交互合取门时会落到 match/pass 100。
  assert.ok((outcome.metrics['fp_jsd_p_adj'] as number) > 0.05);
  assert.ok((outcome.metrics['fp_interaction_p_adj'] as number) > 0.05);
  assert.equal(outcome.metrics['fp_half_strong_any'], 0);
  assert.match(outcome.headline, /参考.*(漂移|基线不稳定)/);
  assert.ok(outcome.findings.some((finding) => finding.level === 'warn' && /参考基线不稳定/.test(finding.message)));
  assert.ok(outcome.findings.every((finding) => finding.level !== 'fail'));
});

test('fingerprint: 整轮与主向交互均不显著但存在半段强显著偏离 → 判 inconclusive/warn 65，不判 match/pass 100', async () => {
  const outcome = await probeFingerprint(
    fingerprintCtx({
      main: tiltClient('main', 64, 0.8, 23),
      reference: tiltClient('reference', 64, 0.2, 23),
      seed: 23,
      samples: 64,
    }),
  );

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.score, 65);
  assert.equal(outcome.metrics['fp_verdict'], 'inconclusive');
  assert.equal(outcome.metrics['fp_half_strong_any'], 1);
  assert.equal(outcome.metrics['fp_half_asymmetry_strong'], 1);
  // 整轮（十位桶 + 100 桶）与主向交互均不显著、参考稳定、logprob 未偏离：无半段门时会落到 match/pass 100。
  assert.ok((outcome.metrics['fp_jsd_p_adj'] as number) > 0.05);
  assert.ok((outcome.metrics['fp_fine_jsd_p_adj'] as number) > 0.05);
  assert.ok((outcome.metrics['fp_interaction_p_adj'] as number) > 0.05);
  assert.ok((outcome.metrics['fp_fine_interaction_p_adj'] as number) > 0.05);
  assert.equal(outcome.metrics['fp_reference_unstable'], 0);
  assert.equal(outcome.metrics['fp_routing_split'], 0);
  assert.equal(outcome.metrics['fp_logprob_divergent'], 0);
  assert.match(outcome.headline, /半段级显著偏离/);
  assert.ok(outcome.findings.some((finding) => finding.level === 'warn' && /半段级显著偏离/.test(finding.message)));
  assert.ok(outcome.findings.every((finding) => finding.level !== 'fail'));
});

test('fingerprint: 模型名规范化后为空（openai/ vs anthropic/）→ insufficient 且零请求、零证据', async () => {
  const mainRequests: ChatRequest[] = [];
  const refRequests: ChatRequest[] = [];
  const ctx = fingerprintCtx({
    main: fakeClient(TEXT_A, mainRequests, null),
    reference: fakeClient(TEXT_A, refRequests, null),
    referenceModel: 'anthropic/',
  });
  ctx.cfg.model = 'openai/';
  const outcome = await probeFingerprint(ctx);

  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.metrics['fp_skipped'], 1);
  assert.equal(outcome.metrics['fp_verdict'], 'insufficient');
  assert.match(outcome.headline, /不是同一模型/);
  assert.equal(mainRequests.length, 0);
  assert.equal(refRequests.length, 0);
  assert.equal(ctx.evidence.size(), 0);
});
