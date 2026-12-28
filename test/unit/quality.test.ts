import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAnswer, generateQuestions, probeQuality, type Question } from '../../src/probes/quality.js';
import { createEvidenceRecorder } from '../../src/evidence.js';
import { createRng } from '../../src/random.js';
import type { ChatRequest, ChatResult, OpenAIClient, ProbeCtx, RunConfig } from '../../src/types.js';

function question(answer: number, exclusive: number[] | null = null): Question {
  return { id: 'q1', prompt: '只回答数字。', answer, exclusive, control: false };
}

test('checkAnswer: thousands-separated answers count as correct (model answers "7,718")', () => {
  // 修复前：-?\d+ 切分把 "7,718" 拆成 7 与 718 两个数，漏判正确答案
  assert.ok(checkAnswer('答案是 7,718。', question(7718)));
  assert.ok(checkAnswer('1,234', question(1234)));
  assert.ok(checkAnswer('12,345,678', question(12345678)));
});

test('checkAnswer: plain digits keep working after comma normalization', () => {
  assert.ok(checkAnswer('7718', question(7718)));
  assert.ok(checkAnswer('答案是 7718', question(7718)));
});

test('checkAnswer: negative numbers unaffected by comma regex', () => {
  assert.ok(checkAnswer('-42', question(-42)));
  assert.ok(checkAnswer('-4,200', question(-4200)));
});

test('checkAnswer: wrong value still rejected (no false positive from comma strip)', () => {
  assert.ok(!checkAnswer('7,719', question(7718)));
  assert.ok(!checkAnswer('718', question(7718)));
  assert.ok(!checkAnswer('无数字', question(7718)));
  // 小数整体解析：整数题答 42.5 不因包含 42 被判对；42.0 等于整数 42，仍算对
  assert.ok(!checkAnswer('42.5', question(42)));
  assert.ok(checkAnswer('42.0', question(42)));
});

test('checkAnswer: exclusive distractor still blocks (comma-aware both sides)', () => {
  assert.ok(!checkAnswer('7,718 或 7,719', question(7718, [7719])));
  assert.ok(checkAnswer('7,718 或 9,999', question(7718, [7719])));
});

test('checkAnswer: 被否定的正确答案不算答对（"不是 42，是 43" / "11（不是 12）"）', () => {
  assert.ok(!checkAnswer('不是 42，是 43', question(42)));
  assert.ok(!checkAnswer('11（不是 12）', question(12)));
  assert.ok(!checkAnswer('42? not 42, the answer is 43', question(42)));
  // 无任何肯定作答（只否定）也判错；肯定语境照常计对
  assert.ok(!checkAnswer('不是 42', question(42)));
  assert.ok(checkAnswer('42', question(42)));
  assert.ok(checkAnswer('答案是 42', question(42)));
  assert.ok(checkAnswer('答案是 42（不是 43）', question(42)));
});

test('checkAnswer: copular/modal negation rejects the answer without blocking other values', () => {
  for (const text of [
    '42 is wrong',
    '42 was incorrect',
    '42 is definitely wrong',
    '42 是错误的',
    '42 有误',
    '非 42',
    '不可能是 42',
    'The answer cannot be 42',
    'The answer can not be 42',
  ]) {
    assert.ok(!checkAnswer(text, question(42)), text);
  }
  // 否定其他值不能误伤 42；被否定的其他终答之后仍可出现肯定的 42。
  assert.ok(checkAnswer('42 is not 43', question(42)));
  assert.ok(checkAnswer('答案不是 43，是 42', question(42)));
});

test('checkAnswer: final answer wins; only negating another value allows lenient fallback', () => {
  // 最终答案位置最后者优先：先算 110、最后收束到 73 时，不能拿 110 判对。
  assert.ok(!checkAnswer('50 + 60 = 110，31 + 42 = 73，所以较大的是 73', question(110)));
  // 后续补充里的旧计算不能覆盖更早的明确终答。
  assert.ok(!checkAnswer('答案是 43。补充：42 是我最初的计算', question(42)));
  // 无标记时仍保留宽松多数字口径；行末等号是终答标记。
  assert.ok(checkAnswer('23×45=1035，1035+5=1040', question(1040)));
  // boxed 是终答标记；括号里的错误候选不推翻正确的终答数字。
  assert.ok(checkAnswer('\\boxed{1040}', question(1040)));
  assert.ok(checkAnswer('答案是 42（不是 43）', question(42)));
  // 最后一个终答被否定/null 时不得回退到更早的错误候选；纯否定不算肯定作答。
  assert.ok(!checkAnswer('答案：1041（我原本以为是 1040）', question(1040)));
  assert.ok(!checkAnswer('42 是错的，正确答案是 43', question(42)));
  assert.ok(!checkAnswer('42 is not the answer', question(42)));
  assert.ok(!checkAnswer('42? not 42, the answer is 43', question(42)));
  // "not 43" 否定的是 43，不是 42；括号内的「不是 43」同理。
  assert.ok(checkAnswer('42, not 43', question(42)));
  assert.ok(checkAnswer('42 is not 43', question(42)));
  assert.ok(checkAnswer('42（不是 43）', question(42)));
  // 括号直接标注「错误/是错的」时，该答案作废。
  assert.ok(!checkAnswer('42（错误）', question(42)));
  assert.ok(!checkAnswer('答案不是 42', question(42)));
});

test('checkAnswer: 括注「此答案不正确」否定的前置候选不能误判为答对，且不误伤正常括注', () => {
  for (const text of [
    '答案：42（此答案不正确，正确为 43）',
    '答案是 42（该答案不对，正确结果是 43）',
    '答案是 42，这个回答是错误的，应该是 43',
    '答案是 42（答案有误）',
  ]) {
    assert.ok(!checkAnswer(text, question(42)), text);
  }
  // 负向控制：「不是 43」否定的是括号里的 43；「（答案为 42）」不是否定词
  assert.ok(checkAnswer('答案是 42（不是 43）', question(42)));
  assert.ok(checkAnswer('答案是 42（答案不是 43）', question(42)));
  assert.ok(checkAnswer('答案是 42（此答案为 42）', question(42)));
});

test('checkAnswer: a negated final target cannot be resurrected by an earlier positive occurrence', () => {
  assert.ok(!checkAnswer('答案是 42。后来更正：答案不是 42，是 43', question(42)));
  assert.ok(!checkAnswer('答案是 42。最终答案不是 42', question(42)));
  assert.ok(!checkAnswer('42; 最终答案不是 42', question(42)));
  assert.ok(!checkAnswer('答案是 42。最终答案不是 43，是 44', question(42)));
  // 最后终答否定的是其他值时，不能把后面肯定的目标值一并误杀。
  assert.ok(checkAnswer('先前以为是 43。答案不是 43，是 42', question(42)));
});

test('checkAnswer: exclusive distractors only block when absent from the prompt', () => {
  // 真实 even 题的选项就在 prompt 里：模型复述选项不应被 exclusive 误杀。
  const evenPrompt = '在 42、43、45 中，哪个是偶数？只回答数字。';
  const even = { ...question(42, [43, 45]), prompt: evenPrompt };
  assert.ok(checkAnswer('在 42、43、45 中，偶数是 42。', even));
  // 自定义题面不含干扰项时，exclusive 仍必须拦截。
  assert.ok(!checkAnswer('7,718 或 7,719', question(7718, [7719])));
  assert.ok(checkAnswer('7,718 或 9,999', question(7718, [7719])));
});

test('checkAnswer: comma normalization does not merge short groups; unicode minus and decimals are exact', () => {
  assert.ok(!checkAnswer('1,2', question(12)));
  assert.ok(checkAnswer('1,2', question(1)));
  assert.ok(checkAnswer('1,2', question(2)));
  assert.ok(checkAnswer('−5', question(-5)));
  assert.ok(checkAnswer('42.0', question(42)));
  assert.ok(!checkAnswer('42.5', question(42)));
  assert.ok(checkAnswer('100000000.0', question(100000000)));
  assert.ok(!checkAnswer('100000000.05', question(100000000)));
  assert.ok(!checkAnswer('99999999.95', question(100000000)));
});

test('checkAnswer: arithmetic operands are not final answers without an equals result', () => {
  // 纯表达式没有终答结果，操作数不得被宽松匹配当成答案。
  for (const [text, answer] of [
    ['5-3', 3],
    ['3-5', 5],
    ['5×3', 3],
    ['5+3', 3],
    ['5÷3', 3],
    ['5 ^ 3', 3],
    ['5 - 3', 3],
  ] as const) {
    assert.ok(!checkAnswer(text, question(answer)), text);
  }
  // 终答标记下同样不能把操作数当结果；`=` 后的结果才可采信。
  assert.ok(!checkAnswer('答案是 5-3', question(5)));
  assert.ok(!checkAnswer('答案是 5-3', question(3)));
  assert.ok(!checkAnswer('答案是 5×3', question(3)));
  assert.ok(checkAnswer('答案是 5-3=2', question(2)));
  assert.ok(checkAnswer('答案是 5×3 = 15', question(15)));
  assert.ok(checkAnswer('\\boxed{5-3=2}', question(2)));
  assert.ok(!checkAnswer('\\boxed{5-3}', question(3)));
});

test('checkAnswer: scientific-notation answers are parsed as exact values (bigmul can reach 1e8)', () => {
  // 正确的大数答案用科学计数法给出不得漏判（否则触发假降智）。
  assert.ok(checkAnswer('1e8', question(100000000)));
  assert.ok(checkAnswer('1.0e8', question(100000000)));
  assert.ok(checkAnswer('1.035e3', question(1035)));
  assert.ok(checkAnswer('4.2e1', question(42)));
  assert.ok(checkAnswer('答案是 1e8', question(100000000)));
  assert.ok(checkAnswer('\\boxed{1.035e3}', question(1035)));
  assert.ok(checkAnswer('23×45=1.035e3', question(1035)));
  assert.ok(checkAnswer('23×45=1.035e3。', question(1035)));
  assert.ok(checkAnswer('1e8.', question(100000000)));
  assert.ok(checkAnswer('1E8', question(100000000)));
  // 数值不等仍须拒收，科学计数法不放宽相等判定。
  assert.ok(!checkAnswer('1e8', question(8)));
  assert.ok(!checkAnswer('1e3', question(100)));
  assert.ok(!checkAnswer('4.2e1', question(4)));
  // 指数须紧跟数字：单词里的 e 不被误并成指数。
  assert.ok(checkAnswer('42 elephants', question(42)));
  assert.ok(checkAnswer('2e', question(2)));
  // 未求值的科学计数法表达式仍是操作数，不得冒充终答。
  assert.ok(!checkAnswer('5×1e8', question(100000000)));
});

test('generateQuestions: v0.3.0 layered set has 12 mains + 3 controls, new types, and reproducible answers', () => {
  const qs = generateQuestions(createRng(SEED));
  const mainsList = qs.filter(isMain);
  assert.equal(mainsList.length, 12);
  assert.equal(qs.filter((q) => q.control).length, 3);
  for (const id of ['bigmul', 'code-eval', 'substr-count', 'modpow']) {
    assert.ok(qs.some((q) => q.id === id), `missing new question ${id}`);
  }
  for (const id of ['mul-add', 'mul', 'mod', 'percent']) {
    assert.ok(!qs.some((q) => q.id === id), `old question ${id} should be removed`);
  }
  for (const q of qs) {
    assert.ok(q.category !== undefined && q.category.length > 0, `${q.id} missing category`);
    assert.ok(Number.isFinite(q.answer), `${q.id} answer not finite`);
  }
  assert.equal(new Set(mainsList.map((q) => q.category)).size, 7);

  const countOverlapping = (text: string, needle: string): number => {
    let count = 0;
    for (let i = 0; i + needle.length <= text.length; i += 1) {
      if (text.startsWith(needle, i)) count += 1;
    }
    return count;
  };

  for (const q of mainsList) {
    if (q.id === 'bigmul') {
      const m = q.prompt.match(/计算 (\d+) × (\d+) 的精确值/);
      assert.ok(m, q.prompt);
      assert.equal(q.answer, Number(m[1]) * Number(m[2]));
    } else if (q.id === 'code-eval') {
      const m = q.prompt.match(/\[([0-9, ]+)\]\.map\(x => x \* (\d+)\)/);
      assert.ok(m, q.prompt);
      const values = m[1]!.split(',').map((s) => Number(s.trim()));
      const k = Number(m[2]!);
      assert.equal(q.answer, values.reduce((a, b) => a + b, 0) * k);
    } else if (q.id === 'substr-count') {
      const m = q.prompt.match(/字符串 "([abc]+)" 中/);
      assert.ok(m, q.prompt);
      assert.equal(q.answer, countOverlapping(m[1]!, 'ab'));
      assert.ok(q.answer >= 1);
    } else if (q.id === 'modpow') {
      const m = q.prompt.match(/计算 (\d+)\^(\d+) mod (\d+) 的值/);
      assert.ok(m, q.prompt);
      const base = BigInt(m[1]!);
      const exp = BigInt(m[2]!);
      const modulus = BigInt(m[3]!);
      let result = 1n;
      let b = base % modulus;
      let e = exp;
      while (e > 0n) {
        if (e % 2n === 1n) result = (result * b) % modulus;
        b = (b * b) % modulus;
        e /= 2n;
      }
      assert.equal(q.answer, Number(result));
    }
  }
});

test('generateQuestions: compare 平局时第二个加数同步 +1，题面两组和必不相等且答案可由题面推出', () => {
  let tieSeeds = 0;
  for (let seed = 1; seed <= 400; seed += 1) {
    const compare = generateQuestions(createRng(seed)).find((question) => question.id === 'compare');
    assert.ok(compare, `seed ${seed} 缺少 compare 题`);
    const match = compare.prompt.match(/比较这两组数的和：(\d+) \+ (\d+) 与 (\d+) \+ (\d+)/);
    assert.ok(match, compare.prompt);
    const a = Number(match[1]);
    const b = Number(match[2]);
    const c = Number(match[3]);
    const d = Number(match[4]);
    const leftSum = a + b;
    const rightSum = c + d;
    assert.notEqual(leftSum, rightSum, `seed ${seed}: ${compare.prompt}`);
    assert.equal(compare.answer, Math.max(leftSum, rightSum), `seed ${seed}: ${compare.prompt}`);
    if (leftSum === c + (d - 1)) tieSeeds += 1;
  }
  assert.ok(tieSeeds > 0, '扫描范围应包含至少一个 compare 平局 seed');
});

// ---------- v0.2.2 复采样抗噪（F1）：脚本化 stub 驱动 probeQuality ----------

const SEED = 4242;

function okResult(text: string, finishReason = 'stop'): ChatResult {
  return {
    ok: true,
    status: 200,
    finishReason,
    model: null,
    text,
    reasoning: null,
    usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
    usageRejected: null,
    attempts: 1,
    toolCalls: [],
    ttftMs: null,
    durationMs: 1,
    error: null,
    raw: '',
  };
}

function starvedResult(text = ''): ChatResult {
  return okResult(text, 'length');
}

function failedResult(text = ''): ChatResult {
  return {
    ok: false,
    status: 500,
    finishReason: null,
    model: null,
    text,
    reasoning: null,
    usage: null,
    usageRejected: null,
    attempts: 1,
    toolCalls: [],
    ttftMs: null,
    durationMs: 1,
    error: 'boom',
    raw: '',
  };
}

const rightAnswer = (q: Question): ChatResult => okResult(String(q.answer));
const wrongAnswer = (q: Question): ChatResult => okResult(String(q.answer + 1));

/**
 * 脚本化 stub：按题面把请求路由回题目对象（probeQuality 用 createRng(seed) 生成题集，
 * 测试用同 seed 复现同一份题集与同一批题面）。script 拿到题目与完整请求，返回响应。
 */
function scriptedQuality(script: (q: Question, req: ChatRequest) => ChatResult): {
  client: OpenAIClient;
  requests: ChatRequest[];
  questions: Question[];
} {
  const questions = generateQuestions(createRng(SEED));
  const byPrompt = new Map(questions.map((q) => [q.prompt, q]));
  const requests: ChatRequest[] = [];
  const client: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    async chat(req: ChatRequest): Promise<ChatResult> {
      requests.push(req);
      const prompt = String(req.messages[0]?.content ?? '');
      const q = byPrompt.get(prompt);
      if (!q) throw new Error(`stub client: unknown prompt ${prompt.slice(0, 30)}`);
      return script(q, req);
    },
  };
  return { client, requests, questions };
}

function qualityCtx(
  client: OpenAIClient,
  referenceClient: OpenAIClient | null = null,
  referenceModel = 'gpt-4o-reference',
): ProbeCtx {
  const cfg: RunConfig = {
    baseUrl: 'http://127.0.0.1:0/v1',
    apiKey: 'k',
    model: 'gpt-4o',
    claimedContext: null,
    expect: [],
    deep: false,
    seed: SEED,
    timeoutMs: 1000,
    retries: 0,
    streamFallback: false,
    outDir: 'reports',
    html: false,
    yes: true,
    quiet: true,
  };
  return {
    client,
    referenceClient,
    referenceModel: referenceClient === null ? null : referenceModel,
    cfg,
    rng: createRng(SEED),
    evidence: createEvidenceRecorder(),
  };
}

const isMain = (q: Question): boolean => !q.control;

test('quality: non-stream blank falls back to stream once, recovers answer, and is disclosed', async () => {
  const firstMain = generateQuestions(createRng(SEED)).find(isMain) as Question;
  const { client, requests } = scriptedQuality((q, req) => {
    if (q.id === firstMain.id && req.stream !== true) {
      return { ...okResult(''), finishReason: null, error: 'empty stream' };
    }
    return rightAnswer(q);
  });
  const ctx = qualityCtx(client);
  ctx.cfg.streamFallback = true;
  const outcome = await probeQuality(ctx);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['blank_retried'], 1);
  assert.equal(outcome.metrics['stream_fallbacks'], 1);
  assert.equal(requests.length, 16);
  assert.equal(requests.filter((r) => r.stream === true).length, 1);
  assert.ok(outcome.findings.some((f) => f.level === 'info' && /流式回退/.test(f.message)), JSON.stringify(outcome.findings));
});

test('quality F1: starved main question → no resample, excluded from denominator (client call count anchor)', async () => {
  const firstMain = generateQuestions(createRng(SEED)).find(isMain) as Question;
  const { client, requests } = scriptedQuality((q, req) => {
    if (q.id === firstMain.id && req.temperature === 0) return starvedResult('');
    return rightAnswer(q);
  });
  const outcome = await probeQuality(qualityCtx(client));
  // 15 题 + 该题升预算重试 1 次 = 16；starved 分支绝不触发复采样（无 temperature 0.7 请求）
  assert.equal(requests.length, 16, `实际 ${requests.length} 次请求`);
  assert.equal(requests.filter((r) => r.temperature === 0.7).length, 0);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['excluded'], 1);
  assert.equal(outcome.metrics['main'], '11/11');
  assert.equal(outcome.metrics['retried'], undefined, 'starved 不得进复采样计数');
});

test('quality F1: unavailable main question → no resample, excluded from denominator', async () => {
  const firstMain = generateQuestions(createRng(SEED)).find(isMain) as Question;
  const { client, requests } = scriptedQuality((q) => {
    if (q.id === firstMain.id) return failedResult();
    return rightAnswer(q);
  });
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(requests.length, 15, '请求失败不重试、不复采样');
  assert.equal(requests.filter((r) => r.temperature === 0.7).length, 0);
  assert.equal(outcome.metrics['unavailable'], 1);
  assert.equal(outcome.metrics['main'], '11/11');
  assert.equal(outcome.metrics['retried'], undefined);
});

test('quality F1: failed response with partial answer text still counts unavailable (not correct)', async () => {
  // 上游错误载荷可能残留含答案的残缺正文（client 保留 partial 证据）；但请求未成功
  // 不得据此计为答对，否则端点故障会被残缺证据洗白。
  const firstMain = generateQuestions(createRng(SEED)).find(isMain) as Question;
  const { client, requests } = scriptedQuality((q) => {
    if (q.id === firstMain.id) return failedResult(String(q.answer));
    return rightAnswer(q);
  });
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.metrics['unavailable'], 1);
  assert.equal(outcome.metrics['main'], '11/11');
  assert.equal(outcome.score, 100);
  assert.equal(requests.filter((r) => r.temperature === 0.7).length, 0);
});

test('quality F1: failed control response with partial answer text does not pass controls', async () => {
  const control = generateQuestions(createRng(SEED)).find((q) => q.control) as Question;
  const { client, requests } = scriptedQuality((q) => (q.id === control.id ? failedResult(String(q.answer)) : rightAnswer(q)));
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.metrics['controls'], '2/3');
  assert.match(outcome.headline, /控制题未全对（2\/3）/);
  assert.equal(requests.filter((r) => r.temperature === 0.7).length, 0);
});

test('quality F1: clean wrong first answer + correct resample (temperature 0.7) → pass@1 main, recovered disclosed', async () => {
  const target = generateQuestions(createRng(SEED)).find(isMain) as Question;
  const { client, requests } = scriptedQuality((q, req) => {
    if (q.id === target.id && req.temperature === 0.7) return rightAnswer(q);
    if (q.id === target.id) return wrongAnswer(q);
    return rightAnswer(q);
  });
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.status, 'ok');
  // pass@1 主口径：11/12 首答正确 = 0.9167 ≥ 0.9 → pass 92；复采样恢复不改判 pass（由首答自达线）
  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.score, 92);
  assert.equal(outcome.metrics['main'], '11/12', 'metrics.main = pass@1 首答口径');
  assert.equal(outcome.metrics['main_recovered'], '12/12', 'metrics.main_recovered = 两次机会口径');
  assert.equal(outcome.metrics['retried'], 1);
  assert.equal(outcome.metrics['recovered'], 1);
  assert.equal(outcome.metrics['metric_version'], 'pass1');
  const info = outcome.findings.find((f) => f.level === 'info' && /首答错误、复采样/.test(f.message));
  assert.ok(info, JSON.stringify(outcome.findings));
  assert.equal(info?.evidenceIds.length, 2, '证据必须含首答与复采样两条');
  const resample = requests.find((r) => r.temperature === 0.7) as ChatRequest;
  assert.equal(resample.max_tokens, 256, '首答未升预算 → 复采样沿用基础预算');
  assert.equal(resample.messages[0]?.content, target.prompt, '复采样必须同题同 messages');
});

test('quality F1: once a wrong first answer retried at 512 → resample reuses the retry budget', async () => {
  // 首答 starved → 升 512 重试后拿到答案但答错（干净答错）→ 复采样预算应为 512
  const target = generateQuestions(createRng(SEED)).find(isMain) as Question;
  const { client, requests } = scriptedQuality((q, req) => {
    if (q.id !== target.id) return rightAnswer(q);
    if (req.temperature === 0.7) return rightAnswer(q);
    if (req.max_tokens === 256) return starvedResult('');
    return wrongAnswer(q);
  });
  const outcome = await probeQuality(qualityCtx(client));
  const resample = requests.find((r) => r.temperature === 0.7) as ChatRequest;
  assert.equal(resample.max_tokens, 512, '复采样必须沿用首答最终生效预算');
  assert.equal(outcome.metrics['recovered'], 1);
  assert.equal(outcome.metrics['main'], '11/12');
  assert.equal(outcome.metrics['main_recovered'], '12/12');
});

test('quality F1: starved resample whose truncated body already contains the answer still counts correct', async () => {
  const target = generateQuestions(createRng(SEED)).find(isMain) as Question;
  const { client } = scriptedQuality((q, req) => {
    if (q.id !== target.id) return rightAnswer(q);
    if (req.temperature === 0.7) return starvedResult(String(q.answer));
    return wrongAnswer(q);
  });
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.metrics['main'], '11/12');
  assert.equal(outcome.metrics['main_recovered'], '12/12');
  assert.equal(outcome.metrics['recovered'], 1);
  assert.ok(outcome.findings.some((f) => f.level === 'info' && /复采样/.test(f.message)));
});

test('quality F1: resample still wrong (clean) → stays wrong with re-sample copy', async () => {
  const target = generateQuestions(createRng(SEED)).find(isMain) as Question;
  const { client } = scriptedQuality((q, req) => {
    if (q.id === target.id) return wrongAnswer(q);
    return rightAnswer(q);
  });
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.metrics['main'], '11/12');
  assert.equal(outcome.metrics['retried'], 1);
  assert.equal(outcome.metrics['recovered'], undefined);
  const warn = outcome.findings.find((f) => f.level === 'warn' && /复采样仍错/.test(f.message));
  assert.ok(warn, JSON.stringify(outcome.findings));
  assert.equal(warn?.evidenceIds.length, 2);
});

test('quality F1: failed/starved resample without usable answer → stays wrong with honest copy', async () => {
  const target = generateQuestions(createRng(SEED)).find(isMain) as Question;
  const { client } = scriptedQuality((q, req) => {
    if (q.id !== target.id) return rightAnswer(q);
    if (req.temperature === 0.7) return failedResult();
    return wrongAnswer(q);
  });
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.metrics['main'], '11/12');
  assert.equal(outcome.metrics['retried'], 1);
  assert.equal(outcome.metrics['recovered'], undefined);
  assert.ok(
    outcome.findings.some((f) => f.level === 'warn' && /复采样未产出可用答案/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
});

test('quality F1: failed resample with partial answer text still cannot count as recovered', async () => {
  // 与失败首答同口径：ok=false 的残缺正文即使含答案也不得洗白复采样。
  const target = generateQuestions(createRng(SEED)).find(isMain) as Question;
  const { client } = scriptedQuality((q, req) => {
    if (q.id !== target.id) return rightAnswer(q);
    if (req.temperature === 0.7) return failedResult(String(q.answer));
    return wrongAnswer(q);
  });
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.metrics['main'], '11/12');
  assert.equal(outcome.metrics['recovered'], undefined);
  assert.ok(
    outcome.findings.some((f) => f.level === 'warn' && /复采样未产出可用答案/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
});

test('quality F1 pass@1: all 12 mains first-wrong + resample recovered → warn 0（复采不再加分），recovery-rate info 保留', async () => {
  const { client } = scriptedQuality((q, req) => {
    if (req.temperature === 0.7) return rightAnswer(q);
    return q.control ? rightAnswer(q) : wrongAnswer(q);
  });
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.status, 'ok');
  // pass@1：首答 0/12 < 0.6；两次机会 12/12 ≥ 0.6 → 随机失误不定罪降 warn，但分数只按首答计 0
  assert.equal(outcome.level, 'warn', '首答全错不得判 pass');
  assert.equal(outcome.score, 0, '复采样恢复只避免 fail，不能把首答 0 分抬到及格区');
  assert.match(outcome.headline, /首答仅 0\/12，复采样恢复至 12\/12/);
  assert.equal(outcome.metrics['main'], '0/12');
  assert.equal(outcome.metrics['main_recovered'], '12/12');
  assert.equal(outcome.metrics['retried'], 12);
  assert.equal(outcome.metrics['recovered'], 12);
  assert.ok(outcome.findings.some((f) => f.level === 'info' && /恢复率异常高/.test(f.message)));
});

test('quality F1 pass@1 boundary: 5/12 recovered（首答 7/12=0.583<0.6）→ rescued warn 58；首答自达 0.9 线时 recovered 不阻碍 pass', async () => {
  const questions = generateQuestions(createRng(SEED));
  const mainsList = questions.filter(isMain);
  const fiveIds = new Set(mainsList.slice(0, 5).map((q) => q.id));

  // 首答 7/12 = 0.583 < 0.6，复采样 5/5 全恢复（两次机会 12/12 ≥ 0.6）→ rescued warn，分数只按首答 58
  const five = scriptedQuality((q, req) => {
    if (req.temperature === 0.7 || !fiveIds.has(q.id)) return rightAnswer(q);
    return wrongAnswer(q);
  });
  const below = await probeQuality(qualityCtx(five.client));
  assert.equal(below.level, 'warn', below.headline);
  assert.equal(below.score, 58);
  assert.match(below.headline, /首答仅 7\/12，复采样恢复至 12\/12/);
  assert.ok(!below.findings.some((f) => /恢复率异常高/.test(f.message)), 'firstCorrect=7 > 6 → 不触发恢复率 info');

  // 首答 11/12 = 0.9167 ≥ 0.9 且 1 题复采样恢复 → pass（pass 只看首答，恢复仅披露）
  const oneId = new Set(mainsList.slice(0, 1).map((q) => q.id));
  const one = scriptedQuality((q, req) => {
    if (req.temperature === 0.7 || !oneId.has(q.id)) return rightAnswer(q);
    return wrongAnswer(q);
  });
  const above = await probeQuality(qualityCtx(one.client));
  assert.equal(above.level, 'pass', above.headline);
  assert.equal(above.score, 92);
  assert.match(above.headline, /复采样恢复 1 题/);
});

test('quality F1: control question wrong → insufficient, no resample triggered for controls', async () => {
  const control = generateQuestions(createRng(SEED)).find((q) => q.control) as Question;
  const { client, requests } = scriptedQuality((q) => {
    if (q.id === control.id) return wrongAnswer(q);
    return rightAnswer(q);
  });
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(requests.filter((r) => r.temperature === 0.7).length, 0, '控制题不得触发复采样');
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.match(outcome.headline, /控制题未全对/);
});

// ---------- 评分档位 / 剔除分支补齐（每个出口都有断言） ----------

const mains = (): Question[] => generateQuestions(createRng(SEED)).filter(isMain);

test('quality scoring: all 12 mains clean-wrong and resample wrong → fail 0 with 疑似降智 headline', async () => {
  const { client, requests } = scriptedQuality((q) => (q.control ? rightAnswer(q) : wrongAnswer(q)));
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'fail');
  assert.equal(outcome.score, 0);
  assert.match(outcome.headline, /疑似降智/);
  assert.equal(outcome.metrics['controls'], '3/3');
  assert.equal(requests.length, 27, '12 主问题 ×(首答+复采样) + 3 控制题');
});

test('quality scoring: 8/12 correct → warn 67 with wrong-topic list', async () => {
  const wrongIds = new Set(mains().slice(0, 4).map((q) => q.id));
  const { client } = scriptedQuality((q) => (q.control || !wrongIds.has(q.id) ? rightAnswer(q) : wrongAnswer(q)));
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.score, 67);
  assert.match(outcome.headline, /质量未达通过线：首答 8\/12，错误集中在/);
});

test('quality category metrics: aggregate first-answer accuracy by category (controls excluded)', async () => {
  const { client } = scriptedQuality(rightAnswer);
  const outcome = await probeQuality(qualityCtx(client));

  assert.equal(outcome.metrics['category_arithmetic'], '3/3');
  assert.equal(outcome.metrics['category_code'], '2/2');
  assert.equal(outcome.metrics['category_text'], '2/2');
  assert.equal(outcome.metrics['category_reasoning'], '2/2');
  assert.equal(outcome.metrics['category_logic'], '1/1');
  assert.equal(outcome.metrics['category_instruction'], '1/1');
  assert.equal(outcome.metrics['category_data'], '1/1');
  assert.equal(outcome.metrics['category_control'], undefined, '控制题不计入分项类目');
  const entries = Object.entries(outcome.metrics).filter(([key]) => key.startsWith('category_'));
  assert.equal(entries.length, 7);
  assert.equal(
    entries.reduce((sum, [, value]) => sum + Number(String(value).split('/')[1]), 0),
    12,
    '分项类目分母之和应等于主问题可用样本数',
  );
});

test('quality category metrics: recovered answers count in total but not first-answer correct', async () => {
  const target = mains().find((q) => q.category === 'code') as Question;
  const { client } = scriptedQuality((q, req) => {
    if (q.id !== target.id) return rightAnswer(q);
    return req.temperature === 0.7 ? rightAnswer(q) : wrongAnswer(q);
  });
  const outcome = await probeQuality(qualityCtx(client));

  assert.equal(outcome.metrics['category_code'], '1/2', '复采样恢复计入分母，但不计入首答正确');
  assert.equal(outcome.metrics['main'], '11/12');
  assert.equal(outcome.metrics['recovered'], 1);
});

test('quality scoring: accuracy carries a 95% Wilson CI disclosure (metrics + info finding, thresholds unchanged)', async () => {
  const wrongIds = new Set(mains().slice(0, 4).map((q) => q.id));
  const { client } = scriptedQuality((q) => (q.control || !wrongIds.has(q.id) ? rightAnswer(q) : wrongAnswer(q)));
  const outcome = await probeQuality(qualityCtx(client));
  // 0.9/0.6 判定阈值口径不变：8/12 ≈ 0.667 仍是 warn 67
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.score, 67);
  const low = outcome.metrics['accuracy_ci95_low'] as number;
  const high = outcome.metrics['accuracy_ci95_high'] as number;
  assert.ok(Number.isFinite(low) && Number.isFinite(high), `CI metrics=[${low}, ${high}]`);
  assert.ok(low >= 0 && high <= 1 && low < high, `CI=[${low}, ${high}] 必须为有序 [0,1] 区间`);
  assert.ok(low < 8 / 12 && 8 / 12 < high, `CI=[${low}, ${high}] 必须覆盖点估计 8/12`);
  // 12 题样本的区间必然较宽 → 披露 finding 须提示置信度有限
  const ciFinding = outcome.findings.find((f) => f.level === 'info' && /置信区间/.test(f.message));
  assert.ok(ciFinding, JSON.stringify(outcome.findings));
  assert.match(ciFinding?.message ?? '', /样本量偏小|置信度有限/);
});

test('quality insufficient: all mains starved → 0-usable branch (not a 0-score accusation)', async () => {
  const { client } = scriptedQuality((q) => (q.control ? rightAnswer(q) : starvedResult('')));
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.match(outcome.headline, /主问题全部被剔除/);
  assert.equal(outcome.metrics['main'], '0/0');
});

test('quality insufficient: usable 9/12 falls below the 80% denominator threshold', async () => {
  const starvedIds = new Set(mains().slice(0, 3).map((q) => q.id));
  const { client } = scriptedQuality((q) => (starvedIds.has(q.id) ? starvedResult('') : rightAnswer(q)));
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.match(outcome.headline, /有效样本不足（9\/12，其余因3 题推理占满预算剔除）/);
});

test('quality insufficient: starved control → dedicated control-starved headline', async () => {
  const control = generateQuestions(createRng(SEED)).find((q) => q.control) as Question;
  const { client } = scriptedQuality((q) => (q.id === control.id ? starvedResult('') : rightAnswer(q)));
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.status, 'insufficient');
  assert.match(outcome.headline, /控制题未产出答案（1 题推理占满预算未作答）/);
});

test('quality pass@1: 可用样本全对但有 2 题空响应 → 不得 pass 100，warn 83 披露覆盖不足', async () => {
  const blankIds = new Set(mains().slice(0, 2).map((q) => q.id));
  const { client } = scriptedQuality((q) => (blankIds.has(q.id) ? okResult('') : rightAnswer(q)));
  const outcome = await probeQuality(qualityCtx(client));

  assert.equal(outcome.status, 'ok');
  // 空响应仍不算答错（分母只计 10 个可用样本），但 pass 额外要求主问题覆盖 ≥90%：
  // 10/12 = 83% < 90%，不得用可用样本 10/10 洗成 100，按覆盖比例记 83。
  assert.equal(outcome.metrics['main'], '10/10');
  assert.equal(outcome.metrics['empty'], 2);
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.score, 83);
  assert.match(outcome.headline, /主问题覆盖仅 10\/12/);
});

test('quality pass@1: 1 wrong + 1 empty still passes when accuracy and coverage both exceed 90%', async () => {
  const wrongId = mains()[0]!.id;
  const blankId = mains()[1]!.id;
  const { client } = scriptedQuality((q) => {
    if (q.id === blankId) return okResult('');
    if (q.id === wrongId) return wrongAnswer(q);
    return rightAnswer(q);
  });
  const outcome = await probeQuality(qualityCtx(client));

  // 11 题有有效答案、其中 10 题首答正确：pass@1=10/11=90.9%，覆盖=11/12=91.7%。
  // 覆盖率不能误用 firstCorrect/mainTotal，否则这个本应通过的边界样本会被误判 warn。
  assert.equal(outcome.metrics['main'], '10/11');
  assert.equal(outcome.metrics['empty'], 1);
  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.score, 91);
  assert.match(outcome.headline, /主问题覆盖 11\/12/);
});

test('quality insufficient: failed control request → unavailable copy with the upstream error', async () => {
  const control = generateQuestions(createRng(SEED)).find((q) => q.control) as Question;
  const { client } = scriptedQuality((q) => (q.id === control.id ? failedResult() : rightAnswer(q)));
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.status, 'insufficient');
  assert.match(outcome.headline, /控制题未全对（2\/3）/);
  assert.ok(
    outcome.findings.some((f) => f.level === 'warn' && /请求失败 boom/.test(f.message)),
    JSON.stringify(outcome.findings),
  );
});

test('quality: starved main whose truncated body already contains the answer counts correct, no resample', async () => {
  const target = mains()[0] as Question;
  const { client, requests } = scriptedQuality((q) => (q.id === target.id ? starvedResult(String(q.answer)) : rightAnswer(q)));
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.score, 100);
  assert.equal(outcome.metrics['main'], '12/12');
  assert.equal(outcome.metrics['excluded'], 0);
  assert.equal(requests.filter((r) => r.temperature === 0.7).length, 0, '截断正文已含答案 → 不触发复采样');
  assert.equal(outcome.metrics['retried'], undefined);
});

test('quality pass headline discloses starved exclusions when scoring still proceeds', async () => {
  const target = mains()[0] as Question;
  const { client } = scriptedQuality((q) => (q.id === target.id ? starvedResult('') : rightAnswer(q)));
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.score, 100);
  assert.match(outcome.headline, /另有 1 题因推理占满预算剔除分母/);
});

test('quality: HTTP 200 blank answers are excluded (not wrong, no resample), controls make result unreliable', async () => {
  // 2026-10-18 真机回归：空响应曾被计入「答错」并触发复采样；空响应没有答案可判。
  const { client, requests } = scriptedQuality(() => okResult(''));
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.level, 'unknown');
  assert.equal(outcome.score, null);
  assert.equal(outcome.metrics['empty'], 15);
  assert.equal(outcome.metrics['main'], '0/0');
  assert.equal(outcome.metrics['retried'], undefined, '空响应不得触发复采样');
  assert.equal(requests.filter((r) => r.temperature === 0.7).length, 0, '空响应不得触发复采样');
  assert.match(outcome.headline, /空响应/);
  assert.ok(!outcome.findings.some((f) => f.level === 'fail'), JSON.stringify(outcome.findings));
});

test('quality reference: no reference endpoint sends no reference requests and records configured=0', async () => {
  const { client, requests } = scriptedQuality(rightAnswer);
  const outcome = await probeQuality(qualityCtx(client));
  assert.equal(requests.length, 15);
  assert.equal(outcome.metrics['reference_configured'], 0);
  assert.equal(outcome.metrics['reference_main'], '0/0');
  assert.equal(outcome.metrics['reference_systematic'], 0);
});

test('quality reference: requests only the 12 main questions with paired evidence labels', async () => {
  const { client } = scriptedQuality(rightAnswer);
  const { client: referenceClient, requests: referenceRequests } = scriptedQuality(rightAnswer);
  const ctx = qualityCtx(client, referenceClient, 'gpt-4o-reference');
  const outcome = await probeQuality(ctx);

  assert.equal(referenceRequests.length, 12);
  assert.ok(referenceRequests.every((request) => request.model === 'gpt-4o-reference'));
  const referenceEvidence = ctx.evidence.all().filter((record) => record.label.startsWith('reference main '));
  assert.equal(referenceEvidence.length, 12);
  assert.ok(referenceEvidence.every((record) => !record.label.includes('control')));
  assert.equal(outcome.metrics['reference_configured'], 1);
  assert.equal(outcome.metrics['reference_main'], '12/12');
  assert.equal(outcome.metrics['reference_delta'], 0);
  assert.equal(outcome.metrics['reference_systematic'], 0);
});

test('quality reference: blank, starved, and failed reference answers are excluded from the paired denominator', async () => {
  const badIds = new Set(mains().slice(0, 3).map((question) => question.id));
  const { client } = scriptedQuality(rightAnswer);
  let referenceIndex = 0;
  const { client: referenceClient } = scriptedQuality((question) => {
    if (!badIds.has(question.id)) return rightAnswer(question);
    const kind = referenceIndex % 3;
    referenceIndex += 1;
    if (kind === 0) return okResult('');
    if (kind === 1) return starvedResult('');
    return failedResult();
  });
  const outcome = await probeQuality(qualityCtx(client, referenceClient));

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.metrics['reference_main'], '9/9');
  assert.equal(outcome.metrics['reference_delta'], 0);
  assert.equal(outcome.metrics['reference_systematic'], 0);
  assert.ok(outcome.findings.some((finding) => finding.level === 'info' && /从配对分母剔除/.test(finding.message)));
});

test('quality reference: starved answer containing the correct text stays paired while empty starved stays excluded', async () => {
  const starvedHit = mains()[0] as Question;
  const starvedEmpty = mains()[1] as Question;
  const { client } = scriptedQuality(rightAnswer);
  const { client: referenceClient } = scriptedQuality((question) => {
    if (question.id === starvedHit.id) return starvedResult(String(question.answer));
    if (question.id === starvedEmpty.id) return starvedResult('');
    return rightAnswer(question);
  });
  const outcome = await probeQuality(qualityCtx(client, referenceClient));

  assert.equal(outcome.metrics['reference_main'], '11/11');
  assert.equal(outcome.metrics['reference_delta'], 0);
  assert.ok(
    outcome.findings.some((finding) => finding.level === 'info' && /参考端点 1 题无有效首答/.test(finding.message)),
    JSON.stringify(outcome.findings),
  );
});

test('quality reference: one-question difference is info only and does not cap the score', async () => {
  const target = mains()[0] as Question;
  const { client } = scriptedQuality((question) => (question.id === target.id ? wrongAnswer(question) : rightAnswer(question)));
  const { client: referenceClient } = scriptedQuality(rightAnswer);
  const outcome = await probeQuality(qualityCtx(client, referenceClient));

  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.score, 92);
  assert.equal(outcome.metrics['reference_main'], '12/12');
  assert.equal(outcome.metrics['reference_delta'], -1);
  assert.equal(outcome.metrics['reference_systematic'], 0);
  assert.ok(outcome.findings.some((finding) => finding.level === 'info' && /单题差异仅披露/.test(finding.message)));
});

test('quality reference: systematic 25% deficit caps a warn result at 70', async () => {
  const wrongIds = new Set(mains().slice(0, 3).map((question) => question.id));
  const { client } = scriptedQuality((question) =>
    wrongIds.has(question.id) ? wrongAnswer(question) : rightAnswer(question),
  );
  const { client: referenceClient } = scriptedQuality(rightAnswer);
  const outcome = await probeQuality(qualityCtx(client, referenceClient));

  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.score, 70);
  assert.equal(outcome.metrics['reference_main'], '12/12');
  assert.equal(outcome.metrics['reference_delta'], -3);
  assert.equal(outcome.metrics['reference_systematic'], 1);
  // 3/3 单边差分达到数量门槛，McNemar 精确检验 p=0.125 仍在 warn 判据（p<=0.15）内
  assert.equal(outcome.metrics['reference_discordant'], 3);
  assert.equal(outcome.metrics['reference_ref_better'], 3);
  assert.equal(outcome.metrics['reference_mcnemar_p'], 0.125);
  assert.ok(outcome.findings.some((finding) => finding.level === 'warn' && /系统性质量差分/.test(finding.message)));
  assert.ok(outcome.findings.some((finding) => finding.level === 'warn' && /McNemar 精确检验 p=0\.1250/.test(finding.message)));
});

test('quality reference: high reference accuracy versus low main accuracy caps at fail ≤45（rescued 42 不被抬分）', async () => {
  const wrongIds = new Set(mains().slice(0, 7).map((question) => question.id));
  const recoveredIds = new Set([...wrongIds].slice(0, 4));
  const { client } = scriptedQuality((question, request) => {
    if (!wrongIds.has(question.id)) return rightAnswer(question);
    if (request.temperature === 0.7 && recoveredIds.has(question.id)) return rightAnswer(question);
    return wrongAnswer(question);
  });
  const { client: referenceClient } = scriptedQuality(rightAnswer);
  const outcome = await probeQuality(qualityCtx(client, referenceClient));

  assert.equal(outcome.level, 'fail');
  // 首答 5/12 的 rescued warn 本身是 42；参考系统性 fail 封顶 45 只做 min，不得把 42 抬到 45。
  assert.equal(outcome.score, 42);
  assert.ok(outcome.score !== null && outcome.score <= 45);
  assert.equal(outcome.metrics['main'], '5/12');
  assert.equal(outcome.metrics['reference_main'], '12/12');
  assert.equal(outcome.metrics['reference_delta'], -7);
  assert.equal(outcome.metrics['reference_systematic'], 1);
});

test('quality reference: control failure still returns the reference differential metrics', async () => {
  const control = generateQuestions(createRng(SEED)).find((question) => question.control) as Question;
  const { client } = scriptedQuality((question) => (question.id === control.id ? failedResult() : rightAnswer(question)));
  const { client: referenceClient } = scriptedQuality(rightAnswer);
  const outcome = await probeQuality(qualityCtx(client, referenceClient));

  assert.equal(outcome.status, 'insufficient');
  assert.equal(outcome.score, null);
  assert.equal(outcome.metrics['reference_configured'], 1);
  assert.equal(outcome.metrics['reference_main'], '12/12');
  assert.equal(outcome.metrics['reference_delta'], 0);
});

// ---------- 多轮题集（--quality-samples / --deep 默认 3 轮）与 McNemar 显著性门控 ----------

/**
 * 多轮脚本化 stub：与 probeQuality 相同的方式逐轮生成题集（同一 rng 起点顺序一致），
 * 按 prompt 路由请求；prompt → 题面映射覆盖 5 轮，足够覆盖任何 [1,5] 轮配置。
 */
function scriptedQualityRounds(script: (q: Question, req: ChatRequest) => ChatResult): {
  client: OpenAIClient;
  requests: ChatRequest[];
} {
  const rng = createRng(SEED);
  const byPrompt = new Map<string, Question>();
  for (let round = 0; round < 5; round += 1) {
    for (const q of generateQuestions(rng)) byPrompt.set(q.prompt, q);
  }
  const requests: ChatRequest[] = [];
  const client: OpenAIClient = {
    baseUrl: 'http://127.0.0.1:0/v1',
    async chat(req: ChatRequest): Promise<ChatResult> {
      requests.push(req);
      const prompt = String(req.messages[0]?.content ?? '');
      const q = byPrompt.get(prompt);
      if (!q) throw new Error(`stub client: unknown prompt ${prompt.slice(0, 30)}`);
      return script(q, req);
    },
  };
  return { client, requests };
}

test('quality multi-round: qualitySamples=3 aggregates 45 requests into 36 main + 9 controls', async () => {
  const { client, requests } = scriptedQualityRounds(rightAnswer);
  const ctx = qualityCtx(client);
  ctx.cfg.qualitySamples = 3;
  const outcome = await probeQuality(ctx);

  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.score, 100);
  assert.equal(requests.length, 45, `3 轮 × 15 题，实际 ${requests.length}`);
  assert.equal(outcome.metrics['main'], '36/36');
  assert.equal(outcome.metrics['main_recovered'], '36/36');
  assert.equal(outcome.metrics['controls'], '9/9');
  assert.equal(outcome.metrics['quality_samples'], 3);
  assert.equal(outcome.metrics['main_total'], 36);
  assert.equal(outcome.metrics['metric_version'], 'pass1');
  // 36/36 全对：CI 宽约 0.096 ≤0.10 但有效样本 <45 → 证据强度 medium
  assert.equal(outcome.metrics['evidence_strength'], 'medium');
  // findings 中错误题标识应带轮次前缀（本测试全对，检查复算说明里的轮数披露）
  assert.ok(outcome.findings.some((finding) => finding.level === 'info' && /共 3 轮 36 主问题 \+ 9 控制题/.test(finding.message)));
});

test('quality multi-round: --deep defaults to 3 rounds and explicit qualitySamples overrides deep', async () => {
  const deep = qualityCtx(scriptedQualityRounds(rightAnswer).client);
  deep.cfg.deep = true;
  const deepOutcome = await probeQuality(deep);
  assert.equal(deepOutcome.metrics['quality_samples'], 3);
  assert.equal((deepOutcome.metrics['main'] as string).split('/')[1], '36');

  const explicit = qualityCtx(scriptedQualityRounds(rightAnswer).client);
  explicit.cfg.deep = true;
  explicit.cfg.qualitySamples = 1;
  const explicitOutcome = await probeQuality(explicit);
  assert.equal(explicitOutcome.metrics['quality_samples'], 1);
  assert.equal((explicitOutcome.metrics['main'] as string).split('/')[1], '12');
});

test('quality multi-round: the same question id wrong in every round aggregates across rounds', async () => {
  // 'bigmul' 每轮出现一次（题面不同）：3 轮都首答错且复采样仍错 → 36 题主分母中聚合 3 错
  const { client } = scriptedQualityRounds((q, req) => {
    if (q.id === 'bigmul') return wrongAnswer(q);
    return rightAnswer(q);
  });
  const ctx = qualityCtx(client);
  ctx.cfg.qualitySamples = 3;
  const outcome = await probeQuality(ctx);

  assert.equal(outcome.metrics['main'], '33/36');
  assert.equal(outcome.metrics['retried'], 3);
  assert.equal(outcome.metrics['recovered'], undefined, '无复采样恢复时不应有 recovered 计数');
  // pass@1 33/36 = 0.9167 ≥ 0.9 → pass 92（多轮聚合不改判定阈值）
  assert.equal(outcome.level, 'pass');
  assert.equal(outcome.score, 92);
  // 错题披露必须带轮次前缀，才能区分同 id 的不同轮题面
  assert.ok(
    outcome.findings.some((finding) => finding.level === 'warn' && /题 r2\/bigmul 答错/.test(finding.message)),
    JSON.stringify(outcome.findings),
  );
});

test('quality reference: multi-round pairing compares every main sample, not just round 1', async () => {
  const { client } = scriptedQualityRounds(rightAnswer);
  const { client: referenceClient, requests: referenceRequests } = scriptedQualityRounds(rightAnswer);
  const ctx = qualityCtx(client, referenceClient);
  ctx.cfg.qualitySamples = 3;
  const outcome = await probeQuality(ctx);

  assert.equal(outcome.metrics['reference_configured'], 1);
  assert.equal(outcome.metrics['reference_main'], '36/36');
  assert.equal(outcome.metrics['reference_delta'], 0);
  assert.equal(outcome.metrics['reference_systematic'], 0);
  assert.equal(outcome.metrics['reference_discordant'], 0);
  assert.equal(outcome.metrics['reference_mcnemar_p'], 1);
  assert.equal(referenceRequests.length, 36, '参考端点应逐样本配对全部 36 道主题');
});

test('quality reference: reverse mismatches raise the McNemar p-value and block the systematic verdict', async () => {
  // 主端点首答错 4 题（参考全对）+ 参考错 1 题（主端点对）：deficit=3、相对差距 3/11≈27% 达数量门槛，
  // 但配对分歧 5 题中含 1 题反向 → McNemar p=0.1875 > 0.15，不升级系统性差分（小样本 + 反向分歧不定罪）。
  const mainWrong = new Set(mains().slice(0, 4).map((q) => q.id));
  const refWrong = mains()[6]?.id as string;
  assert.ok(!mainWrong.has(refWrong));
  const { client } = scriptedQuality((q) => (mainWrong.has(q.id) ? wrongAnswer(q) : rightAnswer(q)));
  const { client: referenceClient } = scriptedQuality((q) => (q.id === refWrong ? wrongAnswer(q) : rightAnswer(q)));
  const outcome = await probeQuality(qualityCtx(client, referenceClient));

  assert.equal(outcome.metrics['main'], '8/12');
  assert.equal(outcome.metrics['reference_main'], '11/12');
  assert.equal(outcome.metrics['reference_delta'], -3);
  assert.equal(outcome.metrics['reference_discordant'], 5);
  assert.equal(outcome.metrics['reference_main_better'], 1);
  assert.equal(outcome.metrics['reference_ref_better'], 4);
  assert.equal(outcome.metrics['reference_mcnemar_p'], 0.1875);
  assert.equal(outcome.metrics['reference_systematic'], 0);
  assert.equal(outcome.level, 'warn');
  assert.equal(outcome.score, 67, '未被参考差分封顶（66.67 四舍五入）');
  assert.ok(!outcome.findings.some((finding) => /系统性质量差分/.test(finding.message)));
});
