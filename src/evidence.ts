import type { ChatResult, EvidenceEndpoint, EvidenceRecord, EvidenceRecorder, ProbeId } from './types.js';

export function createEvidenceRecorder(): EvidenceRecorder {
  const records: EvidenceRecord[] = [];
  const index = new Map<string, EvidenceRecord>();
  let counter = 0;

  return {
    record(entry: Omit<EvidenceRecord, 'id' | 'ts'>): EvidenceRecord {
      counter += 1;
      const id = `ev-${String(counter).padStart(3, '0')}`;
      const record: EvidenceRecord = { ...entry, id, ts: new Date().toISOString() };
      records.push(record);
      index.set(id, record);
      return record;
    },
    all(): EvidenceRecord[] {
      return [...records];
    },
    byId(id: string): EvidenceRecord | undefined {
      return index.get(id);
    },
    size(): number {
      return records.length;
    },
  };
}

export interface EvidenceInput {
  probe: ProbeId;
  label: string;
  /** 缺省 main；参考端点请求必须显式标 reference，否则会被计入主端点汇总/费用估算。 */
  endpoint?: EvidenceEndpoint;
  request: {
    model: string;
    stream: boolean;
    temperature?: number | null;
    maxTokens?: number | null;
    messages: Array<{ content: unknown }>;
  };
  result: ChatResult;
}

const PREVIEW_CHARS = 800;
const TAIL_PREVIEW_CHARS = 400;
const RAW_LIMIT = 8192;
/** logprobs 结构化载荷的序列化上限：正常 2 token × top5 只有几百字节，超限说明上游给了畸形大载荷。 */
const LOGPROBS_JSON_LIMIT = 8192;

/**
 * 约束 logprobs 证据体积：正常载荷原样保留；超限或无法序列化（循环引用等）时退化为带预览的占位对象，
 * 避免畸形上游把单条证据撑到 MB 级（报告四件套与内存都会被放大）。
 */
function boundLogprobs(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? '';
  } catch {
    return { __truncated: true, reason: 'unserializable' };
  }
  if (serialized.length <= LOGPROBS_JSON_LIMIT) return value;
  return { __truncated: true, jsonPreview: `${serialized.slice(0, LOGPROBS_JSON_LIMIT)}…` };
}

/** 按 code point 计数（不物化数组）：raw 可达 MB 级，Array.from 会额外分配等量内存。 */
function codePointLength(text: string): number {
  let count = 0;
  for (const _char of text) count += 1;
  return count;
}

export function recordCall(recorder: EvidenceRecorder, input: EvidenceInput): EvidenceRecord {
  const { request, result } = input;
  const lastMessage = request.messages[request.messages.length - 1];
  const lastText = renderContent(lastMessage?.content);
  const totalChars = request.messages.reduce((acc, message) => acc + renderContent(message.content).length, 0);
  return recorder.record({
    probe: input.probe,
    endpoint: input.endpoint ?? 'main',
    label: input.label,
    request: {
      model: request.model,
      stream: request.stream,
      temperature: request.temperature ?? null,
      maxTokens: request.maxTokens ?? null,
      messageCount: request.messages.length,
      lastUserPreview: truncate(lastText, PREVIEW_CHARS),
      lastUserTailPreview: lastText.length > PREVIEW_CHARS ? truncateTail(lastText, TAIL_PREVIEW_CHARS) : '',
      lastUserChars: lastText.length,
      totalChars,
    },
    response: {
      status: result.status,
      model: result.model,
      responseId: result.responseId ?? null,
      systemFingerprint: result.systemFingerprint ?? null,
      responseHeaders: result.responseHeaders ?? {},
      logprobs: boundLogprobs(result.logprobs ?? null),
      textPreview: truncate(result.text, PREVIEW_CHARS),
      textChars: result.text.length,
      reasoningChars: result.reasoning === null ? 0 : result.reasoning.length,
      usage: result.usage,
      usageRejected: result.usageRejected,
      attempts: result.attempts,
      temperatureDropped: result.temperatureDropped === true,
      toolCallCount: result.toolCalls.length,
      finishReason: result.finishReason,
      error: result.error,
      raw: truncate(result.raw, RAW_LIMIT),
      rawChars: codePointLength(result.raw),
    },
    ttftMs: result.ttftMs,
    durationMs: result.durationMs,
  });
}

function renderContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let out = '';
    for (const part of content) {
      if (typeof part === 'object' && part !== null) {
        const record = part as Record<string, unknown>;
        if (record['type'] === 'text' && typeof record['text'] === 'string') out += record['text'];
        else if (record['type'] === 'image_url') out += '[image]';
      }
    }
    return out;
  }
  return '';
}

function truncate(text: string, max: number): string {
  // 按 code point 截断：slice 按 UTF-16 code unit 切会把代理对劈成两半，留下孤立代理（渲染为乱码）。
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, max).join('')}…`;
}

function truncateTail(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `…${chars.slice(-max).join('')}`;
}
