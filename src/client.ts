import { SseParser, parseStreamPayload, extractText, extractErrorMessage, validateUsage, type ToolCallDelta } from './sse.js';
import { estimateMessageTokens } from './tokens.js';
import { redactSecrets } from './redact.js';
import type {
  ChatRequest,
  ChatResult,
  ClientOptions,
  OpenAIClient,
  RequestProgressEvent,
  ToolCall,
  Usage,
  UsageRejection,
} from './types.js';

const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);
/**
 * 网关层明确拒绝的状态：请求未进入推理（503 system cpu overloaded / 429 限流即典型），
 * 通常不计费，故仅这类失败后的重试不判为计费污染。408/409/500/502/504
 * 可能服务端已执行并计费（POST 非幂等），保持污染口径。
 * 超时/网络错误（status=0）**不在** RETRYABLE_STATUS 内：单次尝试即返回、绝不重试
 * （避免对可能已计费的请求盲目重发；需要重试请调大 --timeout 或重跑整轮）。
 */
const GATEWAY_REJECTED_STATUS = new Set([429, 503]);
/** Retry-After 采纳上限：端点要求等待超过 5s 时不傻等（按本地退避节奏继续，宁可少样本不拖死审计）。 */
const RETRY_AFTER_CAP_MS = 5000;
/** httpRetries 缺省（未显式提供时）：与旧行为（=retries）不同，独立给 2 → 最多 3 次尝试。 */
const DEFAULT_HTTP_RETRIES = 2;
/** 运行级重试总预算缺省：防止端点整体过载时重试放大请求量、反而延长过载窗口。 */
const DEFAULT_RETRY_BUDGET = 24;

/** 额度耗尽（区别于普通限流）：命中后整个审计熔断，避免继续空发请求与输出碎片化证据。 */
const QUOTA_EXHAUSTED =
  /quota[_\s-]?(exceeded|exhausted)|key quota|insufficient[_\s-]?(quota|balance)|exceeded your current quota|余额不足|欠费|额度(不足|耗尽)/i;

export function isQuotaExhaustion(status: number, error: string | null): boolean {
  if (error === null || !QUOTA_EXHAUSTED.test(error)) return false;
  return status === 200 || status === 402 || status === 403 || status === 429;
}

/** 审计专用：配额已确认耗尽后继续调用时抛出，runner 据此立即中止当前维度（不再累积假失败证据）。 */
export class QuotaExhaustedError extends Error {
  constructor(readonly detail: string) {
    super(`quota exhausted: ${detail}`);
    this.name = 'QuotaExhaustedError';
  }
}

export function createClient(options: ClientOptions): OpenAIClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const chatUrl = `${baseUrl}/chat/completions`;
  let seq = 0;
  let quotaError: string | null = null;
  // 运行级重试总预算（跨所有请求共享）：防止端点整体过载时重试放大请求量、反而延长过载窗口
  let retryBudgetLeft = Math.max(0, options.retryBudget ?? DEFAULT_RETRY_BUDGET);

  function emit(event: RequestProgressEvent): void {
    const callback = options.onRequest;
    if (callback === undefined) return;
    try {
      callback(event);
    } catch {
      // 进度展示失败不得影响审计
    }
  }

  async function chat(req: ChatRequest): Promise<ChatResult> {
    seq += 1;
    const requestSeq = seq;
    if (quotaError !== null) {
      // 配额已确认耗尽：审计路径立即中止当前维度；其余调用方（guard 等）仍收到可处理的 429 结果。
      if (options.abortOnQuota === true) throw new QuotaExhaustedError(quotaError);
      return errorResult(`quota exhausted（熔断：后续请求未发送）：${quotaError}`, 429, 0);
    }
    // 仅在启用进度回调时估算（guard 代理等无回调路径不做额外的全文扫描）；
    // 估算失败只丢进度里的约数，绝不影响审计本身。
    let promptTokensEstimate: number | undefined;
    if (options.onRequest !== undefined) {
      try {
        promptTokensEstimate = estimateMessageTokens(req.messages);
      } catch {
        promptTokensEstimate = undefined;
      }
    }
    let lastResult: ChatResult | null = null;
    // 端点兼容：部分网关拒绝 temperature 参数（400 参数校验错）。校验失败不进入推理、不计费，
    // 故去参重发一次（不占 httpRetries/retries 预算、不构成计费污染）；成功后在结果上留披露标志。
    let effectiveReq: ChatRequest = req;
    let temperatureDropped = false;
    // 计费污染标记（请求级粘性，一旦置真不再复位）：200（哪怕空正文）或「可能已执行」的
    // 408/409/500/502/504 之后才重试 → true；仅 429/503（网关层拒绝、未进入
    // 推理、通常不计费）后的重试保持 false。超时/网络错误（status=0）不重试，故不涉及此标记。
    // billing 据此区分「可能重复计费」与「上游抖动」。
    let contaminating = false;
    let httpRetriesLeft = Math.max(0, options.httpRetries ?? DEFAULT_HTTP_RETRIES);
    let emptyRetriesLeft = Math.max(0, options.retries);
    let retryAfterPendingMs: number | null = null;
    for (let attempt = 1; ; attempt += 1) {
      if (attempt > 1) {
        // Retry-After 优先（429/503 时端点给出的等待建议），超过 5s 上限按上限等待；
        // 其余按本地指数退避。两者都加抖动避免并发重试踩同一节拍。
        const waitMs = retryAfterPendingMs !== null
          ? Math.max(250, Math.min(RETRY_AFTER_CAP_MS, retryAfterPendingMs)) + Math.floor(Math.random() * 250)
          : backoffMs(attempt);
        retryAfterPendingMs = null;
        await sleep(waitMs);
      }
      emit({ seq: requestSeq, attempt, kind: 'start', promptTokensEstimate });
      lastResult = sanitizeResult(await attemptChat(chatUrl, options, effectiveReq), options.apiKey);
      if (
        !temperatureDropped &&
        !lastResult.ok &&
        lastResult.status === 400 &&
        effectiveReq.temperature !== undefined &&
        /temperature/i.test(lastResult.error ?? '')
      ) {
        const { temperature: _dropped, ...rest } = effectiveReq;
        effectiveReq = rest as ChatRequest;
        temperatureDropped = true;
        lastResult = sanitizeResult(await attemptChat(chatUrl, options, effectiveReq), options.apiKey);
      }
      // 记录实际尝试次数：计费探针用它识别「审计窗口内存在重试」的重复计费风险
      lastResult.attempts = attempt + (temperatureDropped ? 1 : 0);
      lastResult.temperatureDropped = temperatureDropped;
      lastResult.contaminatingRetry = contaminating;
      lastResult.retryAfterMs = lastResult.retryAfterMs ?? null;
      if (isQuotaExhaustion(lastResult.status, lastResult.error)) {
        quotaError = lastResult.error;
      }
      emit({
        seq: requestSeq,
        attempt,
        kind: 'end',
        status: lastResult.status,
        ok: lastResult.ok,
        durationMs: lastResult.durationMs,
        promptTokens: lastResult.usage?.prompt_tokens ?? null,
        error: lastResult.error,
      });
      // 配额耗尽不是抖动：立即返回，不消耗重试预算。
      if (quotaError !== null) return lastResult;
      // 可重试分类（各自独立预算，运行级总预算兜底防放大）：
      // ① 非 ok 且状态码在白名单 → 扣 httpRetries 预算。429/503 为网关层拒绝（未进入推理），
      //    不污染计费口径并优先采纳 Retry-After；408/409/500/502/504 可能已执行 → 污染。
      //    超时/网络错误（status=0）不在白名单：单次尝试即返回（不重试）。
      // ② 200 空正文（空流/空 content）→ 扣 retries 预算，可能已按 prompt 计费 → 污染。
      //    finish_reason=length 的截断不在此重试（由探针升预算处理）。
      // ③ 其余错误绝不重试。attempts 如实递增。
      let retryable = false;
      let contaminationOnRetry = false;
      if (!lastResult.ok && RETRYABLE_STATUS.has(lastResult.status)) {
        if (GATEWAY_REJECTED_STATUS.has(lastResult.status)) {
          if (lastResult.retryAfterMs !== null) retryAfterPendingMs = lastResult.retryAfterMs;
        } else {
          contaminationOnRetry = true;
        }
        retryable = httpRetriesLeft > 0;
      } else if (
        lastResult.ok &&
        req.retryEmpty !== false &&
        (lastResult.error === 'empty stream' || isRetryableEmpty(lastResult))
      ) {
        contaminationOnRetry = true;
        retryable = emptyRetriesLeft > 0;
      }
      if (!retryable || retryBudgetLeft <= 0) {
        lastResult.contaminatingRetry = contaminating;
        return lastResult;
      }
      if (contaminationOnRetry) contaminating = true;
      retryBudgetLeft -= 1;
      if (lastResult.ok) emptyRetriesLeft -= 1;
      else httpRetriesLeft -= 1;
    }
  }

  return {
    baseUrl: options.baseUrl,
    chat,
    quotaExhausted: () => quotaError !== null,
    quotaMessage: () => quotaError,
  };
}

/**
 * 边界脱敏：错误文本、原始响应体、上游可控元数据与响应头可能被回显凭据（authorization 头、
 * sk- 形态 key、JSON 凭据字段），这些字符串会进入 finding、证据与可分享报告，故在 client 边界统一抹掉；
 * 正文/推理/工具调用/logprobs 保持原样（探测语义依赖）；运行期 key 走 runtimeSecrets：
 * 短 key 也必须抹，短串只替换独立词边界处。
 */
function sanitizeResult(result: ChatResult, apiKey: string): ChatResult {
  const options = { runtimeSecrets: [apiKey] };
  const clean = (value: string | null): string | null => (value === null ? null : redactSecrets(value, [], options));
  const error = clean(result.error);
  const raw = result.raw === '' ? '' : redactSecrets(result.raw, [], options);
  const model = clean(result.model);
  const responseId = result.responseId === undefined ? undefined : clean(result.responseId);
  const systemFingerprint = result.systemFingerprint === undefined ? undefined : clean(result.systemFingerprint);
  const finishReason = clean(result.finishReason);
  const headers: Record<string, string> | undefined = result.responseHeaders === undefined ? undefined : {};
  let headersChanged = false;
  for (const [name, value] of Object.entries(result.responseHeaders ?? {})) {
    const redacted = redactSecrets(value, [], options);
    headers![name] = redacted;
    if (redacted !== value) headersChanged = true;
  }
  if (
    error === result.error &&
    raw === result.raw &&
    model === result.model &&
    responseId === result.responseId &&
    systemFingerprint === result.systemFingerprint &&
    finishReason === result.finishReason &&
    !headersChanged
  ) {
    return result;
  }
  return {
    ...result,
    error,
    raw,
    model,
    responseId,
    systemFingerprint,
    finishReason,
    responseHeaders: headersChanged ? headers : result.responseHeaders,
  };
}

/** HTTP 200 但没有任何可用正文/工具调用：属于可重试的空产出；finish_reason=length 是截断，不在此列。 */
function isRetryableEmpty(result: ChatResult): boolean {
  if (!result.ok || result.finishReason === 'length') return false;
  if (result.reasoning !== null && result.reasoning.trim() !== '') return false;
  return result.text.trim() === '' && result.toolCalls.length === 0;
}

async function attemptChat(url: string, options: ClientOptions, req: ChatRequest): Promise<ChatResult> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  // retryEmpty 是本地重试开关，置 undefined 后 JSON.stringify 会省略，绝不发给上游。
  const body = JSON.stringify({ ...req, retryEmpty: undefined, stream: req.stream === true });
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${options.apiKey}`,
        accept: req.stream === true ? 'text/event-stream' : 'application/json',
      },
      body,
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorText = await safeReadBody(response);
      return errorResult(
        `HTTP ${response.status}: ${truncate(errorText, 500)}`,
        response.status,
        Date.now() - started,
        '',
        parseRetryAfterMs(response.headers.get('retry-after')),
        evidenceResponseHeaders(response),
      );
    }

    // 端点兼容：部分中转站无视 stream:false 强制回 SSE（实测 new-api 网关即如此）。
    // 按响应实际 content-type 分派解析器，否则非流式探针 JSON.parse 整轮失败、审计全灭；
    // 「请求非流式却被强制流式」本身是端点 spec 违规，由调用方（guard/ttft 的观测）另行记录。
    const contentType = response.headers.get('content-type') ?? '';
    const responseHeaders = evidenceResponseHeaders(response);
    if (req.stream === true || contentType.includes('text/event-stream')) {
      return await readStream(response, started, responseHeaders, controller.signal);
    }
    return await readJson(response, started, responseHeaders);
  } catch (error) {
    const durationMs = Date.now() - started;
    // 错误四分类：timeout / network / HTTP <status> / invalid JSON，让 stderr 与 finding 一眼可分辨
    if (isAbortError(error, controller)) {
      return errorResult(`timeout：${options.timeoutMs}ms 超时（含流式总时长）`, 0, durationMs);
    }
    const message = error instanceof Error ? error.message : String(error);
    return errorResult(`network：${message}`, 0, durationMs);
  } finally {
    clearTimeout(timer);
  }
}

function isAbortError(error: unknown, controller: AbortController): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true;
  const reason: unknown = controller.signal.reason;
  return reason instanceof Error && reason.name === 'AbortError';
}

async function readJson(
  response: Response,
  started: number,
  responseHeaders: Record<string, string>,
): Promise<ChatResult> {
  const raw = await response.text();
  const durationMs = Date.now() - started;
  const parsed = parseChatCompletionJson(raw, response.status, durationMs, responseHeaders);
  if (parsed !== null) return parsed;
  // HTTP 200 却返回 `{"error":{...}}`（中转站欠费/限流/上游熔断的常见形态）：按请求失败处理，
  // 否则会被当成「成功但空正文」，探针据此指控「未发起工具调用 / 内容不可读」= 诬告。
  const upstreamError = upstreamErrorMessage(raw);
  if (response.ok && upstreamError !== null) {
    return errorResult(
      `upstream error payload（HTTP ${response.status}）：${upstreamError}`,
      response.status,
      durationMs,
      '',
      null,
      responseHeaders,
    );
  }
  // 端点兼容（与 readStream 的零信号回退对称）：部分中转站把 SSE 流标成 application/json，
  // JSON.parse 必然失败 → 整轮探针全废（实测「invalid JSON response: data: {...}」）。
  // 门槛收紧到「HTTP 2xx + 响应体确有 data: 行」：非 2xx 的网关错误体一律走原 errorResult
  // （否则会被伪装成 ok 响应、绕过探针的 reject/error 分级）；event:/id:/retry: 不作触发条件，
  // 因为它们在畸形 JSON 里也容易出现。正常 JSON 与真实畸形响应行为不变。
  if (response.ok && /^\s*data:/m.test(raw)) {
    const sse = parseSseBody(raw, response.status, durationMs, responseHeaders);
    if (sse !== null) return sse;
  }
  return errorResult(
    `invalid JSON response: ${truncate(raw, 300)}`,
    response.status,
    durationMs,
    '',
    null,
    responseHeaders,
    raw.slice(0, 16384),
  );
}

/** 从「整份已读响应体」提取上游错误载荷（宽容：允许前后空白/多行文本包裹的 JSON）。 */
function upstreamErrorMessage(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    return extractErrorMessage(parsed);
  } catch {
    return null;
  }
}

/** 解析「已被完整读取」的 SSE 响应体；零信号（无正文/推理/工具调用/finish_reason）返回 null。 */
function parseSseBody(
  raw: string,
  status: number,
  durationMs: number,
  responseHeaders: Record<string, string> = {},
): ChatResult | null {
  const parser = new SseParser();
  const agg = createSseAggregate();
  applySseEvents(agg, parser.feed(raw));
  applySseEvents(agg, parser.end());
  const upstreamError = agg.errorMessage;
  if (upstreamError !== null) {
    // 与 readStream / parseChatCompletionJson 同口径：错误载荷优先于残缺正文——样本判失败并把已收正文留作 partial 证据。
    // 旧实现只在「零信号」时报错，有正文信号时静默吞掉 error（ok:true）：配额耗尽检测因此失效（error 为 null），
    // 质量探针还会把上游中断后的残句计入分母判错 = 诬告。
    const partial = [agg.text, agg.reasoning].filter((part) => part.length > 0).join(' ');
    return errorResult(`upstream error payload（HTTP ${status}）：${upstreamError}`, status, durationMs, partial, null, responseHeaders);
  }
  if (!hasSseSignal(agg)) return null;
  // 与 readStream 同口径：已有正文/推理/工具增量，却既无 finish_reason 也无 [DONE] → 连接在终止帧前关闭，
  // 属截断流而非成功响应（半截回答不能当成功进入质量首答等分母），保留 partial 供人工复核。
  if (agg.finishReason === null && !agg.sawDone) {
    const partial = [agg.text, agg.reasoning].filter((part) => part.length > 0).join(' ');
    return errorResult(
      'stream ended without finish_reason or [DONE]（连接可能被截断）',
      status,
      durationMs,
      partial,
      null,
      responseHeaders,
      raw.slice(0, 16384),
    );
  }
  // raw 与流式路径同口径（仅供人工复核的截断原文，16KB 上限），ttftMs=null 表示「整体读取、无 TTFT 观测」
  return buildStreamResult(agg, status, durationMs, null, raw.slice(0, 16384), responseHeaders);
}

/**
 * 解析 chat.completion 形状的 JSON 响应体。
 * 返回 null 表示「不是可解析的 chat.completion JSON」（非法 JSON / 无 choices），
 * 调用方据此区分「解析失败」与「SSE 路径的 JSON 回退无信号」。
 */
function parseChatCompletionJson(
  raw: string,
  status: number,
  durationMs: number,
  responseHeaders: Record<string, string> = {},
): ChatResult | null {
  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsedUnknown !== 'object' || parsedUnknown === null || Array.isArray(parsedUnknown)) return null;
  const parsed = parsedUnknown as Record<string, unknown>;
  if (!Array.isArray(parsed['choices'])) return null;
  const rawChoice: unknown = parsed['choices'][0];
  if (rawChoice !== undefined && (typeof rawChoice !== 'object' || rawChoice === null || Array.isArray(rawChoice))) {
    return null;
  }
  const choice = rawChoice as Record<string, unknown> | undefined;
  const message = choice && typeof choice['message'] === 'object' && choice['message'] !== null
    ? (choice['message'] as Record<string, unknown>)
    : {};
  const text = extractText(message['content']);
  const reasoning = extractText(message['reasoning_content']) + extractText(message['reasoning']);
  const finishReason = choice && typeof choice['finish_reason'] === 'string' ? (choice['finish_reason'] as string) : null;
  const { usage, reason } = validateUsage(parsed['usage']);
  const toolCalls = extractToolCalls(message['tool_calls']);
  const errorMessage = extractErrorMessage(parsed);
  // HTTP 200 + error 载荷 + 空 choices（欠费/熔断的常见形态）：按请求失败处理，
  // 否则「成功但空正文」会被探针读成「未发起工具调用」「内容不可读」= 诬告。
  // 有正文/推理/工具调用时保留有效证据（error 仅作附注，不推翻已产出的内容）。
  if (errorMessage !== null) {
    // 上游错误载荷 + 残缺正文：判为失败并把正文留作 partial 证据 —— 上层（质量题/检索）
    // 会把 !ok 的样本剔除分母，避免把「上游中断后的残句」当成模型答错（层 3 审查必修项）。
    const partial = [text, reasoning ?? ''].join(' ').trim();
    return errorResult(`upstream error payload（HTTP ${status}）：${errorMessage}`, status, durationMs, partial, null, responseHeaders);
  }
  return {
    ok: true,
    status,
    finishReason,
    model: typeof parsed['model'] === 'string' && parsed['model'] !== '' ? (parsed['model'] as string) : null,
    responseId: typeof parsed['id'] === 'string' && parsed['id'] !== '' ? parsed['id'] : null,
    systemFingerprint:
      typeof parsed['system_fingerprint'] === 'string' && parsed['system_fingerprint'] !== ''
        ? parsed['system_fingerprint']
        : null,
    responseHeaders,
    logprobs: choice && 'logprobs' in choice ? choice['logprobs'] : null,
    text,
    reasoning: reasoning.length > 0 ? reasoning : null,
    usage,
    usageRejected: reason,
    attempts: 1,
    contaminatingRetry: false,
    retryAfterMs: null,
    toolCalls,
    ttftMs: null,
    durationMs,
    error: null,
    raw,
  };
}

interface SseAggregate {
  text: string;
  reasoning: string;
  usage: Usage | null;
  usageRejected: UsageRejection | null;
  finishReason: string | null;
  sawDone: boolean;
  model: string | null;
  responseId: string | null;
  systemFingerprint: string | null;
  logprobs: unknown | null;
  errorMessage: string | null;
  toolAcc: Map<number, { id: string; name: string; args: string }>;
}

function createSseAggregate(): SseAggregate {
  return {
    text: '',
    reasoning: '',
    usage: null,
    usageRejected: null,
    finishReason: null,
    sawDone: false,
    model: null,
    responseId: null,
    systemFingerprint: null,
    logprobs: null,
    errorMessage: null,
    toolAcc: new Map(),
  };
}

/** 累积 SSE 事件；onFirstDelta 用于流式路径打 TTFT 时间戳（整体读取的 JSON 误标路径不传）。 */
function applySseEvents(agg: SseAggregate, events: Array<{ data: string }>, onFirstDelta?: () => void): void {
  for (const event of events) {
    if (event.data === '[DONE]') {
      agg.sawDone = true;
      continue;
    }
    const chunk = parseStreamPayload(event.data);
    if (!chunk) continue;
    const deltaText = chunk.contentDelta;
    const deltaReasoning = chunk.reasoningDelta;
    const hasToolDelta = chunk.toolCallDeltas.length > 0;
    if (onFirstDelta !== undefined && (deltaText.length > 0 || deltaReasoning.length > 0 || hasToolDelta)) onFirstDelta();
    agg.text += deltaText;
    agg.reasoning += deltaReasoning;
    if (chunk.model !== null) agg.model = chunk.model;
    if (chunk.responseId !== null) agg.responseId = chunk.responseId;
    if (chunk.systemFingerprint !== null) agg.systemFingerprint = chunk.systemFingerprint;
    if (chunk.logprobs !== null) agg.logprobs = mergeLogprobs(agg.logprobs, chunk.logprobs);
    if (chunk.errorMessage !== null) agg.errorMessage = chunk.errorMessage;
    if (chunk.usage) {
      agg.usage = chunk.usage;
      agg.usageRejected = null;
    } else if (chunk.usageReason !== null) {
      agg.usageRejected = chunk.usageReason;
    }
    if (chunk.finishReason) agg.finishReason = chunk.finishReason;
    for (const delta of chunk.toolCallDeltas) mergeToolDelta(agg.toolAcc, delta);
  }
}

/** 累积的 logprobs 条目上限：只用于首 token 比较与证据留存，超出部分丢弃（防畸形上游把证据撑爆）。 */
const MAX_MERGED_LOGPROB_ENTRIES = 64;

/**
 * 有界拼接：先各自截断再拼接，绝不对上游数组做全量展开
 * （旧实现 `[...prev, ...curr].slice(0, 64)` 会先物化两个无界数组，畸形上游可借此阻塞事件循环/撑爆内存）。
 */
function concatBounded(before: unknown[], after: unknown[]): unknown[] {
  if (before.length >= MAX_MERGED_LOGPROB_ENTRIES) return before.slice(0, MAX_MERGED_LOGPROB_ENTRIES);
  const room = MAX_MERGED_LOGPROB_ENTRIES - before.length;
  return before.concat(after.slice(0, room));
}

/** 对任意形态的 logprobs 载荷施加同一 64 条上限（首块/单块/形状不匹配都不例外）。 */
function boundLogprobsShape(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record['content'])) {
    return { ...record, content: (record['content'] as unknown[]).slice(0, MAX_MERGED_LOGPROB_ENTRIES) };
  }
  if (Array.isArray(record['tokens'])) {
    const bounded: Record<string, unknown> = { ...record };
    for (const key of ['tokens', 'token_logprobs', 'top_logprobs', 'text_offset'] as const) {
      const entries = record[key];
      if (Array.isArray(entries)) bounded[key] = entries.slice(0, MAX_MERGED_LOGPROB_ENTRIES);
    }
    return bounded;
  }
  return value;
}

/**
 * 合并多个 SSE chunk 的 logprobs：流式每个 chunk 只带本 chunk 的 token，
 * 旧实现整对象覆盖（`agg.logprobs = chunk.logprobs`）会丢掉除最后一个 chunk 外的全部 token，
 * 使「首个非空白 token」退化为末 token（主/参考一侧流式一侧 JSON 时更会跨位置比较）。
 * OpenAI 形态按 `content` 顺序拼接；legacy 形态按 tokens/token_logprobs/top_logprobs/text_offset 同步拼接；
 * 形状不匹配时退回「取后者」（保持旧行为）。所有返回路径都受 64 条上限约束。
 */
function mergeLogprobs(previous: unknown | null, next: unknown): unknown {
  if (previous === null || previous === undefined) return boundLogprobsShape(next);
  if (typeof previous !== 'object' || typeof next !== 'object' || previous === null || next === null) {
    return boundLogprobsShape(next);
  }
  const prev = previous as Record<string, unknown>;
  const curr = next as Record<string, unknown>;
  if (Array.isArray(prev['content']) && Array.isArray(curr['content'])) {
    return { ...curr, content: concatBounded(prev['content'] as unknown[], curr['content'] as unknown[]) };
  }
  if (Array.isArray(prev['tokens']) && Array.isArray(curr['tokens'])) {
    const merged: Record<string, unknown> = { ...curr };
    for (const key of ['tokens', 'token_logprobs', 'top_logprobs', 'text_offset'] as const) {
      const before = prev[key];
      const after = curr[key];
      if (Array.isArray(before) && Array.isArray(after)) {
        merged[key] = concatBounded(before, after);
      }
    }
    return merged;
  }
  return boundLogprobsShape(next);
}

function hasSseSignal(agg: SseAggregate): boolean {
  return agg.finishReason !== null || agg.text.length > 0 || agg.reasoning.length > 0 || agg.toolAcc.size > 0;
}

function buildStreamResult(
  agg: SseAggregate,
  status: number,
  durationMs: number,
  ttftMs: number | null,
  raw = '',
  responseHeaders: Record<string, string> = {},
): ChatResult {
  const toolCalls: ToolCall[] = [...agg.toolAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, acc]) => ({
      id: acc.id || `call_${index}`,
      type: 'function' as const,
      function: { name: acc.name, arguments: acc.args },
    }))
    .filter((call) => call.function.name.length > 0);
  return {
    ok: true,
    status,
    finishReason: agg.finishReason,
    model: agg.model,
    responseId: agg.responseId,
    systemFingerprint: agg.systemFingerprint,
    responseHeaders,
    logprobs: agg.logprobs,
    text: agg.text,
    reasoning: agg.reasoning.length > 0 ? agg.reasoning : null,
    usage: agg.usage,
    usageRejected: agg.usage !== null ? null : (agg.usageRejected ?? 'missing'),
    attempts: 1,
    contaminatingRetry: false,
    retryAfterMs: null,
    toolCalls,
    ttftMs,
    durationMs,
    // 'empty stream' 仅在既无 finish_reason 也无任何内容/推理/工具调用时报——
    // thinking 模型推理占满预算（content 空 + finish_reason='length'）是合法响应，不是空流；
    // 纯 reasoning 增量（即使 finish_reason 缺失）说明端点有产出，同样不算空流。
    error: agg.finishReason === null && agg.text.length === 0 && agg.reasoning.length === 0 && toolCalls.length === 0 ? 'empty stream' : null,
    raw,
  };
}

async function readStream(
  response: Response,
  started: number,
  responseHeaders: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<ChatResult> {
  const reader = response.body?.getReader();
  if (!reader) {
    return errorResult('response has no body', response.status, Date.now() - started, '', null, responseHeaders);
  }
  const decoder = new TextDecoder();
  const parser = new SseParser();
  let ttftMs: number | null = null;
  const agg = createSseAggregate();
  const rawParts: string[] = [];
  let rawLen = 0;
  // 原始响应体（上限 64KB）：仅供「SSE 零信号时按 JSON 解析」的端点兼容回退使用
  const bodyParts: string[] = [];
  let bodyLen = 0;

  const handle = (events: Array<{ data: string }>): void => {
    for (const event of events) {
      if (event.data === '[DONE]') continue;
      if (rawLen < 16384) {
        rawParts.push(event.data);
        rawLen += event.data.length;
      }
    }
    applySseEvents(agg, events, () => {
      if (ttftMs === null) ttftMs = Date.now() - started;
    });
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const decoded = decoder.decode(value, { stream: true });
      if (bodyLen < 65536) {
        bodyParts.push(decoded);
        bodyLen += decoded.length;
      }
      handle(parser.feed(decoded));
    }
    // EOF flush：放出解码器内部残留字节（截断在多字节字符中途时补 U+FFFD 交解析器，不静默吞掉）
    const tail = decoder.decode();
    if (tail.length > 0) {
      if (bodyLen < 65536) {
        bodyParts.push(tail);
        bodyLen += tail.length;
      }
      handle(parser.feed(tail));
    }
    handle(parser.end());
  } catch (error) {
    // 超时 abort / 连接中断时保留已累积的正文与推理：否则探针只看到「timeout 且零产出」，
    // 把「已收到的部分回答」当成空响应，连带丢失 usage 与 TTFT 观测。
    const partial = [agg.text, agg.reasoning].filter((part) => part.length > 0).join(' ');
    const message = error instanceof Error ? error.message : String(error);
    const aborted = signal?.aborted === true || (error instanceof Error && error.name === 'AbortError');
    return errorResult(
      aborted ? 'timeout：流式读取被超时中止（已保留已收到的部分正文）' : `network：流式读取中断（${message}）`,
      response.status,
      Date.now() - started,
      partial,
      null,
      responseHeaders,
    );
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 异常流释放锁失败不影响结果返回
    }
  }

  // HTTP 200 + 纯 error 事件流（欠费/限流/上游熔断）：按请求失败处理，避免「空正文」被当成
  // 「未发起工具调用」「内容不可读」等诬告。
  if (agg.errorMessage !== null) {
    // 同上：错误载荷优先于残缺 delta，正文留作 partial 证据但样本判失败。
    // 注意：agg 是累积对象，extractText(agg) 只会得到空串；必须显式拼接已收正文/推理增量。
    const partial = [agg.text, agg.reasoning].filter((part) => part.length > 0).join(' ');
    return errorResult(`upstream error payload（HTTP ${response.status}）：${agg.errorMessage}`, response.status, Date.now() - started, partial, null, responseHeaders);
  }

  if (!hasSseSignal(agg)) {
    // 端点兼容：部分中转站对 stream:false 也回 text/event-stream，却把整份 chat.completion
    // JSON 当作「一个不带 data: 前缀的行」发过来——SSE 解析器识别不出任何事件，会误报
    // 'empty stream'，把可用证据全丢掉（identity/quality 退化为 N/A、billing 误判缺 usage）。
    // 仅在 SSE 零信号（无 finish_reason/正文/推理/工具调用）时回退解析原始体，
    // 正常 SSE 与正常 JSON 路径行为完全不变；回退也拿不到信号则维持原 'empty stream'。
    const fallback = parseChatCompletionJson(bodyParts.join(''), response.status, Date.now() - started, responseHeaders);
    if (fallback !== null) return fallback;
  }

  // SSE 已有正文/推理/工具增量，却既无 finish_reason 也无 [DONE]：连接在完整终止帧前关闭，
  // 属于截断流而非成功响应。绝不能因为「有正文」就把半截回答当成功（会污染 ttft 等探针）。
  if (hasSseSignal(agg) && agg.finishReason === null && !agg.sawDone) {
    const partial = [agg.text, agg.reasoning].filter((part) => part.length > 0).join(' ');
    return errorResult(
      'stream ended without finish_reason or [DONE]（连接可能被截断）',
      response.status,
      Date.now() - started,
      partial,
      null,
      responseHeaders,
    );
  }

  return buildStreamResult(agg, response.status, Date.now() - started, ttftMs, rawParts.join('\n'), responseHeaders);
}

function mergeToolDelta(acc: Map<number, { id: string; name: string; args: string }>, delta: ToolCallDelta): void {
  const existing = acc.get(delta.index) ?? { id: '', name: '', args: '' };
  if (delta.id) existing.id = delta.id;
  if (delta.name) existing.name = delta.name;
  if (delta.arguments) existing.args += delta.arguments;
  acc.set(delta.index, existing);
}

function extractToolCalls(value: unknown): ToolCall[] {
  if (!Array.isArray(value)) return [];
  const calls: ToolCall[] = [];
  for (const rawTc of value as unknown[]) {
    // 元素可能是 null / 非对象（畸形响应）：直接读 tc['function'] 会抛 TypeError 毁掉整条响应，必须跳过。
    if (typeof rawTc !== 'object' || rawTc === null || Array.isArray(rawTc)) continue;
    const tc = rawTc as Record<string, unknown>;
    const fn = typeof tc['function'] === 'object' && tc['function'] !== null
      ? (tc['function'] as Record<string, unknown>)
      : {};
    if (typeof fn['name'] !== 'string') continue;
    calls.push({
      id: typeof tc['id'] === 'string' ? tc['id'] : `call_${calls.length}`,
      type: 'function',
      function: {
        name: fn['name'],
        arguments: typeof fn['arguments'] === 'string' ? fn['arguments'] : JSON.stringify(fn['arguments'] ?? {}),
      },
    });
  }
  return calls;
}

async function safeReadBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function errorResult(
  message: string,
  status = 0,
  durationMs = 0,
  partialText = '',
  retryAfterMs: number | null = null,
  responseHeaders: Record<string, string> = {},
  raw = '',
): ChatResult {
  return {
    ok: false,
    status,
    finishReason: null,
    model: null,
    responseId: null,
    systemFingerprint: null,
    responseHeaders,
    logprobs: null,
    text: partialText,
    reasoning: null,
    usage: null,
    usageRejected: null,
    attempts: 1,
    contaminatingRetry: false,
    retryAfterMs,
    toolCalls: [],
    ttftMs: null,
    durationMs,
    error: message,
    raw,
  };
}

/** 解析 Retry-After 响应头（仅秒数形式；HTTP-date 含字母、非法值、负值一律返回 null 不采纳）。 */
const EVIDENCE_RESPONSE_HEADERS = ['x-request-id', 'request-id', 'openai-version', 'server', 'cf-ray'] as const;

/** Keep only protocol-relevant, non-sensitive headers. Never persist auth/cookie headers. */
function evidenceResponseHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of EVIDENCE_RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null && value.trim() !== '') headers[name] = value.trim().slice(0, 512);
  }
  return headers;
}

function parseRetryAfterMs(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === '' || /[a-zA-Z]/.test(trimmed)) return null;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.round(seconds * 1000);
}

function backoffMs(attempt: number): number {
  const base = Math.min(8000, 500 * Math.pow(2, attempt - 1));
  return base + Math.floor(Math.random() * 250);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}
