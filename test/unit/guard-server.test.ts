import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGuardServer, type GuardHandle } from '../../src/guard/server.js';
import { JournalWriter, type RequestEntry } from '../../src/guard/journal.js';
import { Reconciler } from '../../src/guard/reconcile.js';
import { computeDimensions, type ScoreSample } from '../../src/guard/scoreboard.js';
import type { Usage } from '../../src/types.js';

const KEY = 'sk-guard-server-SECRET999';

interface Harness {
  dir: string;
  journal: JournalWriter;
  upstream: Server;
  guard: GuardHandle;
  port: number;
  samples: ScoreSample[];
  summaries: string[];
  reconciledUsages: Array<Usage | null>;
  appendedRequestCount: () => number;
  readRequests: () => Promise<RequestEntry[]>;
  cleanup: () => Promise<void>;
}

async function startHarness(
  upstreamHandler: (req: IncomingMessage, res: ServerResponse) => void,
  options: { upBaseUrl?: string; key?: string } = {},
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'guard-server-unit-'));
  const journal = new JournalWriter(dir);
  const upstream = createHttpServer(upstreamHandler);
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const upstreamAddress = upstream.address();
  const upstreamPort = upstreamAddress !== null && typeof upstreamAddress === 'object' ? upstreamAddress.port : 0;

  const reconciler = new Reconciler({
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: KEY,
    prices: { input: 1, output: 1 },
    intervalMs: 60000,
    journal,
    onSummary: () => undefined,
    onAlert: () => undefined,
  });
  const reconciledUsages: Array<Usage | null> = [];
  reconciler.recordCompletion = (usage) => {
    reconciledUsages.push(usage);
  };

  const samples: ScoreSample[] = [];
  const summaries: string[] = [];
  let appendedRequests = 0;
  const origAppend = journal.append.bind(journal);
  journal.append = (entry) => {
    if (entry.type === 'request') appendedRequests += 1;
    origAppend(entry);
  };

  const guard = createGuardServer({
    upBaseUrl: options.upBaseUrl ?? `http://127.0.0.1:${upstreamPort}/v1`,
    key: options.key ?? KEY,
    journal,
    prices: null,
    reconciler,
    fingerprint: null,
    scoreboard: {
      record: (sample) => {
        samples.push(sample);
      },
    },
    onSummary: (line) => summaries.push(line),
    onAlert: () => undefined,
  });
  const port = await guard.listen(0);

  return {
    dir,
    journal,
    upstream,
    guard,
    port,
    samples,
    summaries,
    reconciledUsages,
    appendedRequestCount: () => appendedRequests,
    readRequests: async () => {
      await journal.flush();
      const raw = journal.path !== null ? readFileSync(journal.path, 'utf8') : '';
      return raw
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as { type: string })
        .filter((entry): entry is RequestEntry => entry.type === 'request');
    },
    cleanup: async () => {
      try {
        await guard.close();
      } finally {
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        await journal.flush();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

test('guard server：GET/HEAD 非按 token 计费请求不污染对账 recordCompletion，POST 正常计入', async () => {
  const h = await startHarness((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        object: 'list',
        model: 'gpt-4o',
        data: [],
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      }),
    );
  });
  try {
    const auth = { authorization: `Bearer ${KEY}` };
    const models = await fetch(`http://127.0.0.1:${h.port}/v1/models`, { headers: auth });
    await models.text();
    assert.equal(models.status, 200);
    const head = await fetch(`http://127.0.0.1:${h.port}/v1/models`, { method: 'HEAD', headers: auth });
    await head.text();
    assert.equal(head.status, 200);
    const chat = await fetch(`http://127.0.0.1:${h.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    });
    await chat.text();
    assert.equal(chat.status, 200);

    // close() 等待全部在途响应 finalize 后再返回（B4 语义），此刻对账登记已确定完成
    await h.guard.close();
    assert.equal(h.reconciledUsages.length, 1, 'GET/HEAD /v1/models 天然无 usage，不得进 recordCompletion 抬高 usageMissing');
    assert.deepEqual(h.reconciledUsages, [
      { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, cached_tokens: null, reasoning_tokens: null },
    ]);
    const requests = await h.readRequests();
    assert.equal(requests.length, 3, 'GET/HEAD 仍正常记审计行，仅不进对账分母');
  } finally {
    await h.cleanup();
  }
});

test('guard server：已接受 path 中的 sk- 与运行期 key 入 journal/摘要前脱敏，上游转发 URL 原样保留', async () => {
  const runtimeKey = 'runtimePlainKeyNoPrefix987654';
  let upstreamUrl = '';
  const h = await startHarness(
    (req, res) => {
      upstreamUrl = req.url ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
    { key: runtimeKey },
  );
  try {
    const rawPath = `/v1/${runtimeKey}/sk-abcdef123456/models?token=querySecret`;
    const res = await fetch(`http://127.0.0.1:${h.port}${rawPath}`, {
      headers: { authorization: `Bearer ${runtimeKey}` },
    });
    await res.text();
    assert.equal(res.status, 200);
    const entries = await h.readRequests();
    assert.equal(entries.length, 1);
    const loggedPath = entries[0]?.path ?? '';
    for (const text of [loggedPath, ...h.summaries]) {
      assert.ok(!text.includes(runtimeKey), `不得泄露运行期 key：${text}`);
      assert.ok(!text.includes('abcdef123456'), `不得泄露 sk- 片段：${text}`);
      assert.ok(!text.includes('querySecret'), `不得含 query：${text}`);
    }
    assert.ok(loggedPath.includes('sk-***'), `sk- 应抹成 sk-***：${loggedPath}`);
    assert.ok(upstreamUrl.includes(runtimeKey), `上游转发应保留原始路径字节，实际 ${upstreamUrl}`);
  } finally {
    await h.cleanup();
  }
});

test('guard server：目标校验拒绝的 journal path、回显与摘要同样抹掉运行期 key、sk- 片段与 query', async () => {
  const runtimeKey = 'runtimePlainKeyNoPrefix987654';
  let upstreamHits = 0;
  const h = await startHarness(
    (_req, res) => {
      upstreamHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
    { key: runtimeKey },
  );
  try {
    const rawPath = `/v1/${runtimeKey}/sk-abcdef123456%5cmodels?token=querySecret`;
    const res = await fetch(`http://127.0.0.1:${h.port}${rawPath}`);
    const body = await res.text();
    assert.equal(res.status, 400, `含 %5c 的路径应被目标校验拒绝：${body}`);
    assert.equal(upstreamHits, 0, '本地目标校验拒绝不得转发上游');
    const entries = await h.readRequests();
    assert.equal(entries.length, 1, '目标校验拒绝的请求同样落一条 request 审计行');
    const entry = entries[0];
    assert.ok(entry !== undefined);
    assert.equal(entry.status, 400);
    assert.ok(
      entry.errors.some((e) => e.code === 'target_invalid'),
      `errors 应含 target_invalid：${JSON.stringify(entry.errors)}`,
    );
    for (const text of [entry.path, body, ...h.summaries]) {
      assert.ok(!text.includes(runtimeKey), `不得泄露运行期 key：${text}`);
      assert.ok(!text.includes('abcdef123456'), `不得泄露 sk- 片段：${text}`);
      assert.ok(!text.includes('querySecret'), `不得含 query：${text}`);
    }
    assert.ok(entry.path.includes('[redacted]'), `journal path 应抹掉运行期 key：${entry.path}`);
    assert.ok(entry.path.includes('sk-***'), `journal path 应抹掉 sk- 片段：${entry.path}`);
    assert.ok(body.includes('[redacted]'), `拒绝回显应抹掉运行期 key：${body}`);
    assert.match(body, /请求路径解码后含控制字符或反斜杠/);
  } finally {
    await h.cleanup();
  }
});

test('guard server：上游响应中途断流记 upstream_interrupted、aborted=false，可用性判失败', async () => {
  const upstreamSocketsClosed: Array<Promise<void>> = [];
  const h = await startHarness((_req, res) => {
    upstreamSocketsClosed.push(new Promise<void>((resolve) => res.on('close', () => resolve())));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n');
    // 上游写一帧后直接毁连接，不发完整流结束：客户端收到截断响应
    setTimeout(() => {
      res.socket?.destroy();
    }, 30);
  });
  try {
    try {
      const res = await fetch(`http://127.0.0.1:${h.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      await res.text();
    } catch {
      // 上游中途断流导致客户端 body 读取报错属预期
    }
    await Promise.all(upstreamSocketsClosed);
    await h.guard.close();

    const entries = await h.readRequests();
    assert.equal(entries.length, 1);
    const entry = entries[0];
    assert.ok(entry);
    assert.equal(entry.status, 200);
    assert.equal(entry.aborted, false, '上游断流不得伪装成客户端 aborted');
    assert.ok(
      entry.errors.some((e) => e.code === 'upstream_interrupted'),
      `errors 应含 upstream_interrupted：${JSON.stringify(entry.errors)}`,
    );
    assert.equal(h.samples.length, 1);
    assert.equal(h.samples[0]?.aborted, false);
    assert.equal(h.samples[0]?.upstreamInterrupted, true);
    const dims = computeDimensions(h.samples, null);
    assert.equal(dims.find((d) => d.id === 'availability')?.score, 0, '上游中途断流必须在可用性维度扣分');
  } finally {
    await h.cleanup();
  }
});

test('guard server：close() 等在途被强断请求的 finalize 完成后才返回，flush 不漏不重不落后', async () => {
  const h = await startHarness((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n');
    // 故意不结束响应，等待 guard.close() 的 closeAllConnections 强断
  });
  try {
    let firstChunkSeen!: () => void;
    const sawFirstChunk = new Promise<void>((resolve) => {
      firstChunkSeen = resolve;
    });
    const clientDone = (async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${h.port}/v1/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-4o', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        });
        const reader = res.body?.getReader();
        await reader?.read();
        firstChunkSeen();
        await reader?.read();
      } catch {
        // 服务端关闭连接导致客户端读取中止属预期
      }
    })();

    // 确定性同步点：客户端已读到首 chunk → 上游已响应且 guard 该 res 正在流式转发（未 writableEnded、未关闭）
    await sawFirstChunk;
    await h.guard.close();

    // 关键断言：无任何额外 sleep，close() 返回瞬间 finalize 必须已完成（修复前此处为 0，随后才异步补记）
    assert.equal(h.appendedRequestCount(), 1, 'close() 返回时在途请求已 append 一条 request 行');
    assert.equal(h.samples.length, 1, 'close() 返回时在途请求已入 scoreboard，随后 scoreboard.final() 必含该样本');
    await clientDone;
    await h.journal.flush();
    const entries = await h.readRequests();
    assert.equal(entries.length, 1, 'journal.flush 后落盘恰好一条 request，无重复 finalize');
  } finally {
    await h.cleanup();
  }
});

test('guard server：大写 HTTPS:// scheme 使用 https.request 而非误走 http.request 报协议不支持', async () => {
  // 无本地 CA 证书：正确走 https.request 会因连接拒绝或证书校验失败报网络错误，而绝不会报 Protocol "https:" not supported
  const h = await startHarness(
    (_req, res) => {
      res.end();
    },
    { upBaseUrl: 'HTTPS://127.0.0.1:1/v1' },
  );
  try {
    const res = await fetch(`http://127.0.0.1:${h.port}/v1/models`, {
      headers: { authorization: `Bearer ${KEY}` },
    });
    const body = await res.text();
    assert.equal(res.status, 502);
    assert.ok(!body.includes('not supported'), `不得走 http.request 导致 ERR_INVALID_PROTOCOL：${body}`);
  } finally {
    await h.cleanup();
  }
});

test('guard server：upBaseUrl 带首尾空白（CLI 已 trim，库调用直传亦兜底）仍走 https.request 而非误走 http.request', async () => {
  // 与上一条同理：正确走 https.request 只会报连接拒绝/证书错误，绝不会报 Protocol "https:" not supported
  const h = await startHarness(
    (_req, res) => {
      res.end();
    },
    { upBaseUrl: '  https://127.0.0.1:1/v1  ' },
  );
  try {
    const res = await fetch(`http://127.0.0.1:${h.port}/v1/models`, {
      headers: { authorization: `Bearer ${KEY}` },
    });
    const body = await res.text();
    assert.equal(res.status, 502);
    assert.ok(!body.includes('not supported'), `不得走 http.request 导致 ERR_INVALID_PROTOCOL：${body}`);
  } finally {
    await h.cleanup();
  }
});
