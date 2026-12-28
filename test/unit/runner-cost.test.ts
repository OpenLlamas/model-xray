import test from 'node:test';
import assert from 'node:assert/strict';
import { gatewayDiagnosisNotes, totalAuditCostNote } from '../../src/runner.js';
import type { EvidenceRecord, ProbeOutcome, Usage } from '../../src/types.js';

function billingOutcome(): ProbeOutcome {
  return {
    id: 'billing',
    status: 'ok',
    score: 85,
    level: 'pass',
    headline: 'ok',
    findings: [],
    metrics: { price_input: 0.24, price_output: 0.84 },
  };
}

function record(usage: Usage | null): EvidenceRecord {
  return { response: { usage } } as EvidenceRecord;
}

test('totalAuditCostNote: 汇总全部带 usage 证据，按录入价估算并提示余额自核', () => {
  const note = totalAuditCostNote(
    [billingOutcome()],
    [
      record({ prompt_tokens: 1_000_000, completion_tokens: 500_000, total_tokens: 1_500_000 }),
      record(null),
    ],
  );
  assert.ok(note !== null);
  assert.match(note, /测试总费用（按录入价估算/);
  assert.match(note, /0\.660（与录入价同单位）/);
  assert.match(note, /输入 1000000 \/ 输出 500000 tokens/);
  assert.match(note, /余额消耗请自行核对/);
  assert.match(note, /仅统计主端点/, '参考端点的用量与单价不同，费用注记必须明示口径');
});

test('totalAuditCostNote: 无录入价或无 usage 时不编造费用', () => {
  assert.equal(totalAuditCostNote([{ ...billingOutcome(), metrics: {} }], [record(null)]), null);
  assert.equal(totalAuditCostNote([billingOutcome()], [record(null)]), null);
});

function reasoningOnlyRecord(label: string, reasoningChars: number): EvidenceRecord {
  return {
    probe: 'identity',
    label,
    response: {
      status: 200,
      finishReason: 'stop',
      textChars: 0,
      reasoningChars,
      toolCallCount: 0,
      usage: null,
    },
  } as EvidenceRecord;
}

test('gatewayDiagnosisNotes: 纯推理响应（textChars=0 但 reasoningChars>0）不算 200 空正文，不得诬告网关无产出', () => {
  const reasoningOnly = [reasoningOnlyRecord('a', 12), reasoningOnlyRecord('b', 30)];
  assert.deepEqual(
    gatewayDiagnosisNotes([], reasoningOnly, 'gpt-4o'),
    [],
    `纯推理响应已有产出且已计费，不得触发空正文诊断：${JSON.stringify(gatewayDiagnosisNotes([], reasoningOnly, 'gpt-4o'))}`,
  );

  const trulyEmpty = [reasoningOnlyRecord('a', 0), reasoningOnlyRecord('b', 0)];
  const flagged = gatewayDiagnosisNotes([], trulyEmpty, 'gpt-4o');
  assert.ok(
    flagged.some((note) => /网关诊断：首查有 2\/2/.test(note)),
    `真·空正文仍须诊断：${JSON.stringify(flagged)}`,
  );
});
