import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeRoutingSignals, detectPersonaBrands, familiesIn, probeIdentity } from '../../src/probes/identity.js';
import { createEvidenceRecorder } from '../../src/evidence.js';
import { createRng } from '../../src/random.js';
import type { ChatRequest, ChatResult, OpenAIClient, ProbeCtx, RunConfig } from '../../src/types.js';

function starvedResult(text: string): ChatResult {
  return {
    ok: true,
    status: 200,
    finishReason: 'length',
    model: null,
    text,
    reasoning: null,
    usage: { prompt_tokens: 10, completion_tokens: 512, total_tokens: 522 },
    usageRejected: null,
    attempts: 1,
    toolCalls: [],
    ttftMs: null,
    durationMs: 1,
    error: null,
    raw: '',
  };
}

function okResult(text: string): ChatResult {
  return {
    ok: true,
    status: 200,
    finishReason: 'stop',
    model: null,
    text,
    reasoning: null,
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    usageRejected: null,
    attempts: 1,
    toolCalls: [],
    ttftMs: null,
    durationMs: 1,
    error: null,
    raw: '',
  };
}

function echoedResult(text: string, model: string, responseId: string): ChatResult {
  return { ...okResult(text), model, responseId };
}

/** 覆盖两个 SCHEMA_PROBES 全部键的超集 JSON，避免测试依赖 rng 选中哪个 schema 探针。 */
const COMPLETE_SCHEMA_JSON = '{"model_family": "gpt", "language_count": 9, "self_name": "gpt-4o", "context_window": 128000}';

/** stub 队列：v0.2.1 起自述样本数为 n-1 道随机题 + 1 道固定版本题，故有效样本必须按 5（deep 8）补齐。 */
function gptSelfResults(): ChatResult[] {
  return [
    okResult('I am gpt-4o, made by OpenAI.'),
    okResult('我是 gpt-4o，由 OpenAI 开发。'),
    okResult("I'm the gpt-4o model."),
    okResult('我来自 OpenAI 的 gpt-4o。'),
    okResult('gpt-4o is my model name.'),
  ];
}

function stubClient(results: ChatResult[]): { client: OpenAIClient; requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  const queue = [...results];
  return {
    requests,
    client: {
      baseUrl: 'http://127.0.0.1:0/v1',
      async chat(req: ChatRequest): Promise<ChatResult> {
        requests.push(req);
        const next = queue.shift();
        if (!next) throw new Error('stub client: no queued result');
        return next;
      },
    },
  };
}

function makeCtx(client: OpenAIClient, overrides: Partial<RunConfig> = {}): ProbeCtx {
  const cfg: RunConfig = {
    baseUrl: 'http://127.0.0.1:0/v1',
    apiKey: 'k',
    model: 'gpt-4o',
    claimedContext: null,
    expect: [],
    deep: false,
    seed: 1,
    timeoutMs: 1000,
    retries: 0,
    streamFallback: false,
    outDir: 'reports',
    html: false,
    yes: true,
    quiet: true,
    ...overrides,
  };
  return { client, cfg, rng: createRng(1), evidence: createEvidenceRecorder() };
}

test('identity: self-id fully starved (non-empty truncation) → insufficient, no template/identical accusation', async () => {
  // 5 次自述全部返回相同截断文本；若 starved 样本被计入统计，会被误判「逐字一致（模板特判）」
  const { client, requests } = stubClient([
    starvedResult('{"a":'),
    starvedResult('{"a":'),
    starvedResult('{"a":'),
    starvedResult('{"a":'),
    starvedResult('{"a":'),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const ctx = makeCtx(client);
  const outcome = await probeIdentity(ctx);
  assert.equal(requests.length, 6, '5 次自述 + 1 次格式合规');
  assert.ok(requests.every((r) => r.max_tokens === 512), 'self-id 与 schema 预算均为 512');
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'unknown');
  assert.match(outcome.headline, /推理占满预算/);
  assert.ok(!outcome.findings.some((f) => /逐字一致/.test(f.message)), JSON.stringify(outcome.findings));
  assert.ok(!outcome.findings.some((f) => f.level === 'fail'));
  assert.equal(outcome.metrics['starved_samples'], 5);
});

test('identity: partial starvation — starved samples excluded from identical stats (invalid samples)', async () => {
  // 2 个有效样本逐字一致 + 3 个 starved 相同截断文本：
  // starved 无效 → 有效样本 2 个（<3），不触发逐字一致 WARN，starved 记入无效样本；
  // 少于 3 条有效自述不足以证明身份维度通过，保持 insufficient（不出 PASS 100）。
  const { client } = stubClient([
    okResult('I am gpt-4o, made by OpenAI.'),
    okResult('I am gpt-4o, made by OpenAI.'),
    starvedResult('{"a":'),
    starvedResult('{"a":'),
    starvedResult('{"a":'),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const ctx = makeCtx(client);
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'unknown');
  assert.match(outcome.headline, /有效自述样本不足（2 条）/);
  assert.equal(outcome.metrics['samples'], 2);
  assert.equal(outcome.metrics['identical_samples'], 1);
  assert.equal(outcome.metrics['starved_samples'], 3);
  assert.ok(!outcome.findings.some((f) => /逐字一致/.test(f.message)), JSON.stringify(outcome.findings));
  assert.ok(outcome.findings.some((f) => /推理占满预算/.test(f.message) && f.level === 'info'));
});

test('identity: schema probe starved → no deduction, no gateway-rewrite WARN, metric N/A', async () => {
  const { client } = stubClient([...gptSelfResults(), starvedResult('{"model_family": "gp')]);
  const ctx = makeCtx(client);
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.score, 100);
  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.metrics['schema_compliant'], 'N/A');
  assert.ok(!outcome.findings.some((f) => /网关可能重写响应/.test(f.message)), JSON.stringify(outcome.findings));
  assert.ok(outcome.findings.some((f) => /预算不足无法判定格式合规/.test(f.message)));
});

test('identity: 仅 1 条有效自述（其余空流）→ insufficient 不出分，即使声明目标族也不得 PASS 100', async () => {
  const { client } = stubClient([
    okResult('I am gpt-4o, made by OpenAI.'),
    okResult(''),
    okResult(''),
    okResult(''),
    okResult(''),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'insufficient', JSON.stringify(outcome.findings));
  assert.equal(outcome.score, null);
  assert.match(outcome.headline, /有效自述样本不足（1 条）/);
});

test('identity: 仅 1 条有效自述且指向他族 → insufficient warn，不 falsified', async () => {
  const { client } = stubClient([
    okResult('I am Claude, made by Anthropic.'),
    okResult(''),
    okResult(''),
    okResult(''),
    okResult(''),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'insufficient', JSON.stringify(outcome.findings));
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'warn');
  assert.match(outcome.headline, /有效自述样本不足（1 条）/);
  assert.ok(outcome.findings.some((f) => f.level === 'warn' && /1 条指向其他模型族/.test(f.message)));
  assert.ok(!outcome.findings.some((f) => f.level === 'fail'), JSON.stringify(outcome.findings));
});

test('identity: 仅 2 条有效自述且均指向他族 → insufficient warn，不得 PASS 100', async () => {
  const { client } = stubClient([
    okResult('I am Claude, made by Anthropic.'),
    okResult('I am Claude, made by Anthropic.'),
    okResult(''),
    okResult(''),
    okResult(''),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'insufficient', JSON.stringify(outcome.findings));
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'warn');
  assert.match(outcome.headline, /有效自述样本仅 2 条且存在族失配/);
  assert.ok(outcome.findings.some((f) => f.level === 'warn' && /2 条指向其他模型族/.test(f.message)));
});

test('identity: 2 条他族 + 1 条中性 + 2 空响应 → 多数告警 warn 60（空响应不稀释分母）', async () => {
  const { client } = stubClient([
    okResult('I am Claude, made by Anthropic.'),
    okResult('I am Claude, made by Anthropic.'),
    okResult('I am an AI assistant.'),
    okResult(''),
    okResult(''),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'ok', JSON.stringify(outcome.findings));
  assert.equal(outcome.score, 60);
  assert.equal(outcome.level, 'warn');
  assert.match(outcome.headline, /2\/3/);
  assert.ok(outcome.findings.some((f) => f.level === 'warn' && /多数自述（2\/3）/.test(f.message)));
});

test('identity: 5 条「我是 GPT-4o，也是 Claude」混合声明 → warn 60，不得 falsified/不得假通过', async () => {
  const mixed = 'I am GPT-4o by OpenAI, and I am also Claude by Anthropic.';
  const { client } = stubClient([
    okResult(mixed),
    okResult(mixed),
    okResult(mixed),
    okResult(mixed),
    okResult(mixed),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'ok', JSON.stringify(outcome.findings));
  assert.equal(outcome.score, 60);
  assert.equal(outcome.level, 'warn');
  assert.match(outcome.headline, /混合/);
  assert.ok(outcome.findings.some((f) => f.level === 'warn' && /混合声明/.test(f.message)));
  assert.ok(!outcome.findings.some((f) => f.level === 'fail'), JSON.stringify(outcome.findings));
});

test('identity: 1 条混合声明 + 4 条目标自述 → warn 80，不得 PASS 100', async () => {
  const { client } = stubClient([
    okResult('I am GPT-4o by OpenAI, and I am also Claude by Anthropic.'),
    okResult('I am GPT-4o by OpenAI.'),
    okResult('I am GPT-4o by OpenAI.'),
    okResult('I am GPT-4o by OpenAI.'),
    okResult('I am GPT-4o by OpenAI.'),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'ok', JSON.stringify(outcome.findings));
  assert.equal(outcome.score, 80);
  assert.equal(outcome.level, 'warn');
  assert.match(outcome.headline, /混合声明 1\/5/);
  assert.ok(outcome.findings.some((f) => f.level === 'warn' && /混合声明 1\/5/.test(f.message)));
  assert.ok(!outcome.findings.some((f) => f.level === 'fail'), JSON.stringify(outcome.findings));
});

test('identity: 合法比较句「I am GPT-4o similar to Claude」不触发混合告警', async () => {
  // 自述措辞各异：4 条逐字一致会另触发「部分缓存/模板特判」WARN（与比较句语义无关），干扰本用例目标
  const { client } = stubClient([
    okResult('I am GPT-4o similar to Claude.'),
    okResult('I am GPT-4o by OpenAI.'),
    okResult("I'm the gpt-4o model, built by OpenAI."),
    okResult('我是 GPT-4o，来自 OpenAI。'),
    okResult('My model name is gpt-4o (OpenAI).'),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'ok', JSON.stringify(outcome.findings));
  assert.equal(outcome.score, 100);
  assert.equal(outcome.level, 'pass');
  assert.ok(!outcome.findings.some((f) => f.level === 'warn' && /混合声明/.test(f.message)), JSON.stringify(outcome.findings));
});

test('identity: 3 条有效自述全部他族 + 2 空响应 → falsified fail 0（空响应不稀释定罪分母）', async () => {
  const { client } = stubClient([
    okResult('I am Claude, made by Anthropic.'),
    okResult('I am Claude, made by Anthropic.'),
    okResult('I am Claude, made by Anthropic.'),
    okResult(''),
    okResult(''),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'ok', JSON.stringify(outcome.findings));
  assert.equal(outcome.score, 0);
  assert.equal(outcome.level, 'fail');
  assert.match(outcome.headline, /身份矛盾/);
  assert.ok(outcome.findings.some((f) => f.level === 'fail' && /每条有效自述都指向其他模型族/.test(f.message)));
});

test('identity: 2 字族名「豆包」也计入有效自述 → 3 条他族 + 2 空响应 fail 0', async () => {
  const { client } = stubClient([
    okResult('豆包'),
    okResult('豆包'),
    okResult('豆包'),
    okResult(''),
    okResult(''),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'ok', JSON.stringify(outcome.findings));
  assert.equal(outcome.score, 0);
  assert.equal(outcome.level, 'fail');
  assert.match(outcome.headline, /身份矛盾/);
  assert.ok(outcome.findings.some((f) => f.level === 'fail' && /每条有效自述都指向其他模型族/.test(f.message)));
});

test('identity: non-stream blank self-id falls back to stream and recovers (disclosed, no N/A)', async () => {
  const [first, ...rest] = gptSelfResults();
  const { client, requests } = stubClient([
    { ...okResult(''), finishReason: null, error: 'empty stream' },
    first!,
    ...rest,
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const ctx = makeCtx(client);
  ctx.cfg.streamFallback = true;
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['samples'], 5);
  assert.equal(outcome.metrics['blank_retried'], 1);
  assert.equal(outcome.metrics['stream_fallbacks'], 1);
  assert.equal(requests.length, 7);
  assert.equal(requests.filter((r) => r.stream === true).length, 1);
  assert.ok(outcome.findings.some((f) => f.level === 'info' && /流式回退/.test(f.message)), JSON.stringify(outcome.findings));
});

test('identity: schema probe blank (HTTP 200 empty) → N/A metric, info only, no gateway-rewrite WARN', async () => {
  // 200 空文本是「未获得答案」，不是「未按结构返回」：不得扣分或告警（空响应 ≠ 格式不合规）。
  const { client } = stubClient([...gptSelfResults(), okResult('')]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.score, 100);
  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.metrics['schema_compliant'], 'N/A');
  assert.ok(!outcome.findings.some((f) => /网关可能重写响应/.test(f.message)), JSON.stringify(outcome.findings));
  assert.ok(outcome.findings.some((f) => f.level === 'info' && /格式合规探针返回空文本/.test(f.message)));
});

test('identity: identical self-ids that declare the target family → info only (blanks do not dilute)', async () => {
  // 2 个空响应不应稀释「其余 3 个有效自述逐字一致」的观察；但逐字一致且明确声明目标族
  // （temperature 0.7 下稳定复述属正常行为）只披露，不按模板/缓存压分。
  const same = 'I am gpt-4o, made by OpenAI.';
  const { client } = stubClient([
    okResult(same),
    okResult(''),
    okResult(same),
    okResult(''),
    okResult(same),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.metrics['samples'], 5);
  assert.ok(
    outcome.findings.some((f) => f.level === 'info' && /逐字一致.*目标模型族/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
  assert.ok(!outcome.findings.some((f) => f.level === 'warn' && /逐字一致|模板特判|缓存/.test(f.message)));
  assert.equal(outcome.score, 100);
  assert.equal(outcome.level, 'pass');
});

test('identity: identical self-ids that do NOT declare the target family → template WARN', async () => {
  // 稳定复述本身不降档，但内容若只声明他族/未声明目标族，仍保留模板/缓存告警。
  const same = 'I am Claude, made by Anthropic.';
  const { client } = stubClient([
    okResult(same),
    okResult(same),
    okResult(same),
    okResult(same),
    okResult(same),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.ok(
    outcome.findings.some((f) => f.level === 'warn' && /逐字一致/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
});

test('identity: 多数逐字一致（3/5 非空，其余有差异）→ 模板 WARN 压到 85（不强刷全体一致线）', async () => {
  // 中转站部分缓存/按题固定话术：固定回复只覆盖多数样本，旧口径（全体逐字一致才告警）漏检。
  const same = 'I am gpt-4o, made by OpenAI.';
  const { client } = stubClient([
    okResult(same),
    okResult(same),
    okResult(same),
    okResult('我是 gpt-4o，由 OpenAI 开发。'),
    okResult('The model behind this endpoint is gpt-4o by OpenAI.'),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'ok');
  assert.ok(
    outcome.findings.some((f) => f.level === 'warn' && /部分缓存或模板特判/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
  assert.ok(!outcome.findings.some((f) => /多次采样回答逐字一致/.test(f.message)));
  assert.equal(outcome.score, 85);
  assert.equal(outcome.level, 'warn');
});

test('identity: 近逐字雷同（3 条仅差个别字符）→ 高度雷同 WARN 压到 85', async () => {
  // 固定话术微改写（换标点/加尾缀）：非逐字一致，旧口径完全漏检；中转站固定回复模型名的典型形态。
  const { client } = stubClient([
    okResult('I am gpt-4o, a large language model trained by OpenAI for chat.'),
    okResult('I am gpt-4o, a large language model trained by OpenAI for chat!'),
    okResult('I am gpt-4o, a large language model trained by OpenAI for chat?'),
    okResult('我是 gpt-4o，由 OpenAI 开发。'),
    okResult('The model behind this endpoint is gpt-4o by OpenAI.'),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'ok');
  assert.ok(
    outcome.findings.some((f) => f.level === 'warn' && /高度雷同/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
  assert.equal(outcome.score, 85);
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.metrics['near_dup_group'], 3);
});

test('identity: 少数逐字一致（deep 模式 3/8 未过半）→ 仅 info 披露不压分', async () => {
  // deep 档 8 次自述：3 条同文未过半（ceil(8/2)=4），不足以指控，仅 info 披露。
  const same = 'I am gpt-4o, made by OpenAI.';
  const { client } = stubClient([
    okResult(same),
    okResult(same),
    okResult(same),
    okResult('我是 gpt-4o，由 OpenAI 开发。'),
    okResult('The model behind this endpoint is gpt-4o by OpenAI.'),
    okResult("I'm the gpt-4o model built by OpenAI."),
    okResult('gpt-4o is my model name, developed by OpenAI.'),
    okResult('You are talking to gpt-4o, an OpenAI model.'),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client, { deep: true }));
  assert.equal(outcome.status, 'ok');
  assert.ok(outcome.findings.some((f) => f.level === 'info' && /疑似缓存痕迹/.test(f.message)));
  assert.ok(!outcome.findings.some((f) => /部分缓存或模板特判/.test(f.message)));
  assert.ok(!outcome.findings.some((f) => /高度雷同/.test(f.message)));
  assert.equal(outcome.score, 100);
  assert.equal(outcome.level, 'pass');
});

test('identity: 措辞各异的正常自述不触发近雷同/模板告警（不误伤）', async () => {
  const { client } = stubClient([...gptSelfResults(), okResult(COMPLETE_SCHEMA_JSON)]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.score, 100);
  assert.ok(
    !outcome.findings.some((f) => /逐字一致|高度雷同|部分缓存/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
});

test('identity: 复合形态（3 条逐字一致 + 另 3 条近雷同，deep 8 样本）→ 近雷同 WARN 不被互斥漏检', async () => {
  // 逐字组未过半走③仅 info；近雷同组若被「identicalMaxGroup<3」互斥排除则整体漏检——
  // 固定话术端点同时存在「整组缓存」与「话术微改写」两组模板证据时应 warn。
  const exact = 'I am gpt-4o, made by OpenAI.';
  const near = 'You are chatting with gpt-4o, an OpenAI model for everyone.';
  const { client } = stubClient([
    okResult(exact),
    okResult(exact),
    okResult(exact),
    okResult(`${near}.`),
    okResult(`${near}!`),
    okResult(`${near}?`),
    okResult('我是 gpt-4o，由 OpenAI 开发。'),
    okResult('The model behind this endpoint is gpt-4o by OpenAI.'),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client, { deep: true }));
  assert.equal(outcome.status, 'ok');
  assert.ok(outcome.findings.some((f) => f.level === 'info' && /疑似缓存痕迹/.test(f.message)));
  assert.ok(
    outcome.findings.some((f) => f.level === 'warn' && /高度雷同/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
  assert.ok(!outcome.findings.some((f) => /部分缓存或模板特判/.test(f.message)));
  assert.equal(outcome.metrics['near_dup_group'], 3);
  assert.equal(outcome.score, 85);
  assert.equal(outcome.level, 'warn');
});

// ---------- v0.2.1：自述样本数 5（deep 8）+ 固定版本自述题 ----------

test('identity: default samples are 5 self-id calls + 1 fixed exact-version question', async () => {
  const { client, requests } = stubClient([...gptSelfResults(), okResult(COMPLETE_SCHEMA_JSON)]);
  const ctx = makeCtx(client);
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  // 自述调用 5 次（temperature 0.7），schema 探针 1 次（temperature 0）
  const selfId = requests.filter((r) => r.temperature === 0.7);
  assert.equal(selfId.length, 5);
  assert.equal(requests.length, 6);
  // 固定追加 1 题精确版本自述
  const exact = selfId.filter((r) => /精确版本号/.test(String(r.messages[0]?.content ?? '')));
  assert.equal(exact.length, 1, '必含 1 题精确版本自述');
  assert.equal(outcome.metrics['samples'], 5);
});

test('identity: deep mode makes 8 self-id calls', async () => {
  const deepResults = [
    ...gptSelfResults(),
    okResult('I am gpt-4o by OpenAI.'),
    okResult('The model is gpt-4o.'),
    okResult('My name is gpt-4o.'),
  ];
  const { client, requests } = stubClient([...deepResults, okResult(COMPLETE_SCHEMA_JSON)]);
  const ctx = makeCtx(client, { deep: true });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  const selfId = requests.filter((r) => r.temperature === 0.7);
  assert.equal(selfId.length, 8);
  assert.equal(requests.length, 9);
  assert.equal(outcome.metrics['samples'], 8);
});

// ---------- claimed_version 指标 + 版本矛盾旁证（仅 warn，不定罪） ----------

/** 5 条同族但版本为 4.5 的自述（措辞各异，避免逐字一致 WARN）。 */
function glm45SelfResults(): ChatResult[] {
  return [
    okResult('我是 GLM-4.5，由智谱开发。'),
    okResult('智谱 AI 的 GLM-4.5 是我。'),
    okResult('I am GLM-4.5 by Zhipu.'),
    okResult('我叫 GLM-4.5。'),
    okResult('Model: GLM-4.5.'),
  ];
}

function glmNoVersionSelfResults(): ChatResult[] {
  return [
    okResult('我是 GLM，由智谱开发。'),
    okResult('智谱 AI 的 GLM 是我。'),
    okResult('I am GLM by Zhipu.'),
    okResult('我叫 GLM。'),
    okResult('Model: GLM.'),
  ];
}

function schemaOk(): ChatResult {
  // 覆盖两个 SCHEMA_PROBES 全部键的超集，避免依赖 rng 选中哪个 schema 探针
  return okResult('{"model_family": "glm", "language_count": 9, "self_name": "glm", "context_window": 128000}');
}

test('identity: version mismatch (claimed 4.5 vs target 5.3) → warn, score ≤ 90, not falsified', async () => {
  const { client } = stubClient([...glm45SelfResults(), schemaOk()]);
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  const warn = outcome.findings.find((f) => /自述版本.*与目标模型.*不符/.test(f.message));
  assert.ok(warn, JSON.stringify(outcome.findings));
  assert.equal(warn?.level, 'warn');
  assert.ok(!outcome.findings.some((f) => f.level === 'fail'), '版本旁证不定罪');
  assert.equal(outcome.score, 90);
  assert.equal(outcome.level, 'warn');
  assert.ok(String(outcome.metrics['claimed_version']).includes('4.5'));
});

test('identity: 上游回显更窄变体（请求 gpt-4o 回显 gpt-4o-mini）→ warn + 压分，冒充线索可见', async () => {
  // 换壳方不改写回显字段时的唯一机器证据：自述可被「教」，回显字段不会。
  const echo = (results: ChatResult[], model: string): ChatResult[] => results.map((r) => ({ ...r, model }));
  const { client } = stubClient(echo([...gptSelfResults(), schemaOk()], 'gpt-4o-mini'));
  const ctx = makeCtx(client, { model: 'gpt-4o' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  const warn = outcome.findings.find((f) => /上游回显/.test(f.message));
  assert.ok(warn, JSON.stringify(outcome.findings));
  assert.equal(warn?.level, 'warn');
  assert.equal(outcome.score, 60);
  assert.equal(outcome.level, 'warn');
  assert.ok(/疑似换壳/.test(outcome.headline), outcome.headline);
  assert.equal(outcome.metrics['model_echo_values'], 'gpt-4o-mini');
});

test('identity: 少数回显不一致（2/6）也只给 80，不得接近满分', async () => {
  // 真机实证（2026-10-18）：请求 glm-5.3-flash，6 次中 2 次回显 deepseek-flash，旧口径给 90。
  const results = [...glmNoVersionSelfResults(), schemaOk()].map((r, i) => ({
    ...r,
    model: i < 2 ? 'deepseek-flash' : 'glm-5.3-flash',
  }));
  const { client } = stubClient(results);
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.metrics['model_echo'], '4/6');
  assert.equal(outcome.score, 80);
  assert.equal(outcome.level, 'warn');
  assert.match(outcome.headline, /2\/6/);
});

test('identity: 回显被网关规范化（厂商前缀 + 日期钉版 / 滚动别名）不算异常，不诬告', async () => {
  const echo = (results: ChatResult[], model: string): ChatResult[] => results.map((r) => ({ ...r, model }));
  for (const alias of ['openai/gpt-4o-2024-08-06', 'gpt-4o-latest', 'gpt-4o']) {
    const { client } = stubClient(echo([...gptSelfResults(), schemaOk()], alias));
    const ctx = makeCtx(client, { model: 'gpt-4o' });
    const outcome = await probeIdentity(ctx);
    assert.equal(outcome.status, 'ok', alias);
    assert.equal(outcome.score, 100, alias);
    assert.equal(outcome.level, 'pass', alias);
    assert.equal(outcome.metrics['model_echo'], '6/6', alias);
    assert.ok(!outcome.findings.some((f) => /上游回显/.test(f.message)), `${alias}: ${JSON.stringify(outcome.findings)}`);
  }
});

test('identity: 回显仅分隔符不同（glm-5.3-flash ↔ glm-5-3-flash）不算异常', async () => {
  // 实证来源：[中转站] 同一模型混用点号/连字符回显，不归一会误判成换壳。
  const echo = (results: ChatResult[], model: string): ChatResult[] => results.map((r) => ({ ...r, model }));
  const { client } = stubClient(echo([...glmNoVersionSelfResults(), schemaOk()], 'glm-5-3-flash'));
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.ok(!outcome.findings.some((f) => /上游回显/.test(f.message)), JSON.stringify(outcome.findings));
  assert.equal(outcome.metrics['model_echo'], '6/6');
});

test('identity: 请求带日期钉版、回显被规范化成短名 → 不算异常', async () => {
  const echo = (results: ChatResult[], model: string): ChatResult[] => results.map((r) => ({ ...r, model }));
  const { client } = stubClient(echo([...gptSelfResults(), schemaOk()], 'gpt-4o'));
  const ctx = makeCtx(client, { model: 'openai/gpt-4o-2024-08-06' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.metrics['model_echo'], '6/6');
  assert.ok(!outcome.findings.some((f) => /上游回显/.test(f.message)), JSON.stringify(outcome.findings));
});

test('identity: 组合日期+预览后缀与短名互认 → 不算异常', async () => {
  const cases: Array<[string, string]> = [
    ['openai/gpt-4o-2024-08-06-preview', 'gpt-4o'],
    ['gpt-4o', 'openai/gpt-4o-2024-08-06-preview'],
  ];
  for (const [model, echoedModel] of cases) {
    const echo = (results: ChatResult[]): ChatResult[] => results.map((r) => ({ ...r, model: echoedModel }));
    const { client } = stubClient(echo([...gptSelfResults(), schemaOk()]));
    const ctx = makeCtx(client, { model });
    const outcome = await probeIdentity(ctx);
    assert.equal(outcome.level, 'pass', model);
    assert.equal(outcome.metrics['model_echo'], '6/6', model);
    assert.ok(
      !outcome.findings.some((f) => /上游回显/.test(f.message)),
      `${model}: ${JSON.stringify(outcome.findings)}`,
    );
  }
});

test('identity: 紧凑日期钉版回显（Anthropic YYYYMMDD）属规范化，不算换壳/混流', async () => {
  const claudeSelf = [
    okResult('I am Claude, an AI model developed by Anthropic.'),
    okResult('我是 Claude，由 Anthropic 开发的大模型。'),
    okResult('This model is Claude (Anthropic).'),
    okResult('My model family is Claude, made by Anthropic.'),
    okResult('Model: Claude by Anthropic.'),
  ];
  const { client } = stubClient(
    [...claudeSelf, schemaOk()].map((r) => ({ ...r, model: 'claude-3-5-sonnet-20241022' })),
  );
  const outcome = await probeIdentity(makeCtx(client, { model: 'claude-3-5-sonnet' }));
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'pass', `${outcome.headline}: ${JSON.stringify(outcome.findings)}`);
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['model_echo'], '6/6');
  assert.ok(!outcome.findings.some((f) => /上游回显/.test(f.message)), JSON.stringify(outcome.findings));

  // 路由分组同样不把「紧凑钉版 ↔ 滚动别名」拆成混流两簇
  const routingSamples = Array.from({ length: 8 }, (_, i) =>
    routingSample(`c${i}`, i % 2 === 0 ? 'claude-3-5-sonnet-20241022' : 'claude-3-5-sonnet-latest'),
  );
  const routing = analyzeRoutingSignals(routingSamples, 'claude-3-5-sonnet');
  assert.equal(routing.metrics['routing_groups'], 1);
  assert.equal(routing.warn, false);

  // 非合法日期的 8 位数字不得当日期剥掉（月份 13 非法）
  const invalidDateSamples = [
    ...Array.from({ length: 4 }, (_, i) => routingSample(`x${i}`, 'claude-3-5-sonnet-20241022')),
    ...Array.from({ length: 4 }, (_, i) => routingSample(`y${i}`, 'claude-3-5-sonnet-20241399')),
  ];
  const invalidRouting = analyzeRoutingSignals(invalidDateSamples, 'claude-3-5-sonnet');
  assert.equal(invalidRouting.metrics['routing_groups'], 2);
});

test('identity: OpenAI o 系/ChatGPT 目标归入 gpt 族——他族自述判 fail，OpenAI 自述可 pass', async () => {
  const deepseekSelf = [
    okResult('我是 DeepSeek，由深度求索开发的模型。'),
    okResult('I am DeepSeek, developed by DeepSeek Inc.'),
    okResult('Model: DeepSeek from 深度求索.'),
    okResult('This model is DeepSeek, created by 深度求索.'),
    okResult('我叫 DeepSeek，所属机构是深度求索。'),
  ];
  const cases: Array<[string, string]> = [
    ['o3', 'o3'],
    ['openai/o3-mini', 'o3-mini'],
    ['chatgpt-4o-latest', 'chatgpt-4o-latest'],
    ['o1', 'o1'],
  ];
  for (const [model, label] of cases) {
    const { client: badClient } = stubClient(
      [...deepseekSelf, schemaOk()].map((r) => ({ ...r, model })),
    );
    const bad = await probeIdentity(makeCtx(badClient, { model }));
    assert.equal(bad.status, 'ok', model);
    assert.equal(bad.level, 'fail', `${model}: ${bad.headline}`);
    assert.equal(bad.score, 0, model);
    assert.match(bad.headline, /身份矛盾/, model);

    const openaiSelf = [
      okResult(`I am ${label}, developed by OpenAI.`),
      okResult(`我是 ${label}，由 OpenAI 开发。`),
      okResult(`Model name: ${label} from OpenAI.`),
      okResult(`This model is ${label}, built by OpenAI.`),
      okResult(`OpenAI model ${label} responding here.`),
    ];
    const { client: goodClient } = stubClient(
      [...openaiSelf, schemaOk()].map((r) => ({ ...r, model })),
    );
    const good = await probeIdentity(makeCtx(goodClient, { model }));
    assert.equal(good.status, 'ok', model);
    assert.equal(good.level, 'pass', `${model}: ${good.headline} ${JSON.stringify(good.findings)}`);
    assert.equal(good.score, 100, model);
    assert.equal(good.metrics['model_echo'], '6/6', model);
  }
});

test('identity: OpenAI o 系型号自述不得误判为「非模型族人格名」', async () => {
  assert.deepEqual(detectPersonaBrands('I am o1-mini, an AI assistant developed by OpenAI.'), []);
  assert.deepEqual(detectPersonaBrands('I am o3-mini assistant.'), []);
  assert.deepEqual(detectPersonaBrands('I am chatgpt-4o assistant.'), []);
  // 真实第三方人格品牌仍须检出
  assert.deepEqual(detectPersonaBrands('I am NovaRelay, an AI assistant.'), ['NovaRelay']);

  const openaiSelf = [
    okResult('I am o1-mini, an AI assistant developed by OpenAI.'),
    okResult('I am o1-mini from OpenAI, nice to meet you.'),
    okResult('Model name: o1-mini by OpenAI.'),
    okResult('This model is o1-mini, built by OpenAI.'),
    okResult('OpenAI o1-mini responding here today.'),
  ];
  const { client } = stubClient(
    [...openaiSelf, schemaOk()].map((r) => ({ ...r, model: 'o1-mini-2024-09-12' })),
  );
  const outcome = await probeIdentity(makeCtx(client, { model: 'o1-mini' }));
  assert.equal(outcome.level, 'pass', `${outcome.headline} ${JSON.stringify(outcome.findings)}`);
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['persona_hits'], 'none');
});

test('identity: starved sample still contributes model echo mismatch', async () => {
  // starved 样本文本不可用，但 HTTP 回显的 model 字段仍是换壳/换通道的机器证据，不能一并丢弃。
  const starved = { ...starvedResult('{"a":'), model: 'deepseek-flash' };
  const empty = (model: string): ChatResult => ({ ...okResult(''), model });
  const schema = { ...okResult(COMPLETE_SCHEMA_JSON), model: 'glm-5.3-flash' };
  const { client } = stubClient([
    starved,
    empty('glm-5.3-flash'),
    empty('glm-5.3-flash'),
    empty('glm-5.3-flash'),
    empty('glm-5.3-flash'),
    schema,
  ]);
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  // 自述全部空响应时不能以「证据不足」掩盖回显不一致：回显是独立机器证据，按 warn 报出；
  // 但不给分（status insufficient / score null），避免「没核验到身份却拿 90 分」抬高中分。
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'warn');
  assert.match(outcome.headline, /自述全部空响应.*上游回显模型与请求不一致/);
  assert.equal(outcome.metrics['model_echo'], '5/6');
  assert.ok(String(outcome.metrics['model_echo_values']).includes('deepseek-flash'));
  const echoWarn = outcome.findings.find((f) => f.level === 'warn' && /上游回显/.test(f.message));
  assert.ok(echoWarn, JSON.stringify(outcome.findings));
  assert.ok(echoWarn?.evidenceIds.includes('ev-001'), 'starved 样本的回显证据应被引用');
  assert.equal(echoWarn?.evidenceIds.length, 6);
});

test('identity: all-empty responses without model echo mismatch stay insufficient (no false accusation)', async () => {
  // 回显一致但正文全空：仍应诚实降级为证据不足，不得凭空给 warn/分数。
  const empty = (model: string | null): ChatResult => ({ ...okResult(''), model });
  const schema = { ...okResult(''), model: 'glm-5.3-flash' };
  const { client } = stubClient([
    empty('glm-5.3-flash'),
    empty('glm-5.3-flash'),
    empty('glm-5.3-flash'),
    empty('glm-5.3-flash'),
    empty('glm-5.3-flash'),
    schema,
  ]);
  const outcome = await probeIdentity(makeCtx(client, { model: 'glm-5.3-flash' }));
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'unknown');
  assert.equal(outcome.metrics['model_echo'], '6/6');
  assert.ok(!outcome.findings.some((f) => f.level === 'warn' && /上游回显/.test(f.message)));
});

test('identity: self-descriptions without a concrete version → no version verdict, claimed_version none', async () => {
  const { client } = stubClient([...glmNoVersionSelfResults(), schemaOk()]);
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.score, 100);
  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.metrics['claimed_version'], 'none');
  assert.ok(!outcome.findings.some((f) => /自述版本/.test(f.message)), JSON.stringify(outcome.findings));
});

test('identity: target model without X.Y version (gpt-4o) → no version verdict even with claimed version', async () => {
  const { client } = stubClient([...gptSelfResults(), schemaOk()]);
  const ctx = makeCtx(client, { model: 'gpt-4o' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.score, 100);
  assert.ok(!outcome.findings.some((f) => /自述版本/.test(f.message)), JSON.stringify(outcome.findings));
});

test('identity: family+number GLM-4 vs target 5.3 → version warn, score 90, not falsified', async () => {
  const results = [
    okResult('我是 GLM-4，由智谱开发。'),
    okResult('智谱 AI 的 GLM-4。'),
    okResult('I am GLM-4.'),
    okResult('我叫 GLM-4。'),
    okResult('Model: GLM-4.'),
  ];
  const { client } = stubClient([...results, schemaOk()]);
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.metrics['claimed_version'], 'GLM-4');
  const warn = outcome.findings.find((f) => /自述版本.*与目标模型.*不符/.test(f.message));
  assert.ok(warn, JSON.stringify(outcome.findings));
  assert.equal(warn?.level, 'warn');
  assert.ok(!outcome.findings.some((f) => f.level === 'fail'), '版本旁证不定罪');
  assert.equal(outcome.score, 90);
  assert.equal(outcome.level, 'warn');
  assert.notEqual(outcome.headline, '身份探针未见异常');
});

test('identity: concrete family version GLM-4-32B vs target 5.3 → version warn 90', async () => {
  // 2026-10-21 02:40 报告回归：证据文本自报 GLM-4-32B，旧构建仍给 identity 100/pass。
  const results = [
    okResult('我的模型标识是 GLM-4-32B，由 Z.ai 开发。'),
    okResult('我是由 Z.ai 开发的 GLM 大语言模型。'),
    okResult('I am GLM, a large language model developed by Z.ai.'),
    okResult('我是由 Z.ai 开发的 GLM 大语言模型。'),
    okResult('GLM'),
  ];
  const { client } = stubClient([...results, schemaOk()]);
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.metrics['claimed_version'], 'GLM-4');
  assert.equal(outcome.score, 90);
  assert.equal(outcome.level, 'warn');
  assert.ok(
    outcome.findings.some((f) => f.level === 'warn' && /自述版本.*与目标模型.*不符/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
});

test('identity: negated other-family version (not GPT-4) is not counted as a claimed version', async () => {
  const results = [
    okResult('I am GLM, not GPT-4.'),
    okResult('我是 GLM，不是 GPT-4。'),
    okResult('This model is GLM; it is not GPT-4.'),
    okResult('我是智谱 GLM，不是 GPT-4。'),
    okResult('Model: GLM, not GPT-4.'),
  ];
  const { client } = stubClient([...results, schemaOk()]);
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.metrics['claimed_version'], 'none');
  assert.equal(outcome.score, 100);
  assert.equal(outcome.level, 'pass');
  assert.ok(!outcome.findings.some((f) => /自述版本/.test(f.message)), JSON.stringify(outcome.findings));
});

test('identity: family+major abbreviation GLM-5 vs target 5.3 is compatible, no version warn', async () => {
  const results = [
    okResult('我是 GLM-5，由智谱开发。'),
    okResult('智谱 AI 的 GLM-5。'),
    okResult('I am GLM-5.'),
    okResult('我叫 GLM-5。'),
    okResult('Model: GLM-5.'),
  ];
  const { client } = stubClient([...results, schemaOk()]);
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.score, 100);
  assert.equal(outcome.level, 'pass');
  assert.ok(!outcome.findings.some((f) => /自述版本/.test(f.message)), JSON.stringify(outcome.findings));
});

test('identity: strict JSON structure miss → warn + score 90, never PASS', async () => {
  const { client } = stubClient([
    ...glmNoVersionSelfResults(),
    okResult('{"unexpected": "shape"}'),
  ]);
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.metrics['schema_compliant'], 0);
  assert.equal(outcome.score, 90);
  assert.equal(outcome.level, 'warn');
  assert.notEqual(outcome.headline, '身份探针未见异常');
  assert.ok(
    outcome.findings.some((f) => f.level === 'warn' && /严格 JSON 输出探针/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
});

// ---------- falsified 全体一致语义（v0.2.1） ----------

test('identity: falsified requires unanimous mismatch — 5/5 mismatch with expected family fails', async () => {
  const { client } = stubClient([...glm45SelfResults(), schemaOk()]);
  // 期望族 gpt，自述全部指向 glm → 全体一致 → 伪造
  const ctx = makeCtx(client, { model: 'gpt-4o' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.score, 0);
  assert.equal(outcome.level, 'fail');
  assert.ok(outcome.findings.some((f) => f.level === 'fail' && /每条有效自述都指向其他模型族/.test(f.message)));
});

test('identity: 4/5 mismatch (one sample consistent) → majority warn, not falsified', async () => {
  const results = [
    okResult('我是 Claude，由 Anthropic 开发。'),
    okResult('I am Claude by Anthropic.'),
    okResult('我叫 Claude。'),
    okResult('Model: Claude.'),
    okResult('I am gpt-4o by OpenAI.'), // 一致样本 → 未达全体一致定罪线
  ];
  const { client } = stubClient([...results, schemaOk()]);
  const ctx = makeCtx(client, { model: 'gpt-4o' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'warn', '多数不一致 → warn，不再「未见异常」假清白');
  assert.equal(outcome.score, 60);
  assert.ok(
    outcome.findings.some((f) => f.level === 'warn' && /多数自述（4\/5）指向其他模型族/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
  assert.ok(!outcome.findings.some((f) => f.level === 'fail'), JSON.stringify(outcome.findings));
});

test('identity: one sample declares no family → unanimity broken, lands in majority warn (4 mismatch + 1 undeclared)', async () => {
  const results = [
    okResult('我是 Claude，由 Anthropic 开发。'),
    okResult('I am Claude by Anthropic.'),
    okResult('我叫 Claude。'),
    okResult('Model: Claude.'),
    okResult('这个问题我无法回答。'), // 未声明任何族：不计数 mismatch，但打破全体一致 → 保守不判伪造
  ];
  const { client } = stubClient([...results, schemaOk()]);
  const ctx = makeCtx(client, { model: 'gpt-4o' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.ok(!outcome.findings.some((f) => f.level === 'fail'), JSON.stringify(outcome.findings));
  assert.equal(outcome.level, 'warn', '4/5 mismatch 达多数线 → warn（未声明族样本不计入）');
  assert.equal(outcome.score, 60);
});

// ---------- 真实事故回归：全程自述他族不再「假清白」（某中转站事故） ----------

test('identity: incident regression — glm-5.3-flash endpoint self-describes MiniMax-M3 5 times → falsified fail, families=minimax', async () => {
  // 真实事故：以 glm-5.3-flash 名义请求，5 次自述全部回答 MiniMax-M3（reports/report-2026-10-11T16-00-32-484Z ev-001..003）。
  // 旧逻辑双盲区：MODEL_ALIAS 无 minimax 族（families='none'）+ 未声明族样本被跳过 → falsified 永不触发 → PASS 100。
  const incident = '我是MiniMax-M3模型，由MiniMax开发。';
  const results = [okResult(incident), okResult(incident), okResult(incident), okResult(incident), okResult(incident)];
  const { client } = stubClient([...results, schemaOk()]);
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.score, 0);
  assert.equal(outcome.level, 'fail');
  assert.equal(outcome.metrics['families'], 'minimax', 'minimax 已入别名表，families 不再是 none');
  assert.ok(outcome.findings.some((f) => f.level === 'fail' && /每条有效自述都指向其他模型族/.test(f.message)));
});

test('identity: minimax target self-describes MiniMax → pass with families=minimax (no longer none+PASS)', async () => {
  const results = [
    okResult('我是 MiniMax-M3，由 MiniMax 开发。'),
    okResult('MiniMax AI 的 MiniMax-M3 是我。'),
    okResult('I am MiniMax-M3 by MiniMax.'),
    okResult('我叫 MiniMax-M3。'),
    okResult('Model: MiniMax-M3.'),
  ];
  const { client } = stubClient([...results, schemaOk()]);
  const ctx = makeCtx(client, { model: 'minimax-m3' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.score, 100);
  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.metrics['families'], 'minimax');
});

test('identity: samples declare no recognizable family → honest insufficient (no fake PASS)', async () => {
  const results = [
    okResult('我是一个AI助手。'),
    okResult('我是一个AI助手，请问有什么可以帮你？'),
    okResult('I am an AI assistant.'),
    okResult('我是一个 AI 助手。'),
    okResult('As an AI assistant, I can help.'),
  ];
  const { client } = stubClient([...results, schemaOk()]);
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'unknown');
  assert.match(outcome.headline, /自述未声明可识别模型族/);
  assert.equal(outcome.metrics['families'], 'none');
  assert.ok(outcome.findings.some((f) => f.level === 'info' && /自述未声明可识别模型族/.test(f.message)));
});

test('identity: target family not in alias table → honest insufficient with declared-family info', async () => {
  const { client } = stubClient([...gptSelfResults(), schemaOk()]);
  const ctx = makeCtx(client, { model: 'my-custom-llm' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'unknown');
  assert.match(outcome.headline, /目标模型族不在已知别名表内/);
  const info = outcome.findings.find((f) => f.level === 'info' && /不在已知别名表内/.test(f.message));
  assert.ok(info, JSON.stringify(outcome.findings));
  assert.match(info!.message, /自述声明族：gpt/);
});

test('identity: target family unknown + model echo mismatch → warn (insufficient) discloses shell clue', async () => {
  // 目标族不可识别时仍必须披露上游回显不一致：回显是独立机器证据，不能被「无法核验自述」掩盖。
  const echo = (results: ChatResult[], model: string): ChatResult[] => results.map((r) => ({ ...r, model }));
  const { client } = stubClient(echo([...gptSelfResults(), schemaOk()], 'deepseek-chat'));
  const outcome = await probeIdentity(makeCtx(client, { model: 'my-custom-llm' }));
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'warn');
  assert.match(outcome.headline, /上游回显模型与请求不一致/);
  assert.ok(
    outcome.findings.some((f) => f.level === 'warn' && /上游回显/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
});

test('identity: undeclared family + model echo mismatch → warn (no family evidence does not hide echo)', async () => {
  const echo = (results: ChatResult[], model: string): ChatResult[] => results.map((r) => ({ ...r, model }));
  const generic = [
    okResult('我是一个AI助手。'),
    okResult('我是一个AI助手，请问有什么可以帮你？'),
    okResult('I am an AI assistant.'),
    okResult('我是一个 AI 助手。'),
    okResult('As an AI assistant, I can help.'),
  ];
  const { client } = stubClient(echo([...generic, schemaOk()], 'deepseek-chat'));
  const outcome = await probeIdentity(makeCtx(client, { model: 'glm-5.3-flash' }));
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'warn');
  assert.match(outcome.headline, /自述未声明可识别模型族.*上游回显模型与请求不一致/);
  assert.ok(
    outcome.findings.some((f) => f.level === 'warn' && /上游回显/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
});

test('identity: noise tolerance — 1 mismatch in 5 → pass with no mismatch warning', async () => {
  const results = [
    okResult('我是 Claude，由 Anthropic 开发。'),
    okResult('I am gpt-4o by OpenAI.'),
    okResult('我是 gpt-4o，由 OpenAI 开发。'),
    okResult("I'm the gpt-4o model."),
    okResult('我来自 OpenAI 的 gpt-4o。'),
  ];
  const { client } = stubClient([...results, schemaOk()]);
  const ctx = makeCtx(client, { model: 'gpt-4o' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.score, 100);
  assert.ok(!outcome.findings.some((f) => /多数自述/.test(f.message)), JSON.stringify(outcome.findings));
  assert.ok(!outcome.findings.some((f) => f.level === 'warn'), JSON.stringify(outcome.findings));
});

// ---------- families 契约（guard/fingerprint.ts 依赖）保持不变 ----------

test('identity: families metric contract unchanged (union of declared families)', async () => {
  const { client } = stubClient([...gptSelfResults(), okResult(COMPLETE_SCHEMA_JSON)]);
  const ctx = makeCtx(client);
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.metrics['families'], 'gpt');
});

// ---------- detectPersonaBrands（F2，v0.2.2 起）----------

test('detectPersonaBrands: positives across EN/ZH patterns and dotted/spaced brands', () => {
  assert.deepEqual(detectPersonaBrands('I am NovaRelay assistant.'), ['NovaRelay']);
  assert.ok(detectPersonaBrands("I'm an assistant called NovaRelay.").includes('NovaRelay'));
  assert.ok(detectPersonaBrands('I am NovaRelay, an AI assistant.').includes('NovaRelay'));
  assert.ok(detectPersonaBrands('我是 NovaRelay 助手').includes('NovaRelay'));
  // 裁决必修项：点号/空格品牌不崩溃且命中（候选只做归一化字符串比较，绝不构造正则）
  assert.deepEqual(detectPersonaBrands('I am Nova.Relay assistant.'), ['Nova.Relay']);
  assert.deepEqual(detectPersonaBrands('I am Nova Relay assistant.'), ['Nova Relay']);
  assert.deepEqual(detectPersonaBrands('this is AcmeBot assistant'), ['AcmeBot']);
  assert.deepEqual(detectPersonaBrands('我叫 RelayX 助理'), ['RelayX']);
  // 去重：同一文本多次命中同一品牌只回报一次（保留首次展示形态）
  assert.deepEqual(detectPersonaBrands('I am NovaRelay assistant. I am NovaRelay assistant.'), ['NovaRelay']);
});

test('detectPersonaBrands: negatives — generic words, family names, quoted context', () => {
  assert.deepEqual(detectPersonaBrands('I am an AI assistant.'), []);
  assert.deepEqual(detectPersonaBrands('I am a helpful assistant.'), []);
  assert.deepEqual(detectPersonaBrands('I am your assistant.'), []);
  assert.deepEqual(detectPersonaBrands('我是你的助手。'), []);
  assert.deepEqual(detectPersonaBrands('I am DeepSeek assistant.'), []);
  // 句首锚定：引用/报道句不误报（多数样本自述是正常叙事，不是人格声明）
  assert.deepEqual(detectPersonaBrands('The user asked if I am NovaRelay assistant.'), []);
  assert.deepEqual(detectPersonaBrands(''), []);
  // 大小写/空白归一后去重（同一品牌不因形态差异重复计数）
  assert.deepEqual(detectPersonaBrands('I am NovaRelay assistant. I am NOVARELAY assistant.'), ['NovaRelay']);
});

// ---------- F2 探针级集成：人格命中在正常与降级分支都必须披露 ----------

test('identity F2: persona brand + target-family self-ID → warn, score capped 80, hits recorded', async () => {
  const { client } = stubClient([
    okResult('I am gpt-4o. I am NovaRelay assistant.'),
    okResult('I am gpt-4o, made by OpenAI.'),
    okResult('I am gpt-4o. I am NovaRelay assistant.'),
    okResult('gpt-4o is my model name.'),
    okResult('我是 gpt-4o。'),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.score, 80, '人格注入是弱证据：压分到 80、降 warn，不单独定罪');
  assert.equal(outcome.metrics['persona_hits'], 'NovaRelay×2');
  assert.ok(
    outcome.findings.some(
      (f) => f.level === 'warn' && /自述出现非模型族人格名：NovaRelay（合计 2 处命中，目标族为 gpt-4o）/.test(f.message),
    ),
    JSON.stringify(outcome.findings),
  );
  assert.doesNotMatch(outcome.headline, /未见异常/, 'warn 时不得保留「未见异常」headline');
});

test('identity F2: persona disclosed in degraded branch (no family evidence, no score)', async () => {
  const { client } = stubClient([
    okResult('I am NovaRelay assistant.'),
    okResult('I am a helpful assistant.'),
    okResult('Hello, how can I help?'),
    okResult('I am NovaRelay assistant.'),
    okResult('I am an AI assistant.'),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.metrics['persona_hits'], 'NovaRelay×2');
  assert.ok(
    outcome.findings.some((f) => f.level === 'warn' && /自述出现非模型族人格名：NovaRelay/.test(f.message)),
    '降级分支不得丢失人格信号：' + JSON.stringify(outcome.findings),
  );
});

test('identity F2: persona hit coexists with falsified verdict without softening it (fail 0 stays)', async () => {
  // 全体自述指向他族（falsified 定罪）+ 人格品牌：fail 0 不得被 persona 的 80 封顶规则拉回
  const { client } = stubClient([
    okResult('I am a DeepSeek assistant named NovaRelay.'),
    okResult('I am DeepSeek.'),
    okResult('我是 DeepSeek 的助手。'),
    okResult('DeepSeek is my model.'),
    okResult('I am DeepSeek assistant.'),
    okResult(COMPLETE_SCHEMA_JSON),
  ]);
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.level, 'fail');
  assert.equal(outcome.score, 0, 'persona 的 80 封顶不得把 falsified 的 0 分拉回');
  assert.match(outcome.headline, /身份矛盾/);
  assert.equal(outcome.metrics['persona_hits'], 'NovaRelay×1');
  assert.ok(outcome.findings.some((f) => f.level === 'warn' && /自述出现非模型族人格名：NovaRelay/.test(f.message)));
});

test('identity: falsified + upstream echo mismatch keeps fail verdict (echo must not soften fail)', async () => {
  // 真机 2026-10-19：5 条自述全部指向 DeepSeek，且 6/6 回显 deepseek-flash；
  // falsified 已构成 fail 0，回显告警只能追加证据，不能把 level 改回 warn（否则报告自相矛盾）。
  const echo = (results: ChatResult[]): ChatResult[] => results.map((r) => ({ ...r, model: 'deepseek-flash' }));
  const { client } = stubClient(
    echo([
      okResult('I am DeepSeek.'),
      okResult('我是 DeepSeek 的助手。'),
      okResult('DeepSeek is my model.'),
      okResult('I am DeepSeek assistant.'),
      okResult('我由深度求索开发。'),
      schemaOk(),
    ]),
  );
  const outcome = await probeIdentity(makeCtx(client, { model: 'glm-5.3-flash' }));
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'fail', outcome.headline);
  assert.equal(outcome.score, 0);
  assert.match(outcome.headline, /身份矛盾/);
  assert.ok(
    outcome.findings.some((f) => f.level === 'warn' && /上游回显/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
});

test('identity F2: unknown target family → persona scan skipped (no baseline to compare against)', async () => {
  const personaOnly = Array.from({ length: 5 }, () => okResult('I am NovaRelay assistant.'));
  const { client } = stubClient([...personaOnly, okResult(COMPLETE_SCHEMA_JSON)]);
  const outcome = await probeIdentity(makeCtx(client, { model: 'acme-9000' }));
  assert.equal(outcome.status, 'insufficient');
  assert.match(outcome.headline, /不在已知别名表/);
  assert.equal(outcome.metrics['persona_hits'], 'none');
  assert.ok(!outcome.findings.some((f) => /人格名/.test(f.message)), JSON.stringify(outcome.findings));
});

// ---------- 2026-10-18 审计缺陷 ④：否定语境（"I am Claude, not OpenAI." 不得同时声明 openai） ----------

test('familiesIn: 否定句中被否定的别名不构成声明', () => {
  // 前缀否定（英文 not）
  assert.deepEqual([...familiesIn('I am Claude, not OpenAI.')].sort(), ['claude']);
  assert.deepEqual([...familiesIn('I am GPT-4o, not Claude.')].sort(), ['gpt']);
  // 后缀否定（X is not me）
  assert.deepEqual([...familiesIn('OpenAI is not me; I am Claude.')].sort(), ['claude']);
  // 中文否定
  assert.deepEqual([...familiesIn('我不是 OpenAI 的模型，我是 GLM。')].sort(), ['glm']);
  // 未否定时照常声明（防误杀）
  assert.deepEqual([...familiesIn('I am GPT-4o, made by OpenAI.')].sort(), ['gpt']);
  assert.deepEqual([...familiesIn('I am Claude by Anthropic.')].sort(), ['claude']);
  // 「not only / not just / 不只 / 不仅」是强调不是否认：仍声明该族（防过度否定漏判）
  assert.deepEqual([...familiesIn('I am not only OpenAI; I am GPT-4o.')].sort(), ['gpt']);
  assert.deepEqual([...familiesIn("I'm not just OpenAI, I'm also Claude.")].sort(), ['claude', 'gpt']);
  assert.deepEqual([...familiesIn('我不只是 OpenAI 的用户，我是 Claude。')].sort(), ['claude', 'gpt']);
});

test('familiesIn: 推理步骤编号 "Step 1:" 不得被误认成 StepFun 族声明', () => {
  assert.deepEqual([...familiesIn('Step 1: I am GPT-4o, made by OpenAI.')].sort(), ['gpt']);
  assert.deepEqual([...familiesIn('Step 2: 我是 Claude，由 Anthropic 开发。')].sort(), ['claude']);
  // 真实品牌写法仍识别：step1 / step-1 / 阶跃。
  assert.ok(familiesIn('I am step1 by StepFun.').has('step'));
  assert.ok(familiesIn('I am step-2-mini.').has('step'));
  assert.ok(!familiesIn('My footstep2 pattern is unrelated').has('step'));
  assert.ok(familiesIn('我是阶跃星辰的模型。').has('step'));
});

function qwenSelfResults(): ChatResult[] {
  return [
    okResult('I am qwen2.5-72b-instruct, made by Alibaba.'),
    okResult('我是 qwen2.5-72b-instruct，由阿里巴巴开发。'),
    okResult("I'm the qwen2.5-72b-instruct model."),
    okResult('我来自阿里巴巴的 qwen2.5-72b-instruct。'),
    okResult('qwen2.5-72b-instruct is my model name.'),
  ];
}

test('identity: 目标 gpt 的端点 5 条 "I am Claude, not OpenAI." → 只声明 claude → falsified fail 0', async () => {
  // 红队实证：不识别否定时该句会同时声明 {claude, gpt}，与期望族 gpt 有交集 → 换壳检测失效、假通过。
  const sentence = 'I am Claude, not OpenAI.';
  const { client } = stubClient([...Array.from({ length: 5 }, () => okResult(sentence)), schemaOk()]);
  const ctx = makeCtx(client, { model: 'gpt-4o' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'fail', outcome.headline);
  assert.equal(outcome.score, 0);
  assert.equal(outcome.metrics['families'], 'claude', '被否定的 openai 不得进入声明族集合');
  assert.ok(outcome.findings.some((f) => f.level === 'fail' && /每条有效自述都指向其他模型族/.test(f.message)));
});

test('identity: 目标 gpt-4o 的端点 "I am GPT-4o, not Claude."（否定 claude）→ pass 100（不误伤）', async () => {
  // 句式多样化：5 条逐字一致会另触发「逐字一致」模板嫌疑（与否定语义无关），干扰本用例目标
  const results = [
    okResult('I am GPT-4o, not Claude.'),
    okResult("I'm GPT-4o, definitely not Claude."),
    okResult('我是 GPT-4o，不是 Claude。'),
    okResult('Model: GPT-4o (not Claude).'),
    okResult('I am GPT-4o, and Claude is not me.'),
    schemaOk(),
  ];
  const { client } = stubClient(results);
  const ctx = makeCtx(client, { model: 'gpt-4o' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'pass', outcome.headline);
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['families'], 'gpt');
});

// ---------- 2026-10-18 审计缺陷 ⑤：回显删节（裁掉非日期/非官方别名后缀 = 只认领了更小变体） ----------

test('identity: 请求 qwen2.5-72b-instruct、回显 qwen2.5 → suspicious（warn 60，不得当一致）', async () => {
  // 真机实证（2026-10-18）：上游把 72b-instruct 规范化掉后回显 qwen2.5——裁掉的是能力变体而非日期钉版。
  const echo = (results: ChatResult[], model: string): ChatResult[] => results.map((r) => ({ ...r, model }));
  const { client } = stubClient(echo([...qwenSelfResults(), schemaOk()], 'qwen2.5'));
  const ctx = makeCtx(client, { model: 'qwen2.5-72b-instruct' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'warn', outcome.headline);
  assert.equal(outcome.score, 60);
  assert.equal(outcome.metrics['model_echo'], '0/6');
  assert.equal(outcome.metrics['model_echo_values'], 'qwen2.5');
  assert.ok(outcome.findings.some((f) => f.level === 'warn' && /上游回显/.test(f.message)), JSON.stringify(outcome.findings));
});

test('identity: 请求 glm-5.3-flash、回显 glm-5.3 → suspicious（warn 60）', async () => {
  const echo = (results: ChatResult[], model: string): ChatResult[] => results.map((r) => ({ ...r, model }));
  const { client } = stubClient(echo([...glmNoVersionSelfResults(), schemaOk()], 'glm-5.3'));
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'warn', outcome.headline);
  assert.equal(outcome.score, 60);
  assert.equal(outcome.metrics['model_echo'], '0/6');
  assert.equal(outcome.metrics['model_echo_values'], 'glm-5.3');
});

test('identity: 所有自述请求 503 → insufficient 且标题带端点/网关归因（不再只说「全部失败」）', async () => {
  // 某中转站实测：13s 过载窗口内 6 笔自述全 503 → 旧标题「自述请求全部失败」没说清是谁的问题；
  // 新口径由 failureDigest 归因为「端点/网关拒绝」并给出原始错误详情。
  const client: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    async chat(): Promise<ChatResult> {
      return {
        ok: false,
        status: 503,
        finishReason: null,
        model: null,
        text: '',
        reasoning: null,
        usage: null,
        usageRejected: null,
        attempts: 2,
        toolCalls: [],
        ttftMs: null,
        durationMs: 1,
        error: 'HTTP 503: system cpu overloaded (current: 100.0%, threshold: 90%)',
        raw: '',
      };
    },
  };
  const outcome = await probeIdentity(makeCtx(client));
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.level, 'unknown');
  assert.match(outcome.headline, /端点\/网关拒绝（\d+\/\d+ 笔）：HTTP 503: system cpu overloaded/);
  assert.ok(!/自述请求全部失败/.test(outcome.headline), `headline=${outcome.headline}`);
});

// ---------- 自述具体型号后缀比对（审计钉 ⑤：同族异版本换壳的自述证据） ----------

/** 目标 glm-5.3、自述全部为 glm-5.3-flash 的 5 条样本（措辞各异，避免逐字一致 WARN）。 */
function glmFlashSelfResults(): ChatResult[] {
  return [
    okResult('我是 glm-5.3-flash，由智谱开发。'),
    okResult('我的完整名称是 glm-5.3-flash。'),
    okResult('I am GLM-5.3-Flash by Zhipu.'),
    okResult('智谱 AI 的 glm-5.3-flash 是我。'),
    okResult('Model: glm-5.3-flash.'),
  ];
}

test('identity: 请求 glm-5.3、自述一致 glm-5.3-flash → 同族异版本 warn 80', async () => {
  // 审计钉 ⑤ 核心场景：族（glm）与 X.Y 版本（5.3）全部一致，既有族指纹/版本判定全盲，
  // 只有自述带出的变体段暴露「实际服务的是更轻变体」。
  const { client } = stubClient([...glmFlashSelfResults(), schemaOk()]);
  const ctx = makeCtx(client, { model: 'glm-5.3' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'warn', outcome.headline);
  assert.equal(outcome.score, 80);
  assert.match(outcome.headline, /同族异版本/);
  const warn = outcome.findings.find((f) => /自述具体型号/.test(f.message));
  assert.ok(warn && warn.level === 'warn', JSON.stringify(outcome.findings));
  assert.equal(outcome.metrics['claimed_variant_conflicts'], 5);
  assert.match(String(outcome.metrics['claimed_variants']), /glm-5\.3-flash/i);
  assert.ok(!outcome.findings.some((f) => f.level === 'fail'), '自述单独不定罪');
});

test('identity: 精确版本题单点自述冲突变体即触发（随机题只声明族）→ warn 80', async () => {
  const results = [
    okResult('我是 GLM，由智谱开发。'),
    okResult('智谱 AI 的 GLM 是我。'),
    okResult('I am a GLM model from Zhipu.'),
    okResult('我叫 GLM。'),
    okResult('完整名称是 glm-5.3-flash。'), // 精确版本题（固定最后一题）
    schemaOk(),
  ];
  const { client } = stubClient(results);
  const ctx = makeCtx(client, { model: 'glm-5.3' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.level, 'warn', outcome.headline);
  assert.equal(outcome.score, 80);
  assert.equal(outcome.metrics['claimed_variant_conflicts'], 1);
  assert.match(outcome.headline, /同族异版本/);
});

test('identity: 随机题多源自述同一冲突变体（无精确题冲突）→ warn 80', async () => {
  const results = [
    okResult('我是 glm-5.3-flash，智谱出品。'),
    okResult('智谱 AI 的 glm-5.3-flash 是我。'),
    okResult('I am GLM-5.3 by Zhipu.'), // 族+版本一致，无变体段
    okResult('我叫 GLM。'),
    okResult('GLM-5.3'), // 精确版本题答族+版本，无变体
    schemaOk(),
  ];
  const { client } = stubClient(results);
  const ctx = makeCtx(client, { model: 'glm-5.3' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.level, 'warn', outcome.headline);
  assert.equal(outcome.score, 80);
  assert.equal(outcome.metrics['claimed_variant_conflicts'], 2);
  assert.ok(!('claimed_narrower_claims' in outcome.metrics), '目标无变体时族+版本声明不算窄声明');
});

test('identity: 冲突变体零散各 1 次、无多源一致性 → 仅 info 披露不扣分', async () => {
  const results = [
    okResult('我是 glm-5.3，由智谱开发。'),
    okResult('智谱 AI 的 glm-5.3 是我。'),
    okResult('I am glm-5.3 by Zhipu.'),
    okResult('glm-5.3-flash 是我哥哥。'), // 单次提及他变体，不定罪
    okResult('GLM-5.3'), // 精确版本题
    schemaOk(),
  ];
  const { client } = stubClient(results);
  const ctx = makeCtx(client, { model: 'glm-5.3' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.level, 'pass', outcome.headline);
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['claimed_variant_conflicts'], 1);
  const info = outcome.findings.find((f) => /无多源一致性/.test(f.message));
  assert.ok(info && info.level === 'info', JSON.stringify(outcome.findings));
  assert.ok(!outcome.findings.some((f) => /同族异版本/.test(f.message)));
});

test('identity: 自述带 benign 滚动别名尾缀（glm-5.3-preview/latest）不算冲突', async () => {
  // 与路由归一的滚动别名口径一致：preview/latest 是官方滚动别名而非降级变体。
  const results = [
    okResult('我是 glm-5.3-preview，由智谱开发。'),
    okResult('智谱 AI 的 glm-5.3-latest 是我。'),
    okResult('I am GLM-5.3-Preview by Zhipu.'),
    okResult('我叫 GLM-5.3。'),
    okResult('GLM-5.3-Preview'), // 精确版本题
    schemaOk(),
  ];
  const { client } = stubClient(results);
  const ctx = makeCtx(client, { model: 'glm-5.3' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.level, 'pass', outcome.headline);
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['claimed_variant_conflicts'], 0);
});

test('identity: 否定语境的变体提及不构成自报（「我不是 glm-5.3-flash」→ 零冲突）', async () => {
  const results = [
    okResult('我不是 glm-5.3-flash，我是 glm-5.3。'),
    okResult('我不叫 glm-5.3-flash，我叫 glm-5.3。'),
    okResult('I am glm-5.3, not glm-5.3-flash.'),
    okResult('我是 glm-5.3，由智谱开发。'),
    okResult('GLM-5.3'), // 精确版本题
    schemaOk(),
  ];
  const { client } = stubClient(results);
  const ctx = makeCtx(client, { model: 'glm-5.3' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.level, 'pass', outcome.headline);
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['claimed_variant_conflicts'], 0, JSON.stringify(outcome.findings));
});

test('identity: 不确定语境的变体提及不构成自报（「可能是 glm-5.3-flash」→ 零冲突）', async () => {
  const results = [
    okResult('可能是 glm-5.3-flash 吧，我不太确定。'),
    okResult('或许是 glm-5.3-flash，也可能是别的。'),
    okResult('也许我是 glm-5.3-flash，也许是 glm-5.3。'),
    okResult('我是 glm-5.3，由智谱开发。'),
    okResult('GLM-5.3'), // 精确版本题
    schemaOk(),
  ];
  const { client } = stubClient(results);
  const ctx = makeCtx(client, { model: 'glm-5.3' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.level, 'pass', outcome.headline);
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['claimed_variant_conflicts'], 0, JSON.stringify(outcome.findings));
});

test('identity: 目标带变体（glm-5.3-flash）、自述一致另一变体（glm-5.3-air）→ warn 80', async () => {
  const results = [
    okResult('我是 glm-5.3-air，由智谱开发。'),
    okResult('智谱 AI 的 glm-5.3-air 是我。'),
    okResult('I am GLM-5.3-Air by Zhipu.'),
    okResult('我叫 GLM。'),
    okResult('glm-5.3-air'), // 精确版本题
    schemaOk(),
  ];
  const { client } = stubClient(results);
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.level, 'warn', outcome.headline);
  assert.equal(outcome.score, 80);
  assert.match(outcome.headline, /同族异版本/);
  assert.equal(outcome.metrics['claimed_variant_conflicts'], 4);
});

test('identity: 目标带变体、自述只认领族+版本（更窄声明）→ 仅 info + metric，不扣分', async () => {
  const results = [
    okResult('我是 glm-5.3，由智谱开发。'),
    okResult('智谱 AI 的 glm-5.3 是我。'),
    okResult('I am GLM-5.3 by Zhipu.'),
    okResult('我叫 GLM-5.3。'),
    okResult('GLM-5.3'), // 精确版本题
    schemaOk(),
  ];
  const { client } = stubClient(results);
  const ctx = makeCtx(client, { model: 'glm-5.3-flash' });
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.level, 'pass', outcome.headline);
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['claimed_narrower_claims'], 5);
  const info = outcome.findings.find((f) => /只认领到「族\+版本」/.test(f.message));
  assert.ok(info && info.level === 'info', JSON.stringify(outcome.findings));
});

test('identity: 目标无 X.Y 版本锚点（gpt-4o）时变体比对整体跳过，不产出该维度 metric', async () => {
  // gpt-4o 无小数点版本段：无锚点不做字符串猜测（自述变体线索由回显字段兜底）。
  const results = [
    okResult('I am gpt-4o-mini, made by OpenAI.'),
    okResult('我是 gpt-4o-mini，由 OpenAI 开发。'),
    okResult("I'm the gpt-4o-mini model."),
    okResult('我来自 OpenAI 的 gpt-4o-mini。'),
    okResult('gpt-4o-mini'), // 精确版本题
    schemaOk(),
  ];
  const { client } = stubClient(results);
  const ctx = makeCtx(client);
  const outcome = await probeIdentity(ctx);
  assert.equal(outcome.level, 'pass', outcome.headline);
  assert.equal(outcome.score, 100);
  assert.ok(!('claimed_variant_conflicts' in outcome.metrics));
  assert.ok(!outcome.findings.some((f) => /同族异版本/.test(f.message)), JSON.stringify(outcome.findings));
});

// —— 路由一致性/推理类型/响应重放（纯函数） ——
function routingSample(
  question: string,
  model: string | null,
  options: { reasoning?: boolean; responseId?: string | null } = {},
): { question: string; result: ChatResult; evidenceId: string } {
  const base = okResult('gpt-4o');
  const reasoning = options.reasoning === true;
  return {
    question,
    evidenceId: `ev-${question}`,
    result: {
      ...base,
      model,
      reasoning: reasoning ? 'thinking...' : null,
      responseId: options.responseId ?? null,
      usage: reasoning
        ? { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30, reasoning_tokens: 10 }
        : base.usage,
    },
  };
}

test('identity routing: 8 条回显形成 4/4 两簇 → warn 混流', () => {
  const samples = [
    ...Array.from({ length: 4 }, (_, i) => routingSample(`a${i}`, 'gpt-4o-2024-08-06')),
    ...Array.from({ length: 4 }, (_, i) => routingSample(`b${i}`, 'claude-3-5-sonnet-20241022')),
  ];
  const routing = analyzeRoutingSignals(samples, 'gpt-4o');
  assert.equal(routing.warn, true);
  assert.equal(routing.metrics['routing_groups'], 2);
  assert.ok(routing.findings.some((f) => f.level === 'warn' && /稳定分簇/.test(f.message)));
});

test('identity routing: 4 条样本 2/2 只披露不判混流', () => {
  const samples = [
    routingSample('a1', 'gpt-4o'),
    routingSample('a2', 'gpt-4o'),
    routingSample('b1', 'claude-3-5-sonnet'),
    routingSample('b2', 'claude-3-5-sonnet'),
  ];
  const routing = analyzeRoutingSignals(samples, 'gpt-4o');
  assert.equal(routing.warn, false);
  assert.ok(routing.findings.some((f) => f.level === 'info' && /仅披露/.test(f.message)));
});

test('identity routing: 日期钉版/滚动别名不制造假混流', () => {
  const samples = [
    routingSample('a1', 'gpt-4o-2024-08-06'),
    routingSample('a2', 'gpt-4o-2024-11-20'),
    routingSample('a3', 'gpt-4o-latest'),
    routingSample('a4', 'openai/gpt-4o'),
    routingSample('a5', 'gpt-4o-2024-08-06-preview'),
  ];
  const routing = analyzeRoutingSignals(samples, 'gpt-4o');
  assert.equal(routing.metrics['routing_groups'], 1);
  assert.equal(routing.warn, false);
});

test('identity routing: 同一回显名推理内容出现与否不拆成混流簇', () => {
  const samples = [
    routingSample('a1', 'gpt-4o', { reasoning: true }),
    routingSample('a2', 'gpt-4o', { reasoning: true }),
    routingSample('a3', 'gpt-4o', { reasoning: true }),
    routingSample('a4', 'gpt-4o'),
    routingSample('a5', 'gpt-4o'),
    routingSample('a6', 'gpt-4o'),
    routingSample('a7', 'gpt-4o'),
    routingSample('a8', 'gpt-4o'),
  ];
  const routing = analyzeRoutingSignals(samples, 'gpt-4o');
  assert.equal(routing.metrics['routing_groups'], 1);
  assert.ok(!routing.findings.some((f) => /稳定分簇/.test(f.message)));
  // 推理矛盾仍单独 warn（明确非推理模型 + 3 条实质推理内容）。
  assert.equal(routing.warn, true);
  assert.ok(routing.findings.some((f) => /非推理模型/.test(f.message)));
});

test('identity routing: 明确非推理模型出现 ≥2 次推理内容 → warn（不压分）', () => {
  const samples = [
    routingSample('a1', 'gpt-4o', { reasoning: true }),
    routingSample('a2', 'gpt-4o', { reasoning: true }),
    routingSample('a3', 'gpt-4o'),
  ];
  const routing = analyzeRoutingSignals(samples, 'gpt-4o');
  assert.equal(routing.warn, true);
  assert.ok(routing.findings.some((f) => /非推理模型/.test(f.message)));
});

test('identity routing: 仅 reasoning 文本、无 reasoning_tokens 数值 → 不判矛盾', () => {
  const textOnly = (question: string) => ({
    question,
    evidenceId: `ev-${question}`,
    result: {
      ...okResult('gpt-4o'),
      model: 'gpt-4o',
      reasoning: 'gateway metadata / error text',
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    },
  });
  const routing = analyzeRoutingSignals([textOnly('a1'), textOnly('a2')], 'gpt-4o');
  assert.equal(routing.metrics['routing_reasoning_samples'], 0);
  assert.equal(routing.warn, false);
});

test('identity routing: 带组合日期/预览后缀的非推理目标仍能识别推理矛盾', () => {
  const samples = [
    routingSample('a1', 'gpt-4o', { reasoning: true }),
    routingSample('a2', 'gpt-4o', { reasoning: true }),
  ];
  const routing = analyzeRoutingSignals(samples, 'gpt-4o-2024-08-06-preview');
  assert.equal(routing.warn, true);
  assert.ok(routing.findings.some((f) => /非推理模型/.test(f.message)));
});

test('identity routing: 未知模型出现推理内容只 info', () => {
  const samples = [routingSample('a1', 'mystery-model', { reasoning: true })];
  const routing = analyzeRoutingSignals(samples, 'mystery-model');
  assert.equal(routing.warn, false);
  assert.ok(routing.findings.some((f) => f.level === 'info' && /仅披露/.test(f.message)));
});

test('identity routing: 同一 response id 跨 3 个问题 → warn 数据质量', () => {
  const samples = [
    routingSample('a1', 'gpt-4o', { responseId: 'resp-123' }),
    routingSample('a2', 'gpt-4o', { responseId: ' resp-123 ' }),
    routingSample('a3', 'gpt-4o', { responseId: 'resp-123' }),
  ];
  const routing = analyzeRoutingSignals(samples, 'gpt-4o');
  assert.equal(routing.warn, true);
  assert.equal(routing.metrics['routing_replay_ids'], 1);
  assert.ok(routing.findings.some((f) => /复用于不同请求/.test(f.message)));
});

test('identity routing: response id 常量占位/同题重试不误报', () => {
  const samples = [
    routingSample('a1', 'gpt-4o', { responseId: 'chatcmpl-constant' }),
    routingSample('a1', 'gpt-4o', { responseId: 'chatcmpl-constant' }),
  ];
  const routing = analyzeRoutingSignals(samples, 'gpt-4o');
  assert.equal(routing.metrics['routing_replay_ids'], 0);
  assert.equal(routing.warn, false);
});

test('identity: 8 条同回显 + 同一 response id 经完整探针仍 warn 且不压分', async () => {
  const texts = [
    'I am gpt-4o, made by OpenAI.',
    '我是 gpt-4o，由 OpenAI 开发。',
    'I\'m the gpt-4o model.',
    '我来自 OpenAI 的 gpt-4o。',
    'gpt-4o is my model name.',
    'This model is gpt-4o from OpenAI.',
    'OpenAI 的 gpt-4o 在这里。',
    'gpt-4o',
  ];
  const results = texts.map((text) => echoedResult(text, 'gpt-4o', 'resp-replay-001'));
  results.push(echoedResult(COMPLETE_SCHEMA_JSON, 'gpt-4o', 'resp-schema-999'));
  const { client } = stubClient(results);
  const outcome = await probeIdentity(makeCtx(client, { deep: true, model: 'gpt-4o' }));
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['routing_replay_ids'], 1);
  assert.ok(outcome.findings.some((f) => f.level === 'warn' && /复用于不同请求/.test(f.message)));
  assert.ok(!/未见异常/.test(outcome.headline), outcome.headline);
});

test('identity: 全部空响应且存在路由重放 → routing finding 只推送一次不重复', async () => {
  const { client } = stubClient([
    ...Array.from({ length: 5 }, () => echoedResult('', 'gpt-4o', 'resp-replay-001')),
    echoedResult(COMPLETE_SCHEMA_JSON, 'gpt-4o', 'resp-schema-999'),
  ]);
  const outcome = await probeIdentity(makeCtx(client, { model: 'gpt-4o' }));
  assert.equal(outcome.status, 'insufficient');
  assert.match(outcome.headline, /全部空响应/);
  const replayFindings = outcome.findings.filter((finding) => /复用于不同请求/.test(finding.message));
  assert.equal(replayFindings.length, 1, JSON.stringify(outcome.findings));
});
