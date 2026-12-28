import { parseArgs } from 'node:util';
import { strictInt, hasUserinfoAuthority } from '../cli.js';
import { parsePriceFlags } from '../price-flags.js';
import type { ModelPrice } from '../gateway/pricing.js';
import { supportsColor } from '../color.js';
import { redactUrl } from '../redact.js';
import { FingerprintMonitor, StatFingerprintMonitor } from './fingerprint.js';
import { JournalWriter, type ScoreEntry } from './journal.js';
import { Reconciler } from './reconcile.js';
import { Scoreboard, formatScorecard } from './scoreboard.js';
import { createGuardServer, type FingerprintObserver } from './server.js';

const GUARD_HELP = `model-xray guard — 常驻监控：本地透明转发代理，逐请求审计中转站流量

用法:
  model-xray guard --base-url <url> [options]

与 test 的区别：
  model-xray test  一次性审计：主动跑一轮探针请求，产出评分报告后退出。
  model-xray guard 常驻监控：本地透明代理把客户端流量原样转发到真实中转站，
                   逐请求监听（模型一致性 / token 统计 / 余额滚动对账），异常即时 stderr 告警，
                   全部写入 append-only JSONL 审计日志（仅元数据，无对话内容）。

评分卡:
  每 20 个已转发请求输出一次多维实时评分（可用性/计量/身份/时延/成本），退出时无论计数再输出一张终卡；
  滚动窗口为最近 100 个已转发请求（本地 401/403 拒绝的请求不转发，天然不入窗）；
  「观测」列（截断率/缺用量/中止数）仅记录不计总评；成本维度仅在提供价格对且对账结算后出分；
  小样本（窗口内请求很少时）单笔异常即可拉红总评，属正常抖动，请结合窗口规模解读。

参数:
  --base-url <url>            必填。真实中转站地址，例如 https://relay.example.com/v1
  --port <n>                  本地监听端口，[1, 65535] 整数（默认 8621）
  --out <dir>                 审计日志目录（默认 reports/guard；按日轮转 guard-YYYYMMDD.jsonl）
  --price-input <n>           录入输入价（与余额同单位/百万 tokens），与 --price-output 成对出现才启用金额对账
  --price-output <n>          录入输出价（与余额同单位/百万 tokens）
  --price-cached-read <n>     录入缓存读价（与余额同单位/百万 tokens，可不填=按输入价）
  --price-threshold <n>       长上下文阶梯阈值（prompt tokens 正整数；须与二档输入/输出同填）
  --price-input2 <n>          二档输入价（$/M tokens）
  --price-output2 <n>         二档输出价（$/M tokens）
  --price-cached-read2 <n>    二档缓存读价（$/M tokens，可不填=按二档输入价）
  --reconcile-minutes <n>     余额对账周期，[0, 1440] 整数分钟（默认 15；0=关闭；仅在提供价格对后生效）
  --fingerprint-minutes <n>   身份族指纹复核周期，[0, 10080] 整数分钟（默认 0=关闭；
                              仅基于模型「自述」的家族集合，不是统计分布指纹；开启后每周期做 5 次自述 + 1 次格式合规
                              （常见 6 次物理请求；空正文流式回退或 400 去 temperature 重发时物理上界 ≤24 次），会真实计费）
  --stat-fingerprint-minutes <n> 专业统计指纹审计周期，[0, 10080] 整数分钟（默认 0=关闭；
                              每周期对观测最多的模型用同模型参考端点做随机数双分辨率 JSD + logprob + 分半有向交互（参考自身显著漂移不裁决主端点）；
                              每周期逻辑请求 ≤ 2*N + 12（N 默认 64 → ≤140 次，两侧真实计费）；端点接受 temperature 时物理请求同此上界，
                              若返回 400 拒绝 temperature 触发去参重发则单次逻辑调用至多 2 个物理请求（物理上界 4*N+24 = 280）；提前停止时更少；
                              结果只写 journal 与 stderr/摘要告警，不进评分卡、不自动拒绝或切换；需 --reference-base-url
                              且启动环境设置 MODEL_XRAY_REFERENCE_KEY）
  --stat-fingerprint-samples <n> 统计指纹每侧随机样本数，[20, 400] 整数（默认 64；仅 --stat-fingerprint-minutes>0 时可用）
  --reference-base-url <url>  统计指纹参考端点（同模型；不得带 query/fragment；仅统计指纹审计开启时可用）
  --reference-model <id>      参考端点模型名（可选，缺省与观测模型相同；规范化后必须同模型）
  --help                      显示本帮助

密钥：主端点仅读环境变量 MODEL_XRAY_KEY；统计指纹参考端点仅读环境变量 MODEL_XRAY_REFERENCE_KEY
（guard 不提供 --key / --reference-api-key 旗标，避免 key 进入命令行历史）。
  PowerShell 示例：$env:MODEL_XRAY_KEY = 'sk-xxx'; $env:MODEL_XRAY_REFERENCE_KEY = 'sk-ref-xxx'
  bash 示例：export MODEL_XRAY_KEY=sk-xxx MODEL_XRAY_REFERENCE_KEY=sk-ref-xxx

客户端配置指引（启动后横幅会再次打印）:
  1. 把客户端 base-url 改为 http://127.0.0.1:<port>/v1（--base-url 带不带 /v1 均可：与 --base-url
     完整路径前缀重复的部分自动去重；--base-url 不得带 query/fragment）
  2. 把客户端 API key 设为与 MODEL_XRAY_KEY 相同的值（不一致的请求会被 401 拒绝，不转发）

Exit codes: 0 正常退出 · 1 端口占用/启动失败/退出清理失败 · 2 参数/环境错误
`;

/**
 * model-xray guard 子命令入口（由 src/cli.ts 在顶层分流）。
 * 返回进程退出码；进程在 server 关闭、journal flush 完成后才返回。
 * 退出触发：SIGINT/SIGTERM，或 stdin EOF（管道/测试用法）。
 */
export async function runGuard(args: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: false,
      strict: true,
      options: {
        'base-url': { type: 'string' },
        port: { type: 'string' },
        out: { type: 'string' },
        'price-input': { type: 'string' },
        'price-output': { type: 'string' },
        'price-cached-read': { type: 'string' },
        'price-threshold': { type: 'string' },
        'price-input2': { type: 'string' },
        'price-output2': { type: 'string' },
        'price-cached-read2': { type: 'string' },
        'reconcile-minutes': { type: 'string' },
        'fingerprint-minutes': { type: 'string' },
        'stat-fingerprint-minutes': { type: 'string' },
        'stat-fingerprint-samples': { type: 'string' },
        'reference-base-url': { type: 'string' },
        'reference-model': { type: 'string' },
        help: { type: 'boolean', default: false },
      },
    });
  } catch (error) {
    console.error(`参数错误：${error instanceof Error ? error.message : String(error)}`);
    console.error(GUARD_HELP);
    return 2;
  }
  const values = parsed.values;
  if (values.help) {
    console.log(GUARD_HELP);
    return 0;
  }

  const baseUrl = (values['base-url'] ?? '').trim();
  if (baseUrl.length === 0) {
    console.error('缺少必填参数 --base-url。');
    console.error('示例：model-xray guard --base-url https://relay.example.com/v1');
    return 2;
  }
  try {
    const parsedUrl = new URL(baseUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      console.error(`--base-url 协议必须是 http/https。收到：${redactUrl(baseUrl)}`);
      console.error('示例：--base-url https://relay.example.com/v1（通常以 /v1 结尾）');
      return 2;
    }
    // 空 query/fragment（`…/v1?`、`…/v1#`）解析后 search/hash 为空串，但拼路径同样会错，故按原串判断。
    if (parsedUrl.search !== '' || parsedUrl.hash !== '' || baseUrl.includes('?') || baseUrl.includes('#')) {
      console.error(`--base-url 不得携带 query 或 fragment（凭证请走环境变量 MODEL_XRAY_KEY）。收到：${redactUrl(baseUrl)}`);
      console.error('示例：--base-url https://relay.example.com/v1');
      return 2;
    }
    // 文案里不写 `user:pass` 字面量：回显断言与外部消费方按「不得出现 user:pass」检查凭据泄露。
    // 空 userinfo（`https://@host`、`https://:@host`）解析后 username/password 均为空，故按原串 authority 判断。
    if (parsedUrl.username !== '' || parsedUrl.password !== '' || hasUserinfoAuthority(baseUrl)) {
      console.error(`--base-url 不得携带 userinfo（用户名/密码 @host）（凭证请走环境变量 MODEL_XRAY_KEY）。收到：${redactUrl(baseUrl)}`);
      console.error('示例：--base-url https://relay.example.com/v1');
      return 2;
    }
  } catch {
    console.error(`--base-url 不是合法 URL：${redactUrl(baseUrl)}`);
    console.error('示例：--base-url https://relay.example.com/v1（通常以 /v1 结尾）');
    return 2;
  }

  const port = values.port !== undefined ? strictInt(values.port, 1, 65535, 'port', '8621') : 8621;
  if (port === null) return 2;

  const out = values.out ?? 'reports/guard';
  if (out.trim().length === 0) {
    console.error('--out 不能为空白字符串。收到：' + JSON.stringify(out));
    console.error('示例：--out reports/guard');
    return 2;
  }

  const priceFlags = parsePriceFlags({
    'price-input': values['price-input'],
    'price-output': values['price-output'],
    'price-cached-read': values['price-cached-read'],
    'price-threshold': values['price-threshold'],
    'price-input2': values['price-input2'],
    'price-output2': values['price-output2'],
    'price-cached-read2': values['price-cached-read2'],
  });
  if (priceFlags.error !== null) {
    console.error(priceFlags.error);
    return 2;
  }
  const prices = priceFlags.price;

  const reconcileMinutes =
    values['reconcile-minutes'] !== undefined ? strictInt(values['reconcile-minutes'], 0, 1440, 'reconcile-minutes', '15') : 15;
  if (reconcileMinutes === null) return 2;
  const fingerprintMinutes =
    values['fingerprint-minutes'] !== undefined
      ? strictInt(values['fingerprint-minutes'], 0, 10080, 'fingerprint-minutes', '60')
      : 0;
  if (fingerprintMinutes === null) return 2;

  const statFingerprintMinutes =
    values['stat-fingerprint-minutes'] !== undefined
      ? strictInt(values['stat-fingerprint-minutes'], 0, 10080, 'stat-fingerprint-minutes', '60')
      : 0;
  if (statFingerprintMinutes === null) return 2;
  const statFingerprintSamples =
    values['stat-fingerprint-samples'] !== undefined
      ? strictInt(values['stat-fingerprint-samples'], 20, 400, 'stat-fingerprint-samples', '64')
      : 64;
  if (statFingerprintSamples === null) return 2;

  const referenceBaseUrlRaw = values['reference-base-url'];
  const referenceModelRaw = values['reference-model'];
  const referenceBaseUrl = (referenceBaseUrlRaw ?? '').trim();
  const referenceModel = (referenceModelRaw ?? '').trim();
  const referenceApiKey = (process.env['MODEL_XRAY_REFERENCE_KEY'] ?? '').trim();
  if (statFingerprintMinutes === 0) {
    const provided = [
      values['stat-fingerprint-samples'] !== undefined ? '--stat-fingerprint-samples' : null,
      referenceBaseUrlRaw !== undefined ? '--reference-base-url' : null,
      referenceModelRaw !== undefined ? '--reference-model' : null,
    ].filter((flag): flag is string => flag !== null);
    if (provided.length > 0) {
      console.error(`参数 ${provided.join(' / ')} 仅在开启 --stat-fingerprint-minutes>0 时可用（这些参数只作用于专业统计指纹审计）。`);
      console.error('示例：model-xray guard --base-url https://relay.example.com/v1 --stat-fingerprint-minutes 60 --stat-fingerprint-samples 64 --reference-base-url https://api.openai.com/v1（并先设置 MODEL_XRAY_REFERENCE_KEY）');
      return 2;
    }
  } else {
    if (referenceBaseUrl === '') {
      console.error('缺少 --reference-base-url：开启 --stat-fingerprint-minutes>0 必须提供同模型参考端点（专业统计指纹需要参考分布）。');
      console.error('示例：model-xray guard --base-url https://relay.example.com/v1 --stat-fingerprint-minutes 60 --reference-base-url https://api.openai.com/v1');
      return 2;
    }
    try {
      const parsedReference = new URL(referenceBaseUrl);
      if (parsedReference.protocol !== 'http:' && parsedReference.protocol !== 'https:') {
        console.error(`--reference-base-url 协议必须是 http/https。收到：${redactUrl(referenceBaseUrl)}`);
        console.error('示例：--reference-base-url https://api.openai.com/v1');
        return 2;
      }
      if (parsedReference.search !== '' || parsedReference.hash !== '' || referenceBaseUrl.includes('?') || referenceBaseUrl.includes('#')) {
        console.error(`--reference-base-url 不得携带 query 或 fragment（凭证请走环境变量 MODEL_XRAY_REFERENCE_KEY）。收到：${redactUrl(referenceBaseUrl)}`);
        console.error('示例：--reference-base-url https://api.openai.com/v1');
        return 2;
      }
      if (parsedReference.username !== '' || parsedReference.password !== '' || hasUserinfoAuthority(referenceBaseUrl)) {
        console.error(`--reference-base-url 不得携带 userinfo（用户名/密码 @host）（凭证请走环境变量 MODEL_XRAY_REFERENCE_KEY）。收到：${redactUrl(referenceBaseUrl)}`);
        console.error('示例：--reference-base-url https://api.openai.com/v1');
        return 2;
      }
    } catch {
      console.error(`--reference-base-url 不是合法 URL：${redactUrl(referenceBaseUrl)}`);
      console.error('示例：--reference-base-url https://api.openai.com/v1');
      return 2;
    }
    if (referenceModelRaw !== undefined && referenceModel === '') {
      console.error('--reference-model 不能为空白字符串（缺省时请省略该参数，将自动使用被观测模型）。收到：' + JSON.stringify(referenceModelRaw));
      console.error('示例：--reference-model gpt-4o');
      return 2;
    }
    if (referenceApiKey.length === 0) {
      console.error('缺少参考端点 API key：统计指纹参考端点仅从环境变量 MODEL_XRAY_REFERENCE_KEY 读取（不提供 --reference-api-key 旗标，避免 key 进入命令行历史）。');
      console.error("示例（PowerShell）：$env:MODEL_XRAY_REFERENCE_KEY = 'sk-ref-xxx'    示例（bash）：export MODEL_XRAY_REFERENCE_KEY=sk-ref-xxx");
      return 2;
    }
  }

  // key 仅读环境变量；任何错误输出都不得回显环境变量值
  const key = process.env['MODEL_XRAY_KEY'] ?? '';
  if (key.length === 0) {
    console.error('缺少 API key：guard 仅从环境变量 MODEL_XRAY_KEY 读取（不提供 --key 旗标，避免 key 进入命令行历史）。');
    console.error("示例（PowerShell）：$env:MODEL_XRAY_KEY = 'sk-xxx'    示例（bash）：export MODEL_XRAY_KEY=sk-xxx");
    return 2;
  }

  let journal: JournalWriter;
  try {
    journal = new JournalWriter(out);
  } catch (error) {
    console.error(`审计日志目录不可创建：${error instanceof Error ? error.message : String(error)}`);
    console.error(`下一步：检查 --out 路径（当前：${out}）是否可写，或换一个目录。示例：--out reports/guard`);
    return 2;
  }

  // 多维实时评分卡：窗口 100、每 20 个已转发请求输出一次（构造参数即注入口，测试可调小）。
  // emit 回调两件事——journal 落 score 条目 + 控制台单行卡；必修⑤：各自包 try/catch，审计失败只 stderr 提示不退出。
  const scoreboard = new Scoreboard({
    windowSize: 100,
    emitEvery: 20,
    onEmit: (card) => {
      const entry: ScoreEntry = {
        type: 'score',
        ts: new Date().toISOString(),
        fromId: card.fromId,
        toId: card.toId,
        requests: card.requests,
        dims: card.dims.map((d) => ({ id: d.id, score: d.score, level: d.level })),
        observed: card.observed,
        overall: card.overall,
      };
      try {
        journal.append(entry);
      } catch (error) {
        console.error(`[guard] 评分卡写入审计日志失败：${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        console.log(formatScorecard(card, { color: supportsColor(process.stdout) }));
      } catch (error) {
        console.error(`[guard] 评分卡打印失败：${error instanceof Error ? error.message : String(error)}`);
      }
    },
  });

  const reconciler =
    prices !== null && reconcileMinutes > 0
      ? new Reconciler({
          baseUrl,
          apiKey: key,
          prices,
          intervalMs: reconcileMinutes * 60000,
          journal,
          // 对账结算（含 skipped 类）回填评分卡成本维度：多结算取最新
          onSettled: (entry) => scoreboard.setCost({ ratio: entry.ratio, verdict: entry.verdict }),
        })
      : null;
  const onFingerprintSummary = (line: string): void => console.log(line);
  const onFingerprintAlert = (level: 'warn' | 'error', message: string): void => {
    console.error(`[guard] ${level === 'error' ? '指纹错误' : '指纹告警'}：${message}`);
  };
  const externalProbe =
    reconciler === null
      ? undefined
      : {
          begin: () => reconciler.beginExternalProbe(),
          end: () => reconciler.endExternalProbe(),
        };
  const fingerprint =
    fingerprintMinutes > 0
      ? new FingerprintMonitor({
          baseUrl,
          apiKey: key,
          intervalMs: fingerprintMinutes * 60000,
          journal,
          onSummary: onFingerprintSummary,
          onAlert: onFingerprintAlert,
          externalProbe,
        })
      : null;
  const statFingerprint =
    statFingerprintMinutes > 0
      ? new StatFingerprintMonitor({
          baseUrl,
          apiKey: key,
          referenceBaseUrl,
          referenceApiKey,
          referenceModel: referenceModel === '' ? undefined : referenceModel,
          intervalMs: statFingerprintMinutes * 60000,
          samples: statFingerprintSamples,
          journal,
          onSummary: onFingerprintSummary,
          onAlert: onFingerprintAlert,
          externalProbe,
        })
      : null;
  const fingerprintObservers: FingerprintObserver[] = [];
  if (fingerprint !== null) fingerprintObservers.push(fingerprint);
  if (statFingerprint !== null) fingerprintObservers.push(statFingerprint);
  const fingerprintObserver: FingerprintObserver | null =
    fingerprintObservers.length === 0
      ? null
      : {
          noteModel(model: string): void {
            for (const observer of fingerprintObservers) {
              try {
                observer.noteModel(model);
              } catch (error) {
                console.error(
                  `[guard] 指纹模型观测登记失败（不影响转发）：${error instanceof Error ? error.message : String(error)}`,
                );
              }
            }
          },
        };

  const guard = createGuardServer({
    upBaseUrl: baseUrl,
    key,
    journal,
    prices,
    reconciler,
    fingerprint: fingerprintObserver,
    scoreboard,
  });
  let actualPort: number;
  try {
    actualPort = await guard.listen(port);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      const suggestion = port === 65535 ? 8621 : port + 1;
      console.error(`端口 ${port} 被占用，换一个端口：model-xray guard --base-url ${redactUrl(baseUrl)} --port ${suggestion}`);
      return 1;
    }
    console.error(`guard 启动失败：${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  // 先建立对账基线再打横幅：保证横幅打出后收到的每个请求都落入完整对账窗口
  if (reconciler !== null) await reconciler.initialize();
  reconciler?.start();
  fingerprint?.start();
  statFingerprint?.start();

  printBanner({
    port: actualPort,
    baseUrl,
    out,
    prices,
    reconcileMinutes: reconciler !== null ? reconcileMinutes : 0,
    fingerprintActive: fingerprint !== null,
    fingerprintMinutes,
    statFingerprintActive: statFingerprint !== null,
    statFingerprintMinutes,
    statFingerprintSamples,
    referenceBaseUrl: statFingerprint !== null ? redactUrl(referenceBaseUrl) : null,
  });

  const exitCode = await new Promise<number>((resolve) => {
    let initiated = false;
    const cleanupListeners = (): void => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      process.stdin.off('end', onStdinEnd);
      // 只 pause 不 destroy：实测已 pause 的管道 stdin 不会挂住事件循环，且允许测试/嵌入方在同一进程再次调用 runGuard
      process.stdin.pause();
    };
    const shutdown = (trigger: string): void => {
      if (initiated) return;
      initiated = true;
      // 立即摘除另一路信号监听：清理若超时，用户再次 Ctrl+C/SIGTERM 可按默认行为强制终止，不被残留监听器吞掉
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      void (async () => {
        let failed = false;
        const runStep = async (label: string, action: () => void | Promise<void>): Promise<void> => {
          try {
            await action();
          } catch (error) {
            failed = true;
            console.error(`guard 退出清理失败（${label}）：${error instanceof Error ? error.message : String(error)}`);
          }
        };
        try {
          // 各步骤逐项隔离：任一步骤抛错都不得跳过 guard.close、退出终卡或 journal.flush
          // 先同步清掉对账定时器，避免等待探针停止（可达数十秒）期间又触发新的周期对账窗口
          if (reconciler !== null) await runStep('对账定时器停止', () => reconciler.stop());
          if (fingerprint !== null) await runStep('身份族复核停止', () => fingerprint.stop());
          if (statFingerprint !== null) await runStep('统计指纹审计停止', () => statFingerprint.stop());
          // 必须先关闭本地监听并等在途响应全部收尾（guard.close 等待 activeResponses 全部 finalize），
          // 再做末次对账结算：否则在途请求的 usage/成本会落进已 roll 出的新窗口、永不结算（末次余额读数也早于在途完成）。
          await runStep('关闭本地监听', () => guard.close());
          if (reconciler !== null) await runStep('末次对账窗口结算', () => reconciler.tick(true));
          // 退出终卡：无论计数必输出一次（空窗为全 N/A 卡）；必须在 journal.flush 前写入
          await runStep('评分卡终卡输出', () => scoreboard.final());
          await runStep('审计日志落盘', () => journal.flush());
          if (failed) {
            console.error(`guard 已停止（${trigger}），但部分退出清理步骤失败（见上方错误），进程退出码置 1。`);
          } else {
            console.error(`guard 已停止（${trigger}），审计日志已落盘。`);
          }
        } finally {
          cleanupListeners();
          resolve(failed ? 1 : 0);
        }
      })();
    };
    const onSigint = (): void => shutdown('SIGINT');
    const onSigterm = (): void => shutdown('SIGTERM');
    const onStdinEnd = (): void =>
      shutdown('stdin 已关闭——管道/测试用法触发；如需服务化常驻，请用能保持 stdin 打开的方式托管');
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    // stdin EOF 触发优雅退出：管道/测试用法（TTY 交互用法走 Ctrl+C 的 SIGINT）
    process.stdin.resume();
    process.stdin.once('end', onStdinEnd);
  });
  if (exitCode !== 0) process.exitCode = exitCode;
  return exitCode;
}

function printBanner(info: {
  port: number;
  baseUrl: string;
  out: string;
  prices: ModelPrice | null;
  reconcileMinutes: number;
  fingerprintActive: boolean;
  fingerprintMinutes: number;
  statFingerprintActive: boolean;
  statFingerprintMinutes: number;
  statFingerprintSamples: number;
  referenceBaseUrl: string | null;
}): void {
  const day = new Date();
  const stamp = `${String(day.getFullYear()).padStart(4, '0')}${String(day.getMonth() + 1).padStart(2, '0')}${String(day.getDate()).padStart(2, '0')}`;
  const reconcileText =
    info.prices === null
      ? '关闭（未提供 --price-input/--price-output，仅统计 tokens 不算金额）'
      : info.reconcileMinutes > 0
        ? `开启（价格 ${info.prices.input}/${info.prices.output} 每百万 tokens${info.prices.cachedRead !== undefined ? `，缓存读 ${info.prices.cachedRead}` : ''}${info.prices.threshold !== undefined ? `；>${info.prices.threshold} tokens 阶梯 ${info.prices.input2}/${info.prices.output2}` : ''}；周期 ${info.reconcileMinutes} 分钟）`
        : '关闭（--reconcile-minutes 0）';
  console.log('model-xray guard 已启动');
  console.log(`  监听        http://127.0.0.1:${info.port}（仅本机回环）`);
  console.log(`  转发上游    ${redactUrl(info.baseUrl)}`);
  console.log(`  审计日志    ${info.out}/guard-${stamp}.jsonl（JSONL，仅元数据，无对话内容与密钥）`);
  console.log(`  金额对账    ${reconcileText}`);
  console.log(
    `  身份族复核  ${info.fingerprintActive ? `开启（周期 ${info.fingerprintMinutes} 分钟；仅基于模型自述的家族集合，非统计分布指纹；探针真实计费）` : '关闭（--fingerprint-minutes 0）'}`,
  );
  console.log(
    `  统计指纹审计 ${info.statFingerprintActive ? `开启（周期 ${info.statFingerprintMinutes} 分钟；每侧 ${info.statFingerprintSamples} 样本 → 每周期逻辑 ≤${2 * info.statFingerprintSamples + 12} 次、物理 ≤${4 * info.statFingerprintSamples + 24} 次真实请求（含 400 去 temperature 重发上界，提前停止更少）；参考端点 ${info.referenceBaseUrl}；结果仅写 journal 与 stderr/摘要，不进评分卡、不自动处置）` : '关闭（--stat-fingerprint-minutes 0）'}`,
  );
  console.log('  评分卡      每 20 个已转发请求输出一次 + 退出终卡（窗口 100；观测项不计总评；小样本单请求可能拉红总评，属正常抖动）');
  console.log('客户端配置指引：');
  console.log(`  1) 客户端 base-url 改为 http://127.0.0.1:${info.port}/v1`);
  console.log('  2) 客户端 API key 设为与 MODEL_XRAY_KEY 相同的值（不一致的请求会被 401 拒绝，不转发）');
  console.log('Ctrl+C（或关闭 stdin）停止；停止时会结算最后一个对账窗口并 flush 日志。');
}
