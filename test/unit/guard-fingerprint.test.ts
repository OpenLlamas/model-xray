import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  evaluateFamilyDrift,
  FingerprintMonitor,
  MAX_TRACKED_MODELS,
  MAX_TRACKED_MODEL_LENGTH,
  StatFingerprintMonitor,
} from '../../src/guard/fingerprint.js';
import { runGuard } from '../../src/guard/cli.js';
import { JournalWriter, type JournalEntry } from '../../src/guard/journal.js';
import type { ProbeOutcome } from '../../src/types.js';

test('evaluateFamilyDrift：完全不相交才 warn，空自述不产生漂移结论', () => {
  const first = evaluateFamilyDrift(null, ['openai', 'anthropic']);
  assert.equal(first.drift, 'none');
  assert.deepEqual(first.previousFamilies, []);
  assert.match(first.message, /模型族指纹一致/);

  const overlap = evaluateFamilyDrift(new Set(['openai', 'anthropic']), ['anthropic', 'qwen']);
  assert.equal(overlap.drift, 'none');
  assert.deepEqual(overlap.previousFamilies, ['anthropic', 'openai']);

  const disjoint = evaluateFamilyDrift(new Set(['openai']), ['qwen', 'anthropic']);
  assert.equal(disjoint.drift, 'warn');
  assert.deepEqual(disjoint.previousFamilies, ['openai']);
  assert.match(disjoint.message, /模型族指纹漂移/);
  assert.match(disjoint.message, /anthropic\/qwen/);

  const empty = evaluateFamilyDrift(new Set(['openai']), []);
  assert.equal(empty.drift, 'none');
  assert.match(empty.message, /无有效自述/);

  const emptyPrevious = evaluateFamilyDrift(new Set(), ['qwen']);
  assert.equal(emptyPrevious.drift, 'none');
});

test('StatFingerprintMonitor：无观测模型不发请求；按最多模型与参考模型逐项落 journal 并按级别告警', async () => {
  const entries: JournalEntry[] = [];
  const alerts: Array<{ level: string; message: string }> = [];
  const summaries: string[] = [];
  const seen: Array<{ model: string; referenceModel: string; samples: number; fingerprint: boolean; refUrl: string }> = [];
  let nextOutcome: ProbeOutcome = {
    id: 'fingerprint',
    status: 'ok',
    score: 40,
    level: 'fail',
    headline: '疑似混合路由',
    findings: [],
    metrics: { fp_verdict: 'mixed_routing', fp_samples_main: 20 },
  };
  const monitor = new StatFingerprintMonitor({
    baseUrl: 'https://main.example.com/v1',
    apiKey: 'main-key',
    referenceBaseUrl: 'https://ref.example.com/v1',
    referenceApiKey: 'ref-key',
    intervalMs: 60000,
    samples: 20,
    journal: { append: (entry: JournalEntry) => entries.push(entry) },
    probe: async (ctx) => {
      seen.push({
        model: ctx.cfg.model,
        referenceModel: ctx.referenceModel ?? '',
        samples: ctx.cfg.fingerprintSamples ?? 0,
        fingerprint: ctx.cfg.fingerprint === true,
        refUrl: ctx.cfg.referenceBaseUrl ?? '',
      });
      return nextOutcome;
    },
    onAlert: (level, message) => alerts.push({ level, message }),
    onSummary: (line) => summaries.push(line),
  });

  await monitor.tick();
  assert.equal(seen.length, 0);
  assert.equal(entries.length, 0);

  monitor.noteModel('model-b');
  monitor.noteModel('model-a');
  monitor.noteModel('model-b');
  await monitor.tick();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], {
    model: 'model-b',
    referenceModel: 'model-b',
    samples: 20,
    fingerprint: true,
    refUrl: 'https://ref.example.com/v1',
  });
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.ok(entry !== undefined && entry.type === 'stat_fingerprint');
  assert.equal(entry.model, 'model-b');
  assert.equal(entry.referenceModel, 'model-b');
  assert.equal(entry.status, 'ok');
  assert.equal(entry.level, 'fail');
  assert.equal(entry.score, 40);
  assert.equal(entry.verdict, 'mixed_routing');
  assert.equal(entry.message, '疑似混合路由');
  assert.equal(entry.metrics['fp_samples_main'], 20);
  assert.equal(alerts[0]?.level, 'error');
  assert.match(alerts[0]?.message ?? '', /统计指纹审计.*疑似混合路由/);
  assert.equal(summaries.length, 0);

  nextOutcome = { ...nextOutcome, level: 'warn', score: 65, headline: '证据不足', metrics: { fp_verdict: 'inconclusive' } };
  await monitor.tick();
  assert.equal(alerts[1]?.level, 'warn');
  assert.equal(entries[1]?.type, 'stat_fingerprint');

  nextOutcome = { ...nextOutcome, level: 'pass', score: 100, headline: '分布一致', metrics: { fp_verdict: 'match' } };
  await monitor.tick();
  assert.equal(summaries.length, 1);
  assert.match(summaries[0] ?? '', /统计指纹审计.*分布一致/);
  await monitor.stop();
});

test('StatFingerprintMonitor：显式 referenceModel 覆盖默认同模型名', async () => {
  let captured: { model: string; referenceModel: string } | null = null;
  const monitor = new StatFingerprintMonitor({
    baseUrl: 'https://main.example.com/v1',
    apiKey: 'main-key',
    referenceBaseUrl: 'https://ref.example.com/v1',
    referenceApiKey: 'ref-key',
    referenceModel: 'model-alias',
    intervalMs: 60000,
    journal: { append: () => undefined },
    probe: async (ctx) => {
      captured = { model: ctx.cfg.model, referenceModel: ctx.referenceModel ?? '' };
      return {
        id: 'fingerprint',
        status: 'ok',
        score: 100,
        level: 'pass',
        headline: '分布一致',
        findings: [],
        metrics: { fp_verdict: 'match' },
      };
    },
  });
  monitor.noteModel('model-a');
  await monitor.tick();
  assert.deepEqual(captured, { model: 'model-a', referenceModel: 'model-alias' });
  await monitor.stop();
});

async function runGuardCapture(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ code: number; stderr: string; stdout: string }> {
  const savedErr = console.error;
  const savedLog = console.log;
  const savedEnv = new Map<string, string | undefined>();
  const keys = ['MODEL_XRAY_KEY', 'MODEL_XRAY_REFERENCE_KEY'];
  for (const key of keys) {
    savedEnv.set(key, process.env[key]);
    const value = env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const errLines: string[] = [];
  const outLines: string[] = [];
  console.error = (...parts: unknown[]) => {
    errLines.push(parts.map((part) => String(part)).join(' '));
  };
  console.log = (...parts: unknown[]) => {
    outLines.push(parts.map((part) => String(part)).join(' '));
  };
  try {
    const code = await runGuard(args);
    return { code, stderr: errLines.join('\n'), stdout: outLines.join('\n') };
  } finally {
    console.error = savedErr;
    console.log = savedLog;
    for (const key of keys) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const BASE_GUARD_ARGS = ['--base-url', 'https://relay.example.com/v1', '--out', 'reports/guard-test-unused'];

test('guard CLI：--base-url 首尾空白先 trim（纯空白按缺少参数 exit 2，不落到非法 URL）', async () => {
  const result = await runGuardCapture(['--base-url', '   ', '--out', 'reports/guard-test-unused'], {
    MODEL_XRAY_KEY: 'sk-main-secret',
  });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /缺少必填参数 --base-url/);
  assert.ok(!result.stderr.includes('sk-main-secret'), '错误输出不得回显 key');
});

test('guard CLI：统计指纹参数校验——缺参考 URL / 缺参考 key / 不成组 / 越界，均 exit 2 且不回显 key', async () => {
  const bothKeys = { MODEL_XRAY_KEY: 'sk-main-secret', MODEL_XRAY_REFERENCE_KEY: 'sk-ref-secret' };

  const missingUrl = await runGuardCapture(
    [...BASE_GUARD_ARGS, '--stat-fingerprint-minutes', '60'],
    bothKeys,
  );
  assert.equal(missingUrl.code, 2);
  assert.match(missingUrl.stderr, /--reference-base-url/);
  assert.match(missingUrl.stderr, /示例/);

  const missingRefKey = await runGuardCapture(
    [...BASE_GUARD_ARGS, '--stat-fingerprint-minutes', '60', '--reference-base-url', 'https://api.openai.com/v1'],
    { MODEL_XRAY_KEY: 'sk-main-secret' },
  );
  assert.equal(missingRefKey.code, 2);
  assert.match(missingRefKey.stderr, /MODEL_XRAY_REFERENCE_KEY/);
  assert.ok(!missingRefKey.stderr.includes('sk-main-secret'), '错误输出不得回显任何 key');

  const orphanSamples = await runGuardCapture([...BASE_GUARD_ARGS, '--stat-fingerprint-samples', '64'], bothKeys);
  assert.equal(orphanSamples.code, 2);
  assert.match(orphanSamples.stderr, /--stat-fingerprint-minutes>0/);
  assert.match(orphanSamples.stderr, /示例/);

  const orphanReference = await runGuardCapture(
    [...BASE_GUARD_ARGS, '--reference-base-url', 'https://api.openai.com/v1'],
    bothKeys,
  );
  assert.equal(orphanReference.code, 2);
  assert.match(orphanReference.stderr, /--reference-base-url/);

  const outOfRange = await runGuardCapture(
    [
      ...BASE_GUARD_ARGS,
      '--stat-fingerprint-minutes',
      '60',
      '--stat-fingerprint-samples',
      '19',
      '--reference-base-url',
      'https://api.openai.com/v1',
    ],
    bothKeys,
  );
  assert.equal(outOfRange.code, 2);
  assert.match(outOfRange.stderr, /stat-fingerprint-samples/);
  assert.match(outOfRange.stderr, /20/);

  const badProtocol = await runGuardCapture(
    [...BASE_GUARD_ARGS, '--stat-fingerprint-minutes', '60', '--reference-base-url', 'ftp://api.openai.com/v1'],
    bothKeys,
  );
  assert.equal(badProtocol.code, 2);
  assert.match(badProtocol.stderr, /http\/https/);

  const badQuery = await runGuardCapture(
    [...BASE_GUARD_ARGS, '--stat-fingerprint-minutes', '60', '--reference-base-url', 'https://api.openai.com/v1?key=x'],
    bothKeys,
  );
  assert.equal(badQuery.code, 2);
  assert.match(badQuery.stderr, /query/);
  assert.ok(!badQuery.stderr.includes('key=x'), '错误输出不应回显 query 凭证');

  for (const badRefUrl of [
    'https://api.openai.com/v1?',
    'https://api.openai.com/v1#',
    'https://api.openai.com/v1#frag',
  ]) {
    const result = await runGuardCapture(
      [...BASE_GUARD_ARGS, '--stat-fingerprint-minutes', '60', '--reference-base-url', badRefUrl],
      bothKeys,
    );
    assert.equal(result.code, 2, `${badRefUrl}\n${result.stderr}`);
    assert.match(result.stderr, /不得携带 query 或 fragment/);
  }

  for (const badRefUrl of [
    'https://user:pass@api.openai.com/v1',
    'https://@api.openai.com/v1',
    'https://:@api.openai.com/v1',
  ]) {
    const result = await runGuardCapture(
      [...BASE_GUARD_ARGS, '--stat-fingerprint-minutes', '60', '--reference-base-url', badRefUrl],
      bothKeys,
    );
    assert.equal(result.code, 2, `${badRefUrl}\n${result.stderr}`);
    assert.match(result.stderr, /不得携带 userinfo/);
    assert.ok(!result.stderr.includes('user:pass'), `错误输出不得回显 userinfo：${result.stderr}`);
  }

  const blankRefModel = await runGuardCapture(
    [
      ...BASE_GUARD_ARGS,
      '--stat-fingerprint-minutes',
      '60',
      '--reference-base-url',
      'https://api.openai.com/v1',
      '--reference-model',
      '   ',
    ],
    bothKeys,
  );
  assert.equal(blankRefModel.code, 2);
  assert.match(blankRefModel.stderr, /--reference-model/);
});

test('guard CLI：--help 区分身份族复核（自述）与专业统计指纹审计（分布）', async () => {
  const help = await runGuardCapture(['--help'], {});
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--fingerprint-minutes/);
  assert.match(help.stdout, /身份族指纹复核/);
  assert.match(help.stdout, /--stat-fingerprint-minutes/);
  assert.match(help.stdout, /专业统计指纹审计/);
  assert.match(help.stdout, /MODEL_XRAY_REFERENCE_KEY/);
  assert.ok(!help.stdout.includes('--reference-api-key <'), 'help 不得提供参考 key 命令行旗标');
});

test('StatFingerprintMonitor：关闭 HTTP 重试——真实 503 端点的物理请求数等于逻辑请求数（不超 2*N+12）', async () => {
  let physical = 0;
  const server = createServer((_req, res) => {
    physical += 1;
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'system cpu overloaded' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock server 未监听端口');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  const samples = 20;
  let logical = 0;
  let unexpected = 0;
  const monitor = new StatFingerprintMonitor({
    baseUrl,
    apiKey: 'main-key',
    referenceBaseUrl: baseUrl,
    referenceApiKey: 'ref-key',
    intervalMs: 60000,
    samples,
    timeoutMs: 5000,
    journal: { append: () => undefined },
    probe: async (ctx) => {
      const reference = ctx.referenceClient;
      if (reference === null || reference === undefined) throw new Error('guard 必须注入参考客户端');
      const call = async (client: typeof ctx.client, logprobs: boolean, index: number): Promise<void> => {
        const result = await client.chat({
          model: ctx.cfg.model,
          messages: [{ role: 'user', content: `${logprobs ? 'logprob' : 'random'} ${index}` }],
          temperature: logprobs ? 0 : 1,
          ...(logprobs ? { logprobs: true, top_logprobs: 5 } : {}),
        });
        logical += 1;
        if (result.ok || result.status !== 503 || result.attempts !== 1) unexpected += 1;
      };
      for (let i = 0; i < samples; i += 1) {
        await call(ctx.client, false, i);
        await call(reference, false, i);
      }
      for (let i = 0; i < 6; i += 1) {
        await call(ctx.client, true, i);
        await call(reference, true, i);
      }
      return {
        id: 'fingerprint',
        status: 'insufficient',
        score: null,
        level: 'unknown',
        headline: 'stub',
        findings: [],
        metrics: { fp_verdict: 'insufficient' },
      } satisfies ProbeOutcome;
    },
  });

  try {
    monitor.noteModel('model-a');
    await monitor.tick();
    await monitor.stop();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  assert.equal(logical, 2 * samples + 12, '逻辑请求数应等于 2*N+12');
  assert.equal(unexpected, 0, '每次调用应只发一次物理请求并如实返回 503');
  assert.equal(physical, logical, `物理请求数必须等于逻辑请求数（无重试放大）：physical=${physical} logical=${logical}`);
  assert.ok(physical <= 2 * samples + 12, `物理请求数不得超过公开上界：${physical}`);
});

test('StatFingerprintMonitor：onAlert/onSummary 抛错被隔离，不产生未处理 rejection 也不中断 tick', async () => {
  const alerts: string[] = [];
  const summaries: string[] = [];
  let nextLevel: 'fail' | 'pass' = 'fail';
  const monitor = new StatFingerprintMonitor({
    baseUrl: 'https://main.example.com/v1',
    apiKey: 'main-key',
    referenceBaseUrl: 'https://ref.example.com/v1',
    referenceApiKey: 'ref-key',
    intervalMs: 10,
    journal: { append: () => undefined },
    probe: async () => ({
      id: 'fingerprint',
      status: 'ok',
      score: nextLevel === 'fail' ? 30 : 100,
      level: nextLevel,
      headline: nextLevel === 'fail' ? '换权重' : '一致',
      findings: [],
      metrics: { fp_verdict: nextLevel === 'fail' ? 'mismatch' : 'match' },
    }),
    onAlert: (_level, message) => {
      alerts.push(message);
      throw new Error('consumer alert boom');
    },
    onSummary: (line) => {
      summaries.push(line);
      throw new Error('consumer summary boom');
    },
  });

  monitor.noteModel('model-a');
  // fail 分支直接调 tick() 也不应因 onAlert 抛错而 reject
  await monitor.tick();
  assert.equal(alerts.length, 1);
  // pass 分支 onSummary 抛错同样被隔离
  nextLevel = 'pass';
  await monitor.tick();
  assert.equal(summaries.length, 1);

  // start() 周期回调：probe 抛错触发 onAlert，而 onAlert 再抛错也不得形成未处理 rejection 击穿测试进程
  let probeBoomCalls = 0;
  const throwingMonitor = new StatFingerprintMonitor({
    baseUrl: 'https://main.example.com/v1',
    apiKey: 'main-key',
    referenceBaseUrl: 'https://ref.example.com/v1',
    referenceApiKey: 'ref-key',
    intervalMs: 10,
    journal: { append: () => undefined },
    probe: async () => {
      probeBoomCalls += 1;
      throw new Error('probe boom');
    },
    onAlert: (_level, message) => {
      alerts.push(message);
      throw new Error('alert inside catch boom');
    },
  });
  throwingMonitor.noteModel('model-a');
  throwingMonitor.start();
  await new Promise<void>((resolve) => setTimeout(resolve, 80));
  await throwingMonitor.stop();
  assert.ok(probeBoomCalls >= 1, '定时器应至少触发一次 probe');
  assert.ok(alerts.some((message) => message.includes('统计指纹审计异常') && message.includes('probe boom')));
  await monitor.stop();
});

test('StatFingerprintMonitor：modelCounts 过滤空白/超长模型名并限制容量，高频模型不被刷屏稀释', async () => {
  const seenModels: string[] = [];
  const monitor = new StatFingerprintMonitor({
    baseUrl: 'https://main.example.com/v1',
    apiKey: 'main-key',
    referenceBaseUrl: 'https://ref.example.com/v1',
    referenceApiKey: 'ref-key',
    intervalMs: 60000,
    journal: { append: () => undefined },
    probe: async (ctx) => {
      seenModels.push(ctx.cfg.model);
      return {
        id: 'fingerprint',
        status: 'ok',
        score: 100,
        level: 'pass',
        headline: 'ok',
        findings: [],
        metrics: { fp_verdict: 'match' },
      };
    },
  });

  monitor.noteModel('');
  monitor.noteModel('   ');
  monitor.noteModel('x'.repeat(MAX_TRACKED_MODEL_LENGTH + 1));
  await monitor.tick();
  assert.deepEqual(seenModels, [], '空白或超长模型名不应进入审计目标');

  // 先建立高频主模型，再灌入远超容量上限的一次性模型名
  for (let i = 0; i < 500; i += 1) monitor.noteModel('model-popular');
  for (let i = 0; i < MAX_TRACKED_MODELS * 3; i += 1) monitor.noteModel(`flood-${i}`);
  await monitor.tick();
  assert.deepEqual(seenModels, ['model-popular']);
  const counts = (monitor as unknown as { modelCounts: Map<string, number> }).modelCounts;
  assert.ok(counts.size <= MAX_TRACKED_MODELS, `modelCounts 不得超过容量上限 ${MAX_TRACKED_MODELS}，实得 ${counts.size}`);
  assert.ok(counts.has('model-popular'));
  await monitor.stop();
});

test('StatFingerprintMonitor：早停/失败但 level=pass 时 message 与摘要追加纯计数样本披露，不落上游错误体', async () => {
  const entries: JournalEntry[] = [];
  const summaries: string[] = [];
  const marker = 'SECRET_UPSTREAM_ERROR_BODY_MARKER_7c2';
  const monitor = new StatFingerprintMonitor({
    baseUrl: 'https://main.example.com/v1',
    apiKey: 'main-key',
    referenceBaseUrl: 'https://ref.example.com/v1',
    referenceApiKey: 'ref-key',
    intervalMs: 60000,
    journal: { append: (entry) => entries.push(entry) },
    onSummary: (line) => summaries.push(line),
    probe: async () => ({
      id: 'fingerprint',
      status: 'ok',
      score: 100,
      level: 'pass',
      headline: '随机数分布与参考端点一致',
      findings: [
        {
          level: 'info',
          message: `内部详情含上游错误体 ${marker}，不应原样进 guard journal`,
          evidenceIds: ['ev-1'],
        },
      ],
      metrics: {
        fp_verdict: 'match',
        fp_sample_early_stopped: 1,
        http_failed_main: 16,
        http_failed_reference: 16,
        starved_main: 2,
        starved_reference: 0,
      },
    }),
  });
  monitor.noteModel('model-a');
  await monitor.tick();
  await monitor.stop();

  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.ok(entry !== undefined && entry.type === 'stat_fingerprint');
  assert.equal(entry.status, 'ok');
  assert.equal(entry.level, 'pass');
  assert.match(entry.message, /^随机数分布与参考端点一致（样本披露：已提前停止派发、HTTP\/请求失败主\/参 16\/16 条、推理截断主\/参 2\/0 条）$/);
  assert.ok(summaries[0]?.includes('HTTP/请求失败主/参 16/16 条'), `摘要亦应披露失败计数：${summaries[0]}`);
  assert.ok(!JSON.stringify(entry).includes(marker), 'journal 不得包含探针 findings 中的上游错误体文本');
});

test('StatFingerprintMonitor：真实 probe + client 下 400 temperature 拒绝触发去参重发，保留污染识别且物理请求不超 4*N+24、不含上游错误体', async () => {
  const marker = 'UPSTREAM_400_BODY_SHOULD_NOT_LEAK_55aa';
  let mainPhysical = 0;
  let refPhysical = 0;
  const server = createServer((req, res) => {
    const isRef = (req.headers.authorization ?? '') === 'Bearer ref-key';
    if (isRef) refPhysical += 1;
    else mainPhysical += 1;
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      const parsed = JSON.parse(body) as { temperature?: unknown; logprobs?: boolean; messages?: Array<{ content: string }> };
      if (parsed.temperature !== undefined) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `temperature is not supported for this model (${marker})` } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      // 不带 logprobs 字段：首题 logprob 即诚实判不支持并提前退出，不产生后续 10 次请求
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '42' }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock server 未监听端口');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  const samples = 20;
  const entries: JournalEntry[] = [];
  const monitor = new StatFingerprintMonitor({
    baseUrl,
    apiKey: 'main-key',
    referenceBaseUrl: baseUrl,
    referenceApiKey: 'ref-key',
    intervalMs: 60000,
    samples,
    timeoutMs: 5000,
    journal: { append: (entry) => entries.push(entry) },
    // 不注入 probe：跑真实 probeFingerprint + 真实 OpenAIClient
  });

  try {
    monitor.noteModel('gpt-4o');
    await monitor.tick();
    await monitor.stop();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const totalPhysical = mainPhysical + refPhysical;
  assert.ok(
    totalPhysical > 2 * samples + 12 || totalPhysical === 4 * samples + 4,
    `temperature 全被拒时应显著超出未回退口径以验证场景成立：main=${mainPhysical} ref=${refPhysical} total=${totalPhysical}`,
  );
  assert.ok(mainPhysical <= 2 * (samples + 1), `主端物理请求应 ≤ 2*(N+1)：实得 ${mainPhysical}`);
  assert.ok(totalPhysical <= 4 * samples + 24, `总物理请求不得超过 4*N+24=${4 * samples + 24}：实得 ${totalPhysical}`);
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.ok(entry !== undefined && entry.type === 'stat_fingerprint');
  assert.equal(entry.metrics['fp_temp_dropped_main'], samples, '主端去参重发次数应被探针如实计数');
  assert.equal(entry.metrics['fp_temp_dropped_reference'], samples, '参考端去参重发次数应被探针如实计数');
  assert.match(entry.message, new RegExp(`temperature 被剥除主/参 ${samples}/${samples} 条`));
  assert.ok(!JSON.stringify(entry).includes(marker), '400 上游错误体内容绝不得进入 guard journal');
});

test('guard CLI：SIGTERM 触发优雅退出后清理信号/stdin 监听、pause stdin 并关闭本地端口（进程内可重复调用）', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'mx-guard-shutdown-'));
  const before = {
    sigint: process.listenerCount('SIGINT'),
    sigterm: process.listenerCount('SIGTERM'),
    stdinEnd: process.stdin.listenerCount('end'),
    exitCode: process.exitCode,
  };
  const savedKey = process.env['MODEL_XRAY_KEY'];
  process.env['MODEL_XRAY_KEY'] = 'sk-guard-shutdown-test';
  try {
    // 先占位拿一个空闲端口再释放
    const probeServer = createServer();
    await new Promise<void>((resolve) => probeServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = probeServer.address();
    if (addr === null || typeof addr === 'string') throw new Error('无法分配空闲端口');
    const port = addr.port;
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));

    const runPromise = runGuard([
      '--base-url',
      'https://relay.example.com/v1',
      '--port',
      String(port),
      '--out',
      outDir,
      '--reconcile-minutes',
      '0',
    ]);

    // 轮询本地 guard 端口直至就绪（本地 401 鉴权拒绝，零上游外发）
    let ready = false;
    for (let i = 0; i < 100; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/v1/models`);
        await res.arrayBuffer();
        if (res.status === 401) {
          ready = true;
          break;
        }
      } catch {
        // 尚未监听完成
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(ready, true, 'guard 应在 2s 内开始监听本地端口');
    assert.equal(process.stdin.listenerCount('end') > before.stdinEnd, true, '运行期应挂载 stdin end 监听');

    process.emit('SIGTERM');
    const code = await Promise.race([
      runPromise,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('runGuard 在 SIGTERM 后 5s 内未退出')), 5000),
      ),
    ]);
    assert.equal(code, 0);
    assert.equal(process.exitCode, before.exitCode, '正常退出不应改写宿主 process.exitCode');
    assert.equal(process.listenerCount('SIGINT'), before.sigint, '退出后 SIGINT 监听数应还原');
    assert.equal(process.listenerCount('SIGTERM'), before.sigterm, '退出后 SIGTERM 监听数应还原');
    assert.equal(process.stdin.listenerCount('end'), before.stdinEnd, '退出后 stdin end 监听数应还原');
    assert.notEqual(process.stdin.readableFlowing, true, 'SIGTERM 退出后 stdin 应已 pause，不得保持事件循环');

    // 本地端口已关闭：再次连接应失败
    await assert.rejects(fetch(`http://127.0.0.1:${port}/v1/models`));
    assert.ok(readdirSync(outDir).some((name) => name.startsWith('guard-')), 'journal 文件应已生成');
  } finally {
    if (savedKey === undefined) delete process.env['MODEL_XRAY_KEY'];
    else process.env['MODEL_XRAY_KEY'] = savedKey;
    process.exitCode = before.exitCode;
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('周期指纹监控：externalProbe 在实际跑主端点探针的起止触发，异常路径也保证 end 配对', async () => {
  const entries: JournalEntry[] = [];
  const events: string[] = [];
  const externalProbe = { begin: () => events.push('begin'), end: () => events.push('end') };
  let probeShouldThrow = false;
  const stat = new StatFingerprintMonitor({
    baseUrl: 'https://main.example.com/v1',
    apiKey: 'main-key',
    referenceBaseUrl: 'https://ref.example.com/v1',
    referenceApiKey: 'ref-key',
    intervalMs: 60000,
    journal: { append: (entry: JournalEntry) => entries.push(entry) },
    externalProbe,
    probe: async () => {
      events.push('probe');
      if (probeShouldThrow) throw new Error('probe boom');
      return {
        id: 'fingerprint',
        status: 'ok',
        score: 100,
        level: 'pass',
        headline: 'ok',
        findings: [],
        metrics: { fp_verdict: 'match' },
      };
    },
    onSummary: () => undefined,
    onAlert: () => undefined,
  });
  await stat.tick();
  assert.deepEqual(events, [], '无观测模型未发探针请求时不得标记外部探针窗口');

  stat.noteModel('gpt-4o');
  await stat.tick();
  assert.deepEqual(events, ['begin', 'probe', 'end']);

  events.length = 0;
  probeShouldThrow = true;
  await assert.rejects(stat.tick(), /probe boom/);
  assert.deepEqual(events, ['begin', 'probe', 'end'], '探针抛错也必须在 finally 调用 end 配对');
  probeShouldThrow = false;
  await stat.tick();
  assert.deepEqual(events, ['begin', 'probe', 'end', 'begin', 'probe', 'end'], '上一轮抛错不得卡死 running 状态');
  await stat.stop();

  // 身份族 FingerprintMonitor 直连主端点探针同样触发 begin/end
  const dir = mkdtempSync(join(tmpdir(), 'guard-identity-external-'));
  const journal = new JournalWriter(dir);
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        model: 'gpt-4o',
        choices: [{ index: 0, message: { role: 'assistant', content: 'gpt-4o' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      }),
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const addr = upstream.address();
  const upstreamPort = addr !== null && typeof addr === 'object' ? addr.port : 0;
  const identityEvents: string[] = [];
  const identity = new FingerprintMonitor({
    baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
    apiKey: 'main-key',
    intervalMs: 60000,
    timeoutMs: 3000,
    journal,
    externalProbe: { begin: () => identityEvents.push('begin'), end: () => identityEvents.push('end') },
    onSummary: () => undefined,
    onAlert: () => undefined,
  });
  try {
    await identity.tick();
    assert.deepEqual(identityEvents, [], '身份族复核无观测模型时同样不标记');
    identity.noteModel('gpt-4o');
    await identity.tick();
    assert.deepEqual(identityEvents, ['begin', 'end']);
  } finally {
    await identity.stop();
    await journal.flush();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('StatFingerprintMonitor：规范模型不一致零请求跳过时不标记 externalProbe 窗口，同模型才 begin/end', async () => {
  const entries: JournalEntry[] = [];
  const events: string[] = [];
  const externalProbe = { begin: () => events.push('begin'), end: () => events.push('end') };
  let probeCalls = 0;
  const probe = async (): Promise<ProbeOutcome> => {
    probeCalls += 1;
    events.push('probe');
    return {
      id: 'fingerprint',
      status: 'insufficient',
      score: null,
      level: 'unknown',
      headline: '参考模型与请求模型不是同一模型，已跳过（未发出任何请求）',
      findings: [],
      metrics: { fp_skipped: 1, fp_verdict: 'insufficient' },
    };
  };
  const mismatched = new StatFingerprintMonitor({
    baseUrl: 'https://main.example.com/v1',
    apiKey: 'main-key',
    referenceBaseUrl: 'https://ref.example.com/v1',
    referenceApiKey: 'ref-key',
    referenceModel: 'claude-3-5-sonnet',
    intervalMs: 60000,
    journal: { append: (entry: JournalEntry) => entries.push(entry) },
    externalProbe,
    probe,
    onSummary: () => undefined,
    onAlert: () => undefined,
  });
  mismatched.noteModel('gpt-4o');
  await mismatched.tick();
  assert.equal(probeCalls, 1, '规范模型不一致仍调用探针（由探针零请求跳过）');
  assert.deepEqual(events, ['probe'], '零请求跳过不得标记外部探针窗口（无 begin/end）');
  assert.equal(entries.length, 1);
  const skipped = entries[0];
  assert.ok(skipped !== undefined && skipped.type === 'stat_fingerprint');
  assert.equal(skipped.metrics['fp_skipped'], 1);
  assert.equal(skipped.metrics['fp_verdict'], 'insufficient');
  await mismatched.stop();

  events.length = 0;
  probeCalls = 0;
  const matched = new StatFingerprintMonitor({
    baseUrl: 'https://main.example.com/v1',
    apiKey: 'main-key',
    referenceBaseUrl: 'https://ref.example.com/v1',
    referenceApiKey: 'ref-key',
    referenceModel: 'openai/gpt-4o',
    intervalMs: 60000,
    journal: { append: (entry: JournalEntry) => entries.push(entry) },
    externalProbe,
    probe,
    onSummary: () => undefined,
    onAlert: () => undefined,
  });
  matched.noteModel('gpt-4o');
  await matched.tick();
  assert.equal(probeCalls, 1);
  assert.deepEqual(events, ['begin', 'probe', 'end']);
  assert.equal(entries.length, 2);
  assert.equal(entries[1]?.type, 'stat_fingerprint');
  await matched.stop();
});

test('guard CLI：SIGTERM 退出先等 guard.close 收尾在途请求，再做末次 reconcile 结算', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'mx-guard-shutdown-order-'));
  const before = {
    sigterm: process.listenerCount('SIGTERM'),
    exitCode: process.exitCode,
  };
  const savedKey = process.env['MODEL_XRAY_KEY'];
  const key = 'sk-guard-order-test-key';
  process.env['MODEL_XRAY_KEY'] = key;
  let slowRequestArrived!: () => void;
  const slowArrived = new Promise<void>((resolve) => {
    slowRequestArrived = resolve;
  });
  const upstream = createServer((req, res) => {
    const url = req.url ?? '';
    if (req.method === 'GET' && url === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { quota_per_unit: 500000 } }));
      return;
    }
    if (req.method === 'GET' && url === '/api/usage/token') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { total_used: 0 } }));
      return;
    }
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      req.on('end', () => slowRequestArrived());
      req.resume();
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const upstreamAddr = upstream.address();
  if (upstreamAddr === null || typeof upstreamAddr === 'string') throw new Error('无法确定 mock 上游端口');
  const probeServer = createServer();
  await new Promise<void>((resolve) => probeServer.listen(0, '127.0.0.1', () => resolve()));
  const probeAddr = probeServer.address();
  if (probeAddr === null || typeof probeAddr === 'string') throw new Error('无法分配空闲端口');
  const port = probeAddr.port;
  await new Promise<void>((resolve) => probeServer.close(() => resolve()));

  let runPromise: Promise<number> | null = null;
  try {
    runPromise = runGuard([
      '--base-url',
      `http://127.0.0.1:${upstreamAddr.port}/v1`,
      '--port',
      String(port),
      '--out',
      outDir,
      '--price-input',
      '1',
      '--price-output',
      '1',
      '--reconcile-minutes',
      '1',
    ]);

    let ready = false;
    for (let i = 0; i < 250; i += 1) {
      if (process.listenerCount('SIGTERM') > before.sigterm) {
        ready = true;
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(ready, true, 'guard 应在 5s 内完成初始化并挂上 SIGTERM 监听');

    const slowClient = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    }).then(
      (res) => res.arrayBuffer(),
      () => undefined,
    );
    await slowArrived;

    process.emit('SIGTERM');
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const code = await Promise.race([
      runPromise,
      new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('runGuard 在 SIGTERM 后 5s 内未退出')), 5000);
      }),
    ]).finally(() => {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    });
    await slowClient;
    assert.equal(code, 0);

    const journalFile = readdirSync(outDir).find((name) => name.startsWith('guard-') && name.endsWith('.jsonl'));
    assert.ok(journalFile !== undefined, 'journal 文件应已落盘');
    const entries = readFileSync(join(outDir, journalFile), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as JournalEntry);
    const requestIndexes = entries.map((entry, index) => (entry.type === 'request' ? index : -1)).filter((index) => index >= 0);
    const reconcileIndexes = entries
      .map((entry, index) => (entry.type === 'reconcile' ? index : -1))
      .filter((index) => index >= 0);
    assert.equal(requestIndexes.length, 1, '在途 POST 应恰好落一条 request 审计行');
    assert.ok(reconcileIndexes.length >= 1, '退出应结算至少一个 reconcile 窗口');
    const lastRequestIndex = requestIndexes[requestIndexes.length - 1] ?? -1;
    const lastReconcileIndex = reconcileIndexes[reconcileIndexes.length - 1] ?? -1;
    const lastRequest = entries[lastRequestIndex];
    assert.ok(lastRequest !== undefined && lastRequest.type === 'request');
    assert.equal(lastRequest.method, 'POST');
    assert.equal(lastRequest.path, '/v1/chat/completions');
    assert.ok(
      lastRequestIndex < lastReconcileIndex,
      `末次 reconcile（@${lastReconcileIndex}）必须晚于在途 request（@${lastRequestIndex}）落盘`,
    );
  } finally {
    if (runPromise !== null) {
      if (process.listenerCount('SIGTERM') > before.sigterm) process.emit('SIGTERM');
      let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        runPromise.catch(() => undefined),
        new Promise<void>((resolve) => {
          cleanupTimer = setTimeout(resolve, 3000);
        }),
      ]).finally(() => {
        if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
      });
    }
    if (savedKey === undefined) delete process.env['MODEL_XRAY_KEY'];
    else process.env['MODEL_XRAY_KEY'] = savedKey;
    process.exitCode = before.exitCode;
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(outDir, { recursive: true, force: true });
  }
});
