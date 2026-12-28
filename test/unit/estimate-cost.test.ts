import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateCost } from '../../src/cli.js';
import type { RunConfig } from '../../src/types.js';

function cfg(overrides: Partial<RunConfig>): RunConfig {
  return {
    model: 'gpt-4o',
    deep: false,
    claimedContext: 32000,
    expect: [],
    ...overrides,
  } as RunConfig;
}

test('estimateCost: low-cost default (1 sample/depth, 5 billing levels, 9 TTFT calls)', () => {
  const standard = estimateCost(cfg({}));
  assert.equal(standard.calls, 58);
  assert.equal(standard.inputTokens, 239400);
  // --deep 默认 3 轮质量题集：quality 15→45 题 + 复采样上限 12→36，较旧估算 +54 calls
  assert.equal(estimateCost(cfg({ deep: true })).calls, 151);
  // 显式 --quality-samples 3 覆盖标准档（与 --deep 同轮数，但不带 deep 其余扩样）
  assert.equal(estimateCost(cfg({ qualitySamples: 3 })).calls, 112);
  // 显式 1 轮即便叠加 --deep 也只跑 1 轮质量题集（deep 其余扩样保留）
  assert.equal(estimateCost(cfg({ deep: true, qualitySamples: 1 })).calls, 97);
  assert.equal(estimateCost(cfg({ expect: ['vision', 'tool'] })).calls, 63);
  // 统计定论档（用户显式 --context-samples 3）保留 2 发确认复采
  assert.equal(estimateCost(cfg({ contextSamples: 3 })).calls, 72);
});

test('estimateCost: a full reference endpoint adds up to 50 calls and 12000 input tokens', () => {
  const withReference = estimateCost(
    cfg({
      referenceBaseUrl: 'https://reference.example.com/v1',
      referenceApiKey: 'ref-key',
      referenceModel: 'gpt-4o',
    }),
  );
  // 26（质量 12 + tokenizer 14）+ 24（logprob 两轮最坏情形）
  assert.equal(withReference.calls, 108);
  assert.equal(withReference.inputTokens, 251400);
  assert.equal(
    estimateCost(
      cfg({
        expect: ['vision', 'tool'],
        referenceBaseUrl: 'https://reference.example.com/v1',
        referenceApiKey: 'ref-key',
        referenceModel: 'gpt-4o',
      }),
    ).calls,
    113,
  );
});

test('estimateCost: reference model mismatch skips logprob calls (canonical model)', () => {
  const mismatch = estimateCost(
    cfg({
      referenceBaseUrl: 'https://reference.example.com/v1',
      referenceApiKey: 'ref-key',
      referenceModel: 'claude-3-5-sonnet',
    }),
  );
  assert.equal(mismatch.calls, 84);
  assert.equal(mismatch.inputTokens, 251400);

  const sameCanonical = estimateCost(
    cfg({
      model: 'openai/gpt-4o',
      referenceBaseUrl: 'https://reference.example.com/v1',
      referenceApiKey: 'ref-key',
      referenceModel: 'gpt-4o',
    }),
  );
  assert.equal(sameCanonical.calls, 108);
});

test('estimateCost: reference quality pairing scales with question-bank rounds (tokenizer/logprob fixed)', () => {
  const reference = {
    referenceBaseUrl: 'https://reference.example.com/v1',
    referenceApiKey: 'ref-key',
    referenceModel: 'gpt-4o',
  };
  // 3 轮题集：reference 质量配对 12→36 calls，输入 tokens 12000→36000；tokenizer 14 + logprob 24 固定
  const withReference = estimateCost(cfg({ qualitySamples: 3, ...reference }));
  assert.equal(withReference.calls, 112 + 74);
  assert.equal(withReference.inputTokens, 239400 + 36000);
  const deepWithReference = estimateCost(cfg({ deep: true, ...reference }));
  assert.equal(deepWithReference.calls, 151 + 74);
});

test('estimateCost: opt-in fingerprint adds paired samples + logprob only when enabled', () => {
  const reference = {
    referenceBaseUrl: 'https://reference.example.com/v1',
    referenceApiKey: 'ref-key',
    referenceModel: 'gpt-4o',
  };
  const enabled = estimateCost(cfg({ ...reference, fingerprint: true }));
  // 108（参考基础）+ 64×2（随机数配对）+ 12（logprob 6 题 × 2 侧）
  assert.equal(enabled.calls, 248);
  assert.equal(enabled.inputTokens, 251400 + 64 * 2 * 32 + 12 * 16);
  assert.equal(estimateCost(cfg({ ...reference, fingerprint: true, fingerprintSamples: 20 })).calls, 160);
  // 未开启 flag 时 --fingerprint-samples 不改变预估
  assert.equal(estimateCost(cfg({ ...reference, fingerprintSamples: 20 })).calls, 108);
  // 参考模型不同名（logprob 不适用）时 fingerprint 不叠加预估
  assert.equal(
    estimateCost(cfg({ ...reference, referenceModel: 'claude-3-5-sonnet', fingerprint: true })).calls,
    84,
  );
  // 库调用方绕过 CLI 传越界/小数样本数时，预估与探针共用 clamp 口径（夹到 [20,400]）
  assert.equal(estimateCost(cfg({ ...reference, fingerprint: true, fingerprintSamples: 5 })).calls, 160);
  assert.equal(estimateCost(cfg({ ...reference, fingerprint: true, fingerprintSamples: 12.9 })).calls, 160);
  assert.equal(estimateCost(cfg({ ...reference, fingerprint: true, fingerprintSamples: 999 })).calls, 108 + 2 * 400 + 12);
  assert.equal(
    estimateCost(cfg({ ...reference, fingerprint: true, fingerprintSamples: Number.NaN })).calls,
    248,
  );
  assert.equal(estimateCost(cfg({ ...reference, fingerprint: true, fingerprintSamples: -5 })).calls, 160);
  assert.equal(
    estimateCost(cfg({ ...reference, fingerprint: true, fingerprintSamples: Number.POSITIVE_INFINITY })).calls,
    248,
  );
});
