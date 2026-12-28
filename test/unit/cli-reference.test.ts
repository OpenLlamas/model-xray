import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI_PATH = fileURLToPath(new URL('../../src/cli.js', import.meta.url));

function runCli(args: string[]): Promise<{ status: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      windowsHide: true,
      env: {
        ...process.env,
        MODEL_XRAY_KEY: '',
        OPENAI_API_KEY: '',
        MODEL_XRAY_REFERENCE_KEY: '',
      },
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('close', (status) => resolve({ status, stderr }));
    child.on('error', (error) => resolve({ status: -1, stderr: String(error) }));
  });
}

const baseArgs = [
  'test',
  '--base-url',
  'https://main.example.com/v1',
  '--model',
  'gpt-4o',
];

test('CLI reference: key/model flags require a reference base URL', async () => {
  for (const flag of ['--reference-api-key', '--reference-model']) {
    const result = await runCli([...baseArgs, '--dry-run', flag, 'ref-value']);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /reference-base-url/);
  }
});

test('CLI reference: malformed URL is rejected before any request', async () => {
  const result = await runCli([
    ...baseArgs,
    '--dry-run',
    '--reference-base-url',
    'not-a-url',
    '--reference-model',
    'gpt-4o',
  ]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /不是合法 URL/);
});

test('CLI reference: dry-run accepts a reference endpoint without a reference key', async () => {
  const result = await runCli([
    ...baseArgs,
    '--dry-run',
    '--reference-base-url',
    'https://reference.example.com/v1',
    '--reference-model',
    'gpt-4o',
  ]);
  assert.equal(result.status, 0, result.stderr);
});

test('CLI reference: a real run requires a reference key when a reference URL is set', async () => {
  const result = await runCli([
    ...baseArgs,
    '--key',
    'main-key',
    '--reference-base-url',
    'https://reference.example.com/v1',
    '--reference-model',
    'gpt-4o',
  ]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /缺少参考端点 API key/);
});

test('CLI: 主/参考端点 URL 带 query/fragment 或非 http(s) 协议 → exit 2，且回显不得泄露凭据', async () => {
  const secret = 'sk-abcdef123456';
  const cases: Array<{ args: string[]; pattern: RegExp }> = [
    {
      args: ['test', '--base-url', `https://main.example.com/v1?key=${secret}`, '--model', 'gpt-4o', '--dry-run'],
      pattern: /--base-url 不得携带 query 或 fragment/,
    },
    {
      args: ['test', '--base-url', 'https://main.example.com/v1#frag', '--model', 'gpt-4o', '--dry-run'],
      pattern: /--base-url 不得携带 query 或 fragment/,
    },
    {
      args: ['test', '--base-url', 'ftp://main.example.com/v1', '--model', 'gpt-4o', '--dry-run'],
      pattern: /--base-url 协议必须是 http\/https/,
    },
    {
      args: [
        ...baseArgs,
        '--dry-run',
        '--reference-base-url',
        `https://reference.example.com/v1?key=${secret}`,
        '--reference-model',
        'gpt-4o',
      ],
      pattern: /--reference-base-url 不得携带 query 或 fragment/,
    },
    {
      args: [
        ...baseArgs,
        '--dry-run',
        '--reference-base-url',
        'ftp://reference.example.com/v1',
        '--reference-model',
        'gpt-4o',
      ],
      pattern: /--reference-base-url 协议必须是 http\/https/,
    },
    {
      args: ['test', '--base-url', `https://user:pass@main.example.com/v1?key=${secret}`, '--model', 'gpt-4o', '--dry-run'],
      pattern: /--base-url 不得携带 query 或 fragment/,
    },
    {
      args: ['test', '--base-url', 'https://user:pass@main.example.com/v1', '--model', 'gpt-4o', '--dry-run'],
      pattern: /--base-url 不得携带 userinfo/,
    },
    {
      args: ['test', '--base-url', 'https://@main.example.com/v1', '--model', 'gpt-4o', '--dry-run'],
      pattern: /--base-url 不得携带 userinfo/,
    },
    {
      args: ['test', '--base-url', 'https://:@main.example.com/v1', '--model', 'gpt-4o', '--dry-run'],
      pattern: /--base-url 不得携带 userinfo/,
    },
    {
      args: ['test', '--base-url', 'https://main.example.com/v1?', '--model', 'gpt-4o', '--dry-run'],
      pattern: /--base-url 不得携带 query 或 fragment/,
    },
    {
      args: ['test', '--base-url', 'https://main.example.com/v1#', '--model', 'gpt-4o', '--dry-run'],
      pattern: /--base-url 不得携带 query 或 fragment/,
    },
    {
      args: [
        ...baseArgs,
        '--dry-run',
        '--reference-base-url',
        'https://user:pass@reference.example.com/v1',
        '--reference-model',
        'gpt-4o',
      ],
      pattern: /--reference-base-url 不得携带 userinfo/,
    },
    {
      args: [
        ...baseArgs,
        '--dry-run',
        '--reference-base-url',
        'https://reference.example.com/v1?',
        '--reference-model',
        'gpt-4o',
      ],
      pattern: /--reference-base-url 不得携带 query 或 fragment/,
    },
    {
      args: ['test', '--base-url', ' https://@main.example.com/v1', '--model', 'gpt-4o', '--dry-run'],
      pattern: /--base-url 不得携带 userinfo/,
    },
    {
      args: [
        ...baseArgs,
        '--dry-run',
        '--reference-base-url',
        '\thttps://:@reference.example.com/v1',
        '--reference-model',
        'gpt-4o',
      ],
      pattern: /--reference-base-url 不得携带 userinfo/,
    },
  ];
  for (const { args, pattern } of cases) {
    const result = await runCli(args);
    assert.equal(result.status, 2, `${args.join(' ')}\n${result.stderr}`);
    assert.match(result.stderr, pattern);
    assert.ok(!result.stderr.includes(secret), `回显不得泄露 query 里的 key：${result.stderr}`);
    assert.ok(!result.stderr.includes('user:pass'), `回显不得泄露 userinfo：${result.stderr}`);
  }
});

test('CLI: 非法 URL 回显仍须抹掉 userinfo 与 path 中的 key（含前导空白）', async () => {
  const result = await runCli([
    'test',
    '--base-url',
    ' https://user:pass@bad host/v1/sk-abcdef123456?key=sk-secret123456',
    '--model',
    'gpt-4o',
    '--dry-run',
  ]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /不是合法 URL/);
  assert.ok(!result.stderr.includes('user:pass'), `回显不得泄露 userinfo：${result.stderr}`);
  assert.ok(!result.stderr.includes('sk-abcdef123456'), `回显不得泄露 path 凭据：${result.stderr}`);
  assert.ok(!result.stderr.includes('sk-secret123456'), `回显不得泄露 query 凭据：${result.stderr}`);
});
