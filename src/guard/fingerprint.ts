import { createClient } from '../client.js';
import { createEvidenceRecorder } from '../evidence.js';
import { probeFingerprint } from '../probes/fingerprint.js';
import { probeIdentity } from '../probes/identity.js';
import { canonicalModel } from '../probes/logprob.js';
import { createRng } from '../random.js';
import type { ProbeCtx, ProbeOutcome, RunConfig } from '../types.js';
import type { JournalWriter } from './journal.js';
import type { FingerprintObserver } from './server.js';

/** 探针直连主端点活动通知：供 Reconciler 标记被探针真实扣费覆盖的对账窗口（避免分母不含探针导致 ratio 虚高）。 */
export interface ExternalProbeActivity {
  begin(): void;
  end(): void;
}

export interface FingerprintOptions {
  baseUrl: string;
  apiKey: string;
  /** 复核周期毫秒数（>0） */
  intervalMs: number;
  journal: JournalWriter;
  timeoutMs?: number;
  onSummary?: (line: string) => void;
  onAlert?: (level: 'warn' | 'error', message: string) => void;
  externalProbe?: ExternalProbeActivity;
}

export type StatFingerprintProbe = (ctx: ProbeCtx) => Promise<ProbeOutcome>;

export interface StatFingerprintOptions {
  baseUrl: string;
  apiKey: string;
  referenceBaseUrl: string;
  referenceApiKey: string;
  /** 参考模型名；缺省与观测模型相同 */
  referenceModel?: string;
  /** 审计周期毫秒数（>0） */
  intervalMs: number;
  /** 每侧随机样本数（20-400；缺省 64）；每周期逻辑请求 ≤ 2*N + 12（物理请求上界见 StatFingerprintMonitor 注释） */
  samples?: number;
  journal: Pick<JournalWriter, 'append'>;
  timeoutMs?: number;
  onSummary?: (line: string) => void;
  onAlert?: (level: 'warn' | 'error', message: string) => void;
  /** 测试注入；缺省 probeFingerprint */
  probe?: StatFingerprintProbe;
  externalProbe?: ExternalProbeActivity;
}

/** 常驻模型计数表容量与单模型名长度上限：防异常客户端用海量或超长 model 名撑大内存/日志。 */
export const MAX_TRACKED_MODELS = 128;
export const MAX_TRACKED_MODEL_LENGTH = 200;

function recordObservedModel(counts: Map<string, number>, model: string): void {
  if (typeof model !== 'string' || model.trim() === '' || model.length > MAX_TRACKED_MODEL_LENGTH) return;
  if (counts.has(model)) {
    counts.set(model, (counts.get(model) ?? 0) + 1);
    return;
  }
  if (counts.size >= MAX_TRACKED_MODELS) {
    // 满容时淘汰当前计数最低（并列取最早插入）的模型，保留真实高频流量模型不被一次性刷屏稀释
    let evictKey: string | null = null;
    let evictCount = Infinity;
    for (const [key, count] of counts) {
      if (count < evictCount) {
        evictCount = count;
        evictKey = key;
      }
    }
    if (evictKey !== null) counts.delete(evictKey);
  }
  counts.set(model, 1);
}

function safeSummary(cb: ((line: string) => void) | undefined, line: string): void {
  if (cb === undefined) return;
  try {
    cb(line);
  } catch {
    // 摘要回调抛错不得形成未处理 rejection 击穿常驻进程
  }
}

function safeAlert(
  cb: ((level: 'warn' | 'error', message: string) => void) | undefined,
  level: 'warn' | 'error',
  message: string,
): void {
  if (cb === undefined) return;
  try {
    cb(level, message);
  } catch {
    // 告警回调抛错不得形成未处理 rejection 击穿常驻进程
  }
}

function nonNegativeMetric(metrics: Record<string, number | string | null>, key: string): number {
  const value = metrics[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * 仅取探针数值指标拼采样异常披露（绝不拼接上游错误文本，守住 journal 不落上游错误体红线），
 * 保证「早停但可用样本仍达标返回 pass/ok」时 headline 之外也能在 message/stderr 一眼看到失败与早停。
 */
export function samplingDisclosureSuffix(metrics: Record<string, number | string | null>): string {
  const parts: string[] = [];
  if (metrics['fp_sample_early_stopped'] === 1) parts.push('已提前停止派发');
  const failedMain = nonNegativeMetric(metrics, 'http_failed_main');
  const failedRef = nonNegativeMetric(metrics, 'http_failed_reference');
  if (failedMain + failedRef > 0) parts.push(`HTTP/请求失败主/参 ${failedMain}/${failedRef} 条`);
  const starvedMain = nonNegativeMetric(metrics, 'starved_main');
  const starvedRef = nonNegativeMetric(metrics, 'starved_reference');
  if (starvedMain + starvedRef > 0) parts.push(`推理截断主/参 ${starvedMain}/${starvedRef} 条`);
  const blankMain = nonNegativeMetric(metrics, 'blank_main');
  const blankRef = nonNegativeMetric(metrics, 'blank_reference');
  if (blankMain + blankRef > 0) parts.push(`HTTP 200 空正文主/参 ${blankMain}/${blankRef} 条`);
  const tempMain = nonNegativeMetric(metrics, 'fp_temp_dropped_main');
  const tempRef = nonNegativeMetric(metrics, 'fp_temp_dropped_reference');
  if (tempMain + tempRef > 0) parts.push(`temperature 被剥除主/参 ${tempMain}/${tempRef} 条`);
  return parts.length > 0 ? `（样本披露：${parts.join('、')}）` : '';
}

export interface FamilyDriftResult {
  drift: 'none' | 'warn';
  previousFamilies: string[];
  message: string;
}

/**
 * 模型族自述漂移判定（纯函数）：上次与本次非空且完全不相交才告警。
 * 本次无有效自述（空数组）不产生漂移结论，也不覆盖上次基线（由调用方决定是否更新）。
 */
export function evaluateFamilyDrift(
  previous: ReadonlySet<string> | null,
  families: readonly string[],
): FamilyDriftResult {
  const sortedFamilies = [...families].sort();
  const previousFamilies = previous !== null ? [...previous].sort() : [];
  const disjoint =
    previous !== null &&
    previous.size > 0 &&
    sortedFamilies.length > 0 &&
    !sortedFamilies.some((family) => previous.has(family));
  const drift: 'none' | 'warn' = disjoint ? 'warn' : 'none';
  const prevList = previousFamilies.join('/');
  const message =
    drift === 'warn'
      ? `模型族指纹漂移：上次 [${prevList}]，本次 [${sortedFamilies.join('/')}]，疑似模型被更换。`
      : sortedFamilies.length === 0
        ? '本轮身份族复核无有效自述（全部空响应/失败），不产生漂移结论。'
        : `模型族指纹一致：[${sortedFamilies.join('/')}]。`;
  return { drift, previousFamilies, message };
}

/**
 * 身份族指纹复核（--fingerprint-minutes>0 时启用）：
 * - 每周期从已观测的请求模型中取出现最多者，复用 src/probes/identity.ts 的身份探针直连上游；
 * - 注意：探针每轮真实发起 5 次自述 + 1 次格式合规对话（cfg.deep 固定 false，会真实计费）；
 *   常见为 6 次物理请求；空正文流式回退（每题 ≤2 次 chat）与 400 去 temperature 重发（每次 chat ≤2 物理请求）同时发生时物理上界 ≤24 次；
 * - 仅基于模型「自述」的家族集合，不是分布统计指纹；模型族与上次完全不相交时出 warn（journal + stderr）。
 */
export class FingerprintMonitor implements FingerprintObserver {
  private readonly modelCounts = new Map<string, number>();
  private lastFamilies: Set<string> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(private readonly options: FingerprintOptions) {}

  /** 服务端在每个深检请求 finalize 时登记请求模型。 */
  noteModel(model: string): void {
    recordObservedModel(this.modelCounts, model);
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      // 定时器回调绝不允许未处理 rejection 击穿常驻进程：任何异常降级为一行摘要（回调自身抛错也已隔离）
      this.tick().catch((error) => {
        safeSummary(
          this.options.onSummary,
          `[guard] 身份族复核异常（不影响转发）：${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, this.options.intervalMs);
  }

  async stop(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // 若有进行中的复核，等它结束，避免进程退出撕掉未落盘的 journal 行
    while (this.running) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    let externalStarted = false;
    try {
      const model = mostSeenModel(this.modelCounts);
      if (model === null) return; // 尚无观测到任何模型：跳过本轮
      const timeoutMs = this.options.timeoutMs ?? 60000;
      const seed = (Date.now() % 2147483646) + 1;
      const cfg: RunConfig = {
        baseUrl: this.options.baseUrl,
        apiKey: this.options.apiKey,
        model,
        claimedContext: null,
        expect: [],
        deep: false,
        seed,
        timeoutMs,
        retries: 0,
        outDir: '',
        html: false,
        yes: true,
        quiet: true,
        priceInput: null,
        priceOutput: null,
        baselineIn: null,
        baselineOut: null,
      };
      // 周期 HTTP 层重试与运行级重试预算必须关闭（429/5xx/空正文不会经 client 放大请求数）；
      // 空正文流式回退与 400 去 temperature 重发属探针自身恢复机制，物理上界见类注释（≤24 次）。
      const client = createClient({
        baseUrl: this.options.baseUrl,
        apiKey: this.options.apiKey,
        timeoutMs,
        retries: 0,
        httpRetries: 0,
        retryBudget: 0,
      });
      this.options.externalProbe?.begin();
      externalStarted = true;
      const outcome = await probeIdentity({ client, cfg, rng: createRng(seed), evidence: createEvidenceRecorder() });

      const familiesRaw = outcome.metrics['families'];
      const families =
        typeof familiesRaw === 'string' && familiesRaw.length > 0 && familiesRaw !== 'none'
          ? familiesRaw.split(',').map((s) => s.trim()).filter(Boolean)
          : [];
      const samples = outcome.metrics['samples'];
      const refusals = outcome.metrics['refusals'];
      const sampleCount = typeof samples === 'number' ? samples : 0;
      const refusalCount = typeof refusals === 'number' ? refusals : 0;
      const refusalRate = sampleCount > 0 ? Math.round((refusalCount / sampleCount) * 1000) / 1000 : null;

      const previous = this.lastFamilies;
      const verdict = evaluateFamilyDrift(previous, families);
      if (families.length > 0) this.lastFamilies = new Set(families);
      this.options.journal.append({
        type: 'fingerprint',
        kind: 'identity_family',
        ts: new Date().toISOString(),
        model,
        families,
        previousFamilies: verdict.previousFamilies,
        refusalRate,
        samples: sampleCount,
        drift: verdict.drift,
        message: verdict.message,
      });
      if (verdict.drift === 'warn') safeAlert(this.options.onAlert, 'warn', `身份族复核：${verdict.message}`);
      else safeSummary(this.options.onSummary, `[guard] 身份族复核：${verdict.message}`);
    } finally {
      if (externalStarted) {
        try {
          this.options.externalProbe?.end();
        } catch {
          // 对账标记回调异常不影响探针收尾
        }
      }
      this.running = false;
    }
  }
}

/**
 * 专业统计指纹周期审计（--stat-fingerprint-minutes>0 时启用，默认关闭）：
 * - 每周期对已观测最多的模型，用同模型参考端点运行 probeFingerprint（随机数双分辨率 JSD 置换检验 + logprob + 分半有向交互；
 *   参考端点自身显著漂移时探针返回 insufficient/warn 不作主端点裁决，guard 仍按 level==='warn' 告警提示参考漂移）；
 * - 每周期逻辑请求数 ≤ 2*N + 12（默认 N=64 → ≤140 次；logprob 首题不可用提前退出与随机数单侧硬失败/持续失败提前停止时更少），
 *   两侧均真实计费；结果仅写 journal 与 stderr/摘要，不进评分卡、不自动处置；
 *   主/参考客户端均显式关闭 HTTP 重试、空正文重试与运行级重试预算（retries=0、httpRetries=0、retryBudget=0）：
 *   端点接受 temperature 时物理请求数 = 逻辑请求数（≤2*N+12）；若端点返回 HTTP 400 拒绝 temperature，client 去参重发 1 次
 *   （这是探针识别 fp_temp_dropped_* 采样污染、避免把参数剥除误定罪为换模型的必要机制，保留开启），单次逻辑调用至多 2 个物理请求，
 *   故每周期**物理请求硬上界为 4*N+24**（默认 280；提前停止时更少）；
 * - 依赖启动时校验的 MODEL_XRAY_REFERENCE_KEY；探针内部已保证规范模型不一致时零请求跳过。
 */
export class StatFingerprintMonitor implements FingerprintObserver {
  private readonly modelCounts = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(private readonly options: StatFingerprintOptions) {}

  noteModel(model: string): void {
    recordObservedModel(this.modelCounts, model);
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      // 定时器回调绝不允许未处理 rejection 击穿常驻进程（onAlert 自身抛错亦由 safeAlert 兜底）
      this.tick().catch((error) => {
        safeAlert(
          this.options.onAlert,
          'warn',
          `统计指纹审计异常（不影响转发）：${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, this.options.intervalMs);
  }

  async stop(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    while (this.running) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    let externalStarted = false;
    try {
      const model = mostSeenModel(this.modelCounts);
      if (model === null) return; // 尚无观测到任何模型：跳过本轮
      const timeoutMs = this.options.timeoutMs ?? 60000;
      const seed = (Date.now() % 2147483646) + 1;
      const referenceModel = this.options.referenceModel ?? model;
      const cfg: RunConfig = {
        baseUrl: this.options.baseUrl,
        apiKey: this.options.apiKey,
        model,
        referenceBaseUrl: this.options.referenceBaseUrl,
        referenceApiKey: this.options.referenceApiKey,
        referenceModel,
        fingerprint: true,
        fingerprintSamples: this.options.samples ?? 64,
        claimedContext: null,
        expect: [],
        deep: false,
        seed,
        timeoutMs,
        retries: 0,
        outDir: '',
        html: false,
        yes: true,
        quiet: true,
        priceInput: null,
        priceOutput: null,
        baselineIn: null,
        baselineOut: null,
      };
      // 关闭 HTTP 层重试、空正文重试与运行级重试预算：429/5xx/空正文绝不放大物理请求数（详见类注释物理上界）。
      const client = createClient({
        baseUrl: this.options.baseUrl,
        apiKey: this.options.apiKey,
        timeoutMs,
        retries: 0,
        httpRetries: 0,
        retryBudget: 0,
      });
      const referenceClient = createClient({
        baseUrl: this.options.referenceBaseUrl,
        apiKey: this.options.referenceApiKey,
        timeoutMs,
        retries: 0,
        httpRetries: 0,
        retryBudget: 0,
      });
      const ctx: ProbeCtx = {
        client,
        referenceClient,
        referenceModel,
        cfg,
        rng: createRng(seed),
        evidence: createEvidenceRecorder(),
      };
      // 规范模型不一致时探针零请求早退（probes/fingerprint.ts 的 fp_skipped 分支）：不得标记外部探针窗口，
      // 否则探针未发任何请求、未扣一分钱，却把每个对账窗口永久判成 skipped（实扣倍率/成本维度长期 N/A）。
      const willSendRequests =
        canonicalModel(model) !== '' && canonicalModel(model) === canonicalModel(referenceModel);
      if (willSendRequests) {
        this.options.externalProbe?.begin();
        externalStarted = true;
      }
      const outcome = await (this.options.probe ?? probeFingerprint)(ctx);
      const rawVerdict = outcome.metrics['fp_verdict'];
      const verdict = typeof rawVerdict === 'string' && rawVerdict.length > 0 ? rawVerdict : null;
      const disclosureSuffix = samplingDisclosureSuffix(outcome.metrics);
      this.options.journal.append({
        type: 'stat_fingerprint',
        ts: new Date().toISOString(),
        model,
        referenceModel,
        status: outcome.status,
        level: outcome.level,
        score: outcome.score,
        verdict,
        message: `${outcome.headline}${disclosureSuffix}`,
        metrics: outcome.metrics,
      });
      const line = `统计指纹审计（${model} vs ${referenceModel}）：${outcome.headline}${disclosureSuffix}（status=${outcome.status}, level=${outcome.level}, score=${outcome.score ?? 'null'}, verdict=${verdict ?? 'null'}）`;
      if (outcome.level === 'warn') safeAlert(this.options.onAlert, 'warn', line);
      else if (outcome.level === 'fail') safeAlert(this.options.onAlert, 'error', line);
      else safeSummary(this.options.onSummary, `[guard] ${line}`);
    } finally {
      if (externalStarted) {
        try {
          this.options.externalProbe?.end();
        } catch {
          // 对账标记回调异常不影响探针收尾
        }
      }
      this.running = false;
    }
  }
}

function mostSeenModel(counts: ReadonlyMap<string, number>): string | null {
  let best: string | null = null;
  let bestCount = 0;
  for (const [model, count] of counts) {
    if (count > bestCount) {
      best = model;
      bestCount = count;
    }
  }
  return best;
}
