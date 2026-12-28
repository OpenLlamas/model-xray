import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMockServer } from './mock-server.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

const REMOTE_ARGS = ['test', '--base-url', 'https://relay.example.com/v1', '--key', 'k', '--model', 'gpt-4o'];

function runCli(
  args: string[],
  timeoutMs = 120000,
  env?: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { windowsHide: true, ...(env === undefined ? {} : { env }) });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timeout.\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

test('cli: missing required args exits 2 with usage', async () => {
  const result = await runCli(['test', '--model', 'gpt-4o']);
  assert.equal(result.status, 2);
  assert.ok(result.stderr.includes('--base-url'));
});

test('cli: unknown command exits 2', async () => {
  const result = await runCli(['frobnicate']);
  assert.equal(result.status, 2);
});

test('cli: --quota-per-usd 越出 1~1e12 有效域 → exit 2（与站点公示/余额换算同域）', async () => {
  for (const bad of ['0', '0.5', '-1', '1e13', 'abc']) {
    const result = await runCli([...REMOTE_ARGS, '--quota-per-usd', bad]);
    assert.equal(result.status, 2, `--quota-per-usd ${bad} 应 exit 2，实际 ${String(result.status)}：${result.stderr}`);
    assert.match(result.stderr, /quota-per-usd/, result.stderr);
  }
});

test('cli: --help exits 0', async () => {
  const result = await runCli(['--help']);
  assert.equal(result.status, 0);
  assert.ok(result.stdout.includes('model-xray'));
});

test('cli: pricing-watch --help exits 0 and documents the subcommand', async () => {
  const result = await runCli(['pricing-watch', '--help']);
  assert.equal(result.status, 0);
  assert.ok(result.stdout.includes('pricing-watch'));
  assert.ok(result.stdout.includes('--interval'));
});

test('cli: pricing-watch without --base-url exits 2', async () => {
  const result = await runCli(['pricing-watch']);
  assert.equal(result.status, 2);
  assert.ok(result.stderr.includes('--base-url'));
});

test('cli: pricing-watch with an invalid --interval exits 2 (strict integer)', async () => {
  const result = await runCli(['pricing-watch', '--base-url', 'https://relay.example.com/v1', '--interval', '5s']);
  assert.equal(result.status, 2);
  assert.ok(result.stderr.includes('--interval'));
});

test('cli: pricing-watch rejects a --base-url carrying credentials', async () => {
  const result = await runCli(['pricing-watch', '--base-url', 'https://user:pass@relay.example.com/v1']);
  assert.equal(result.status, 2);
  assert.ok(result.stderr.includes('--base-url'));
});

test('cli: --dry-run sends no requests', async () => {
  const mock = await createMockServer({ mode: 'honest' });
  try {
    const result = await runCli([
      'test',
      '--base-url',
      mock.baseUrl,
      '--key',
      'k',
      '--model',
      'gpt-4o',
      '--dry-run',
      '--seed',
      '5',
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(mock.state.served, 0);
  } finally {
    mock.server.close();
  }
});

test('cli: --help 的重试文案与实现一致（429/503 安全、408/409/500/502/504 污染、status=0 不重试）', async () => {
  const result = await runCli(['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('--http-retries'), result.stdout);
  assert.ok(
    !result.stdout.includes('not billed, safe to retry'),
    `help 不得再宣称 408/409/500/502/504 不计费可安全重试：${result.stdout}`,
  );
  assert.match(result.stdout, /408\/409\/429\/500\/502\/503\/504/);
  assert.match(result.stdout, /status=0/);
  assert.match(result.stdout, /--retries <n>[\s\S]{0,160}200 empty bodies/);
});

test('cli: 纯空白的 --model/--base-url 按缺参 exit 2（trim 后不再把空白拼进路径或 model 字段）', async () => {
  const blankModel = await runCli([
    'test',
    '--base-url',
    'https://relay.example.com/v1',
    '--key',
    'k',
    '--model',
    '   ',
    '--dry-run',
  ]);
  assert.equal(blankModel.status, 2, blankModel.stderr);
  assert.ok(blankModel.stderr.includes('--model'), blankModel.stderr);

  const blankBase = await runCli(['test', '--base-url', '   ', '--key', 'k', '--model', 'gpt-4o', '--dry-run']);
  assert.equal(blankBase.status, 2, blankBase.stderr);
  assert.ok(blankBase.stderr.includes('--base-url'), blankBase.stderr);
});

test('cli: 带首尾空白的 --base-url/--model/--key 实跑仍命中上游（trim 后拼路径与请求体）', async () => {
  const mock = await createMockServer({ mode: 'honest' });
  const out = mkdtempSync(join(tmpdir(), 'model-xray-trim-'));
  try {
    const result = await runCli([
      'test',
      '--base-url',
      `  ${mock.baseUrl}  `,
      '--key',
      '  sk-TESTSECRET  ',
      '--model',
      '  gpt-4o  ',
      '--seed',
      '11',
      '--out',
      out,
      '--yes',
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(mock.state.served > 0, 'trim 后应真实命中上游');
  } finally {
    mock.server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test('cli: remote endpoint without --yes on non-TTY exits 2 with --yes/--dry-run guidance', async () => {
  const result = await runCli([...REMOTE_ARGS]);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes('--yes'), result.stderr);
  assert.ok(result.stderr.includes('--dry-run'), result.stderr);
});

test('cli: honest endpoint exits 0 and writes md/html/json reports', async () => {
  // 提供宣称价格 + 可编程余额（1.0 倍计费）作为绝对对账：billing 100（纯形状证据时为 85）。
  const mock = await createMockServer({ mode: 'honest', balanceRate: 1 });
  const out = mkdtempSync(join(tmpdir(), 'model-xray-'));
  try {
    const result = await runCli([
      'test',
      '--base-url',
      mock.baseUrl,
      '--key',
      'sk-TESTSECRET',
      '--model',
      'gpt-4o',
      '--claimed-context',
      '2000',
      '--price-input',
      '2',
      '--price-output',
      '8',
      '--seed',
      '11',
      '--out',
      out,
      '--yes',
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('总分'));
    const files = readdirSync(out);
    assert.ok(files.some((f) => f.endsWith('.md')), files.join(','));
    assert.ok(files.some((f) => f.endsWith('.html')), files.join(','));
    // 文件名新格式：report-<model>-<YYYY-MM-DD_HH-mm-ss>.<ext>（模型名 + 本地时间戳）
    const nameShape = /^report-.+-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.(md|html|json)$/;
    const reportFiles = files.filter((f) => nameShape.test(f));
    assert.equal(reportFiles.length, 3, `报告三件套应为新命名格式：${files.join(',')}`);
    const reportJsonName = files.find((f) => f.startsWith('report-') && f.endsWith('.json'));
    assert.ok(reportJsonName, files.join(','));
    const baselineName = files.find((f) => f.startsWith('baseline-') && f.endsWith('.json'));
    assert.ok(baselineName, files.join(','));
    assert.match(baselineName, /^baseline-.+-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.json$/);
    const baseline = JSON.parse(readFileSync(join(out, baselineName), 'utf8')) as {
      version: number;
      model: string;
      seed: number;
      identity: { families: string[] } | null;
    };
    assert.equal(baseline.version, 1);
    // 顶层键白名单：基线格式是版本化契约，新增/删除字段必须显式过这一关（配合 version bump）
    assert.deepEqual(
      Object.keys(baseline).sort(),
      [
        'assetsVersion',
        'billing',
        'capability',
        'createdAt',
        'identity',
        'model',
        // pricing 为本轮新增的可空顶层字段（公示价快照；version 仍为 1，旧基线读取时补 null）
        'pricing',
        'probesetVersion',
        'quality',
        'seed',
        'version',
      ],
    );
    assert.equal(baseline.model, 'gpt-4o');
    assert.equal(typeof baseline.seed, 'number');
    assert.ok(baseline.identity !== null && Array.isArray(baseline.identity.families));
    const baselineRaw = readFileSync(join(out, baselineName), 'utf8');
    assert.ok(!baselineRaw.includes('sk-TESTSECRET'));
    assert.ok(!baselineRaw.includes('baseUrl'));
    const mdName = files.find((f) => f.endsWith('.md')) as string;
    const md = readFileSync(join(out, mdName), 'utf8');
    assert.ok(md.includes('model-xray'));
    assert.ok(!md.includes('sk-TESTSECRET'));
    const json = JSON.parse(readFileSync(join(out, reportJsonName), 'utf8')) as {
      evidence: unknown[];
    };
    assert.ok(Array.isArray(json.evidence));
    assert.ok(json.evidence.length > 10);
  } finally {
    mock.server.close();
  }
});

test('cli: relabeled endpoint exits 1', async () => {
  const mock = await createMockServer({ mode: 'relabel' });
  const out = mkdtempSync(join(tmpdir(), 'model-xray-'));
  try {
    const result = await runCli([
      'test',
      '--base-url',
      mock.baseUrl,
      '--key',
      'k',
      '--model',
      'gpt-4o',
      '--seed',
      '13',
      '--out',
      out,
      '--yes',
    ]);
    assert.equal(result.status, 1, result.stderr);
  } finally {
    mock.server.close();
  }
});

test('cli: invalid-key endpoint exits 2 (audit inconclusive)', async () => {
  const mock = await createMockServer({ mode: 'auth-required' });
  const out = mkdtempSync(join(tmpdir(), 'model-xray-'));
  try {
    const result = await runCli([
      'test',
      '--base-url',
      mock.baseUrl,
      '--key',
      'k',
      '--model',
      'gpt-4o',
      '--seed',
      '17',
      '--out',
      out,
      '--yes',
    ]);
    assert.equal(result.status, 2, result.stderr);
    assert.ok(!result.stdout.includes('[FAIL] capability'), result.stdout);
    const files = readdirSync(out);
    assert.ok(files.some((f) => f.startsWith('report-')), '报告仍应落盘');
    assert.ok(!files.some((f) => f.startsWith('baseline-')), '零可评分项不得写空基线（会被后续对比误用）');
  } finally {
    mock.server.close();
  }
});

// --- WP1 输入严格化：以下用例均须 exit 2 + 明确错误 + 下一步示例，且不得发起任何请求 ---

test('cli: --seed 12abc is rejected as strict integer', async () => {
  const result = await runCli([...REMOTE_ARGS, '--seed', '12abc', '--dry-run']);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes('--seed 必须是'), result.stderr);
  assert.ok(result.stderr.includes('12abc'), result.stderr);
  assert.ok(result.stderr.includes('示例'), result.stderr);
});

test('cli: --timeout 0 is rejected (out of range)', async () => {
  const result = await runCli([...REMOTE_ARGS, '--timeout', '0', '--dry-run']);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes('--timeout 必须是'), result.stderr);
  assert.ok(result.stderr.includes('示例'), result.stderr);
});

test('cli: --quality-samples rejects non-integers and out-of-range values (exit 2, no requests)', async () => {
  for (const bad of ['abc', '0', '6', '2.5', '']) {
    const result = await runCli([...REMOTE_ARGS, '--quality-samples', bad, '--dry-run']);
    assert.equal(result.status, 2, `--quality-samples ${JSON.stringify(bad)}: ${result.stderr}`);
    assert.ok(result.stderr.includes('--quality-samples 必须是'), result.stderr);
    assert.ok(result.stderr.includes('示例'), result.stderr);
  }
});

test('cli: --quality-samples 3 is accepted in dry-run (cost estimate scales)', async () => {
  const result = await runCli([...REMOTE_ARGS, '--quality-samples', '3', '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /151 次请求|预估/);
});

test('cli: --timeout abc is rejected (not an integer)', async () => {
  const result = await runCli([...REMOTE_ARGS, '--timeout', 'abc', '--dry-run']);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes('--timeout 必须是'), result.stderr);
  assert.ok(result.stderr.includes('abc'), result.stderr);
});

test('cli: empty --price-input is rejected', async () => {
  const result = await runCli([...REMOTE_ARGS, '--price-input', '', '--price-output', '2', '--dry-run']);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes('必须为正数'), result.stderr);
  assert.ok(result.stderr.includes('每百万 tokens 录入价'), result.stderr);
});

test('cli: negative --price-input is rejected', async () => {
  const result = await runCli([...REMOTE_ARGS, '--price-input=-1', '--price-output', '2', '--dry-run']);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes('必须为正数'), result.stderr);
  assert.ok(result.stderr.includes('示例'), result.stderr);
});

test('cli: zero --price-input is rejected (non-negative semantics retired)', async () => {
  const result = await runCli([...REMOTE_ARGS, '--price-input', '0', '--price-output', '2', '--dry-run']);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes('必须为正数'), result.stderr);
});

test('cli: partial tier price flags are rejected as a group', async () => {
  const result = await runCli([
    ...REMOTE_ARGS,
    '--price-input', '2',
    '--price-output', '8',
    '--price-threshold', '1000000',
    '--price-input2', '6',
    '--dry-run',
  ]);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes('必须成组出现'), result.stderr);
  assert.ok(result.stderr.includes('示例'), result.stderr);
});

test('cli: cached-read zero and full tier price flags are accepted', async () => {
  const result = await runCli([
    ...REMOTE_ARGS,
    '--price-input', '2',
    '--price-output', '8',
    '--price-cached-read', '0',
    '--price-threshold', '1000000',
    '--price-input2', '6',
    '--price-output2', '22.5',
    '--price-cached-read2', '0.75',
    '--dry-run',
  ]);
  assert.equal(result.status, 0, result.stderr);
});

test('cli: unknown --expect token lists legal values', async () => {
  const result = await runCli([...REMOTE_ARGS, '--expect', 'foo', '--dry-run']);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes('vision'), result.stderr);
  assert.ok(result.stderr.includes('tool'), result.stderr);
  assert.ok(result.stderr.includes('thinking'), result.stderr);
});

test('cli: missing --baseline file fails fast with zero requests served', async () => {
  const mock = await createMockServer({ mode: 'honest' });
  const dir = mkdtempSync(join(tmpdir(), 'model-xray-'));
  try {
    const missing = join(dir, 'does-not-exist.json');
    const result = await runCli([
      'test',
      '--base-url',
      mock.baseUrl,
      '--key',
      'k',
      '--model',
      'gpt-4o',
      '--baseline',
      missing,
      '--yes',
    ]);
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.includes('不存在'), result.stderr);
    assert.equal(mock.state.served, 0);
  } finally {
    mock.server.close();
  }
});

test('cli: malformed --baseline fails fast exposing the field path', async () => {
  const mock = await createMockServer({ mode: 'honest' });
  const dir = mkdtempSync(join(tmpdir(), 'model-xray-'));
  try {
    const bad = join(dir, 'bad-baseline.json');
    writeFileSync(
      bad,
      JSON.stringify({
        version: 1,
        model: 'gpt-4o',
        seed: 42,
        createdAt: '2026-01-01T00:00:00Z',
        probesetVersion: 'v0.1.0',
        assetsVersion: 'assets-v0.1.0',
        identity: null,
        quality: { accuracy: 'x', mainCorrect: 1, mainTotal: 2 },
        capability: null,
        billing: null,
      }),
    );
    const result = await runCli([
      'test',
      '--base-url',
      mock.baseUrl,
      '--key',
      'k',
      '--model',
      'gpt-4o',
      '--baseline',
      bad,
      '--yes',
    ]);
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.includes('quality.accuracy'), result.stderr);
    assert.equal(mock.state.served, 0);
  } finally {
    mock.server.close();
  }
});

test('cli: --fingerprint without same-model reference exits 2 with zero requests', async () => {
  const mock = await createMockServer({ mode: 'honest' });
  try {
    const missing = await runCli([
      'test',
      '--base-url',
      mock.baseUrl,
      '--key',
      'sk-TESTSECRET',
      '--model',
      'gpt-4o',
      '--fingerprint',
      '--yes',
    ]);
    assert.equal(missing.status, 2, missing.stderr);
    assert.match(missing.stderr, /--fingerprint 需要同模型参考端点/);
    assert.ok(missing.stderr.includes('示例：'), missing.stderr);
    assert.equal(mock.state.served, 0);

    const mismatch = await runCli([
      'test',
      '--base-url',
      mock.baseUrl,
      '--key',
      'sk-TESTSECRET',
      '--model',
      'gpt-4o',
      '--fingerprint',
      '--reference-base-url',
      mock.baseUrl,
      '--reference-api-key',
      'sk-REF',
      '--reference-model',
      'gpt-4o-mini',
      '--yes',
    ]);
    assert.equal(mismatch.status, 2, mismatch.stderr);
    assert.match(mismatch.stderr, /--fingerprint 要求参考端点与请求模型为同一模型/);
    assert.ok(mismatch.stderr.includes('"gpt-4o-mini"'), mismatch.stderr);
    assert.ok(mismatch.stderr.includes('示例：'), mismatch.stderr);
    assert.equal(mock.state.served, 0);

    const datePinned = await runCli([
      'test',
      '--base-url',
      mock.baseUrl,
      '--key',
      'sk-TESTSECRET',
      '--model',
      'gpt-4o',
      '--fingerprint',
      '--reference-base-url',
      mock.baseUrl,
      '--reference-api-key',
      'sk-REF',
      '--reference-model',
      'gpt-4o-2024-08-06',
      '--yes',
    ]);
    assert.equal(datePinned.status, 2, datePinned.stderr);
    assert.match(datePinned.stderr, /--fingerprint 要求参考端点与请求模型为同一模型/);
    assert.ok(datePinned.stderr.includes('"gpt-4o-2024-08-06"'), datePinned.stderr);
    assert.ok(datePinned.stderr.includes('日期钉版'), datePinned.stderr);
    assert.ok(!datePinned.stderr.includes('或同一模型的不同日期钉版别名'), '错误示例不得承诺接受日期钉版别名');
    assert.equal(mock.state.served, 0);

    const emptyCanonical = await runCli([
      'test',
      '--base-url',
      mock.baseUrl,
      '--key',
      'sk-TESTSECRET',
      '--model',
      'openai/',
      '--fingerprint',
      '--reference-base-url',
      mock.baseUrl,
      '--reference-api-key',
      'sk-REF',
      '--reference-model',
      'anthropic/',
      '--yes',
    ]);
    assert.equal(emptyCanonical.status, 2, emptyCanonical.stderr);
    assert.match(emptyCanonical.stderr, /--fingerprint 要求参考端点与请求模型为同一模型/);
    assert.ok(emptyCanonical.stderr.includes('或为空'), emptyCanonical.stderr);
    assert.equal(mock.state.served, 0);

    const normalizedAlias = await runCli([
      'test',
      '--base-url',
      'https://main.example.com/v1',
      '--model',
      'openai/GPT-4O',
      '--fingerprint',
      '--reference-base-url',
      'https://ref.example.com/v1',
      '--reference-model',
      'gpt-4o',
      '--dry-run',
    ]);
    assert.equal(normalizedAlias.status, 0, normalizedAlias.stderr);
    assert.equal(mock.state.served, 0);
  } finally {
    mock.server.close();
  }
});

test('cli: --fingerprint-samples strict integer and pairing validation', async () => {
  const base = [
    'test',
    '--base-url',
    'https://relay.example.com/v1',
    '--model',
    'gpt-4o',
    '--reference-base-url',
    'https://ref.example.com/v1',
    '--reference-model',
    'gpt-4o',
    '--dry-run',
  ];
  const outOfRange = await runCli([...base, '--fingerprint', '--fingerprint-samples', '999']);
  assert.equal(outOfRange.status, 2, outOfRange.stderr);
  assert.ok(outOfRange.stderr.includes('"999"'), outOfRange.stderr);
  assert.ok(outOfRange.stderr.includes('示例：--fingerprint-samples 64'), outOfRange.stderr);

  const nonInt = await runCli([...base, '--fingerprint', '--fingerprint-samples', '12abc']);
  assert.equal(nonInt.status, 2, nonInt.stderr);
  assert.ok(nonInt.stderr.includes('"12abc"'), nonInt.stderr);
  assert.ok(nonInt.stderr.includes('示例：--fingerprint-samples 64'), nonInt.stderr);

  const withoutFlag = await runCli([...base, '--fingerprint-samples', '64']);
  assert.equal(withoutFlag.status, 2, withoutFlag.stderr);
  assert.match(withoutFlag.stderr, /--fingerprint-samples 必须与 --fingerprint 一起使用/);
  assert.ok(withoutFlag.stderr.includes('示例：'), withoutFlag.stderr);
});

test('cli: --fingerprint dry-run adds fingerprint estimate only when enabled', async () => {
  const base = [
    'test',
    '--base-url',
    'https://relay.example.com/v1',
    '--model',
    'gpt-4o',
    '--reference-base-url',
    'https://ref.example.com/v1',
    '--reference-model',
    'gpt-4o',
    '--expect',
    'none',
    '--dry-run',
  ];
  const plain = await runCli(base);
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(plain.stderr.includes('约 108 次请求'), plain.stderr);

  const enabled = await runCli([...base, '--fingerprint']);
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.ok(enabled.stderr.includes('约 248 次请求'), enabled.stderr);
  assert.ok(enabled.stderr.includes('255,688'), enabled.stderr);

  const small = await runCli([...base, '--fingerprint', '--fingerprint-samples', '20']);
  assert.equal(small.status, 0, small.stderr);
  assert.ok(small.stderr.includes('约 160 次请求'), small.stderr);

  // dry-run 无 key 仍按参考配置预估调用量，但必须明示实跑需补 key；提供 key 后不出现该提示。
  const cleanEnv = { ...process.env, MODEL_XRAY_REFERENCE_KEY: '' };
  const withoutKey = await runCli(base, 120000, cleanEnv);
  assert.equal(withoutKey.status, 0, withoutKey.stderr);
  assert.ok(withoutKey.stderr.includes('约 108 次请求'), withoutKey.stderr);
  assert.match(withoutKey.stderr, /实跑须补 --reference-api-key 或环境变量 MODEL_XRAY_REFERENCE_KEY/);

  const withKey = await runCli([...base, '--reference-api-key', 'ref-secret'], 120000, cleanEnv);
  assert.equal(withKey.status, 0, withKey.stderr);
  assert.ok(withKey.stderr.includes('约 108 次请求'), withKey.stderr);
  assert.ok(!withKey.stderr.includes('实跑须补 --reference-api-key'), withKey.stderr);
  assert.ok(!withKey.stderr.includes('ref-secret'), 'dry-run 输出不得泄露参考 key');
});
