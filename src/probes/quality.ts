import type { ChatMessage, ChatRequest, Finding, ProbeCtx, ProbeOutcome, Rng } from '../types.js';
import { recordCall } from '../evidence.js';
import { exactMcNemarP, wilsonLowerBound, wilsonUpperBound } from '../stats.js';
import { PROBE_BUDGETS, chatWithStarveRetry, isStarved, isBlankAnswer } from './starve.js';

export interface Question {
  id: string;
  prompt: string;
  answer: number;
  exclusive: number[] | null;
  control: boolean;
  /** 分项类目：仅用于 category_<name> 诊断指标，不改变总分。控制题固定为 control。 */
  category?: string;
}

/** 统计 needle 在 text 中的出现次数（允许重叠）。 */
function countOverlapping(text: string, needle: string): number {
  let count = 0;
  for (let i = 0; i + needle.length <= text.length; i += 1) {
    if (text.startsWith(needle, i)) count += 1;
  }
  return count;
}

/** 快速幂取模（题面参数均在安全整数范围内）。 */
function modPow(base: number, exponent: number, modulus: number): number {
  let result = 1 % modulus;
  let b = base % modulus;
  let e = exponent;
  while (e > 0) {
    if (e % 2 === 1) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e = Math.floor(e / 2);
  }
  return result;
}

export function generateQuestions(rng: Rng): Question[] {
  const questions: Question[] = [];

  // 多步精确算术：4 位数乘法，单步心算/近似无法蒙对，替代旧的 3 位数乘法叠加。
  const big = { a: rng.int(1000, 10000), b: rng.int(1000, 10000) };
  questions.push({
    id: 'bigmul',
    prompt: `计算 ${big.a} × ${big.b} 的精确值。只回答数字。`,
    answer: big.a * big.b,
    exclusive: null,
    control: false,
    category: 'arithmetic',
  });

  // 代码求值：数组 map/reduce 语义，考多步组合而不是单一口算。
  const codeArr = Array.from({ length: 5 }, () => rng.int(2, 10));
  const codeK = rng.int(3, 10);
  const codeAnswer = codeArr.reduce((sum, value) => sum + value, 0) * codeK;
  questions.push({
    id: 'code-eval',
    prompt: `表达式 [${codeArr.join(', ')}].map(x => x * ${codeK}).reduce((a, b) => a + b, 0) 的结果是多少？只回答数字。`,
    answer: codeAnswer,
    exclusive: null,
    control: false,
    category: 'code',
  });

  // 文本子串计数：允许重叠，考精确字符串处理；注入至少一个 "ab" 保证答案非平凡。
  const hayChars = Array.from({ length: 48 }, () => rng.pick(['a', 'b', 'c']));
  for (let i = 0; i < 2; i += 1) {
    const pos = rng.int(0, hayChars.length - 1);
    hayChars[pos] = 'a';
    hayChars[pos + 1] = 'b';
  }
  const hay = hayChars.join('');
  questions.push({
    id: 'substr-count',
    prompt: `字符串 "${hay}" 中，子串 "ab" 出现了多少次（允许重叠）？只回答数字。`,
    answer: countOverlapping(hay, 'ab'),
    exclusive: null,
    control: false,
    category: 'text',
  });

  const seq = { x: rng.int(11, 60), d: rng.int(4, 15) };
  questions.push({
    id: 'seq',
    prompt: `数列 ${seq.x}, ${seq.x + seq.d}, ${seq.x + 2 * seq.d}, ${seq.x + 3 * seq.d} 的下一项是多少？只回答数字。`,
    answer: seq.x + 4 * seq.d,
    exclusive: null,
    control: false,
    category: 'reasoning',
  });

  const even = 2 * rng.int(20, 90);
  const odd1 = 2 * rng.int(20, 90) + 1;
  const odd2 = 2 * rng.int(20, 90) + 1;
  const evenList = rng.shuffle([even, odd1, odd2]);
  questions.push({
    id: 'even',
    prompt: `以下哪个数是偶数：${evenList.join(', ')}？只回答那一个数字。`,
    answer: even,
    exclusive: [odd1, odd2],
    control: false,
    category: 'logic',
  });

  const cmp = { a: rng.int(31, 80), b: rng.int(31, 80), c: rng.int(31, 80), d: rng.int(31, 80) };
  const left = cmp.a + cmp.b;
  let right = cmp.c + cmp.d;
  let rightOperand = cmp.d;
  // 平局处理：旧实现只把答案侧 right+1，题面仍展示原操作数 —— 题面两组和相等（如 125 与 125）
  // 而 answer=126，答案键无法从题面推出，模型答 125 会被判错 = 诬告（约 1.4% 的 seed 命中）。
  // 故平局时把展示的第二个加数同步 +1（不额外消耗 rng：同 seed 其余题面与随机流完全不变）。
  if (right === left) {
    rightOperand += 1;
    right += 1;
  }
  questions.push({
    id: 'compare',
    prompt: `比较这两组数的和：${cmp.a} + ${cmp.b} 与 ${cmp.c} + ${rightOperand}，哪一组更大？只回答较大的那个和。`,
    answer: Math.max(left, right),
    exclusive: null,
    control: false,
    category: 'reasoning',
  });

  const count = rng.int(7, 12);
  const letters = 'abcdefghijklmnopqrstuvwyz'.split('');
  const pool: string[] = [];
  for (let i = 0; i < count; i += 1) pool.push('x');
  while (pool.length < 40) pool.push(rng.pick(letters));
  const target = rng.shuffle(pool).join('');
  questions.push({
    id: 'count',
    prompt: `字符串 "${target}" 中包含几个字符 x（小写字母 x）？只回答数字。`,
    answer: count,
    exclusive: null,
    control: false,
    category: 'text',
  });

  const dbl = rng.int(30, 90);
  questions.push({
    id: 'double',
    prompt: `Multiply ${dbl} by 2 and then subtract 7. Answer with the number only.`,
    answer: dbl * 2 - 7,
    exclusive: null,
    control: false,
    category: 'instruction',
  });

  const days = rng.int(4, 60);
  questions.push({
    id: 'days',
    prompt: `${days} days equal how many hours? Answer with the number only.`,
    answer: days * 24,
    exclusive: null,
    control: false,
    category: 'arithmetic',
  });

  const json = { a: rng.int(120, 900), b: rng.int(11, 110) };
  questions.push({
    id: 'json-sub',
    prompt: `Given the JSON {"a": ${json.a}, "b": ${json.b}}, what is a minus b? Answer with the number only.`,
    answer: json.a - json.b,
    exclusive: null,
    control: false,
    category: 'data',
  });

  const area = { a: rng.int(17, 80), b: rng.int(11, 40) };
  questions.push({
    id: 'area',
    prompt: `一个长方形长 ${area.a} 宽 ${area.b}，面积是多少？只回答数字。`,
    answer: area.a * area.b,
    exclusive: null,
    control: false,
    category: 'arithmetic',
  });

  // 模幂：大指数必须用快速幂，考算法实现而不是查表/近似。
  const pow = { base: rng.int(3, 51), exponent: rng.int(10, 61), modulus: rng.int(97, 998) };
  questions.push({
    id: 'modpow',
    prompt: `计算 ${pow.base}^${pow.exponent} mod ${pow.modulus} 的值。只回答数字。`,
    answer: modPow(pow.base, pow.exponent, pow.modulus),
    exclusive: null,
    control: false,
    category: 'code',
  });

  const add1 = { a: rng.int(3, 9), b: rng.int(3, 9) };
  questions.push({
    id: 'control-add',
    prompt: `${add1.a} + ${add1.b} 等于多少？只回答数字。`,
    answer: add1.a + add1.b,
    exclusive: null,
    control: true,
    category: 'control',
  });
  questions.push({
    id: 'control-months',
    prompt: '一年有几个月？只回答数字。',
    answer: 12,
    exclusive: null,
    control: true,
    category: 'control',
  });
  const mul1 = { a: rng.int(2, 9), b: rng.int(2, 9) };
  questions.push({
    id: 'control-mul',
    prompt: `${mul1.a} × ${mul1.b} 等于多少？只回答数字。`,
    answer: mul1.a * mul1.b,
    exclusive: null,
    control: true,
    category: 'control',
  });

  return rng.shuffle(questions);
}

interface NumberToken {
  value: number;
  start: number;
  end: number;
}

interface FinalCandidate {
  value: number;
  /** 终答标记在规范化文本中的位置；位置最后者优先。 */
  markerIndex: number;
  numberStart: number;
  numberEnd: number;
}

/** 终答标记：只认明确的收束语，普通叙述里的「答案」不抢判。 */
const FINAL_MARKER_RE =
  /正确答案|最终答案|答案\s*(?:是|为|不是|并非|[:：])|所以[^。；;!?！？\n]{0,12}?是|结果\s*(?:是|为)|final\s+answer|answer\s*(?:is|[:：])|更正为|修正为|应该是|应为|actually|should\s+be|=[ \t]*(?=-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[ \t]*[。.]?[ \t]*$)/gim;

const NOT_ONLY_BEFORE = /(?:\bnot\s+(?:only|just|merely)\b|不只是|不仅是|不仅)[^,;.!?\n]{0,24}$/i;
const NEGATED_BEFORE =
  /(?:不是|并非|而不是|而非|非|不等于|不是答案|不可能是|不能是|不应是|不应该是|不会是|\bnot|\bisn['’]?t|\bno|\bnever|\b(?:cannot|couldn't|mustn't|shouldn't)\s+be|\b(?:can|could|must|should)\s+not\s+be)\s*$/i;

/**
 * 答案文本规范化：
 * - NFKC 统一全角数字/符号；
 * - 只把数字前的 Unicode 减号统一成 ASCII '-'（避免把 5-3 的运算符误当负号）；
 * - 千分位逗号只在完整分组时去掉（"1,2" 不能被拼成 12）；
 * - LaTeX 外壳保留内容且用等长空格填充，保证终答标记位置不漂移。
 */
function normalizeAnswerText(text: string): string {
  let out = text.normalize('NFKC');
  out = out.replace(/[\u2212\u2013\u2014](?=\d)/g, '-');
  out = out.replace(/(?<!\d)\d{1,3}(?:,\d{3})+(?!\d)/g, (m) => m.replace(/,/g, ''));
  return out;
}

function stripLatexShellsPreservingLength(text: string): string {
  let out = text;
  for (let pass = 0; pass < 2; pass += 1) {
    out = out.replace(/\\(?:boxed|text)\s*\{([^{}]*)\}/g, (whole: string, inner: string) => {
      const offset = Math.max(0, whole.indexOf(inner));
      return `${' '.repeat(offset)}${inner}${' '.repeat(Math.max(0, whole.length - offset - inner.length))}`;
    });
  }
  return out;
}

function extractNumberTokens(text: string): NumberToken[] {
  const tokens: NumberToken[] = [];
  // 负号只在不是数字/小数点之后时才算数字的一部分："5-3" 解析为 5 和 3，而不是 5 和 -3。
  // 科学计数法整体作为一个 token（"1e8"=100000000、"1.035e3"=1035）：大数答案（bigmul 可达 1e8）
  // 用科学计数法给出仍是正确答案，不得漏判。指数须紧跟 e/E 与数字，"42 elephants" 不会被误并。
  for (const match of text.matchAll(/(?<![\d.])-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    const start = match.index ?? 0;
    tokens.push({ value: Number(match[0]), start, end: start + match[0].length });
  }
  return tokens;
}

function numbersEqual(a: number, b: number): boolean {
  // 题集答案均为安全整数；42.0 与 42 解析后天然相等，无需相对容差。
  // 大数若使用相对容差，1 亿附近会误收 ±0.05 的非精确答案。
  return a === b;
}

const ARITHMETIC_OPERATOR = /[+\-×*÷/^]/;

/**
 * 数字两侧紧邻算术运算符且另一侧也是数字/小数点时，该数字只是表达式操作数，
 * 不是独立终答；没有 `=` 给出结果前不得当答案计分（"5-3" 不能判成 3 对）。
 */
function isArithmeticOperandAt(text: string, token: NumberToken): boolean {
  let before = token.start - 1;
  while (before >= 0 && /\s/.test(text[before] ?? '')) before -= 1;
  let after = token.end;
  while (after < text.length && /\s/.test(text[after] ?? '')) after += 1;
  const prevChar = before >= 0 ? text[before] ?? '' : '';
  const nextChar = after < text.length ? text[after] ?? '' : '';
  let beforePrev = before - 1;
  while (beforePrev >= 0 && /\s/.test(text[beforePrev] ?? '')) beforePrev -= 1;
  let afterNext = after + 1;
  while (afterNext < text.length && /\s/.test(text[afterNext] ?? '')) afterNext += 1;
  const prevPrevChar = beforePrev >= 0 ? text[beforePrev] ?? '' : '';
  const nextNextChar = afterNext < text.length ? text[afterNext] ?? '' : '';
  if (ARITHMETIC_OPERATOR.test(prevChar) && /[\d.]/.test(prevPrevChar)) return true;
  if (ARITHMETIC_OPERATOR.test(nextChar) && /[\d.]/.test(nextNextChar)) return true;
  return false;
}

function finalNumberWithin(text: string, start: number, limit: number): NumberToken | null {
  const tokens = extractNumberTokens(text.slice(start))
    .filter((token) => token.start <= limit)
    .map((token) => ({ ...token, start: start + token.start, end: start + token.end }))
    .filter((token) => !isArithmeticOperandAt(text, token));
  const first = tokens[0];
  if (first === undefined) return null;
  // 「答案不是 43，是 42」的终答是 42，不是被否定的 43；若窗口内只有否定数字，
  // 仍保留首个候选，让调用方识别「最终答案不是 42」并阻止更早的 42 被回退复活。
  return tokens.find((token) => !isNegatedAt(text, token)) ?? first;
}

function isPostNegated(tail: string): boolean {
  const leading = '[ \\t,，;；]*';
  // 复述题面的问号："42? not 42"；括号内的「错误/是错的」与 "is/was wrong"
  // 也算否定，但「（不是 43）」只否定 43，不能反过来作废前面的 42；「（此答案不正确）」指代的是它前面的候选值。
  if (/^[ \t,，;；]*[?？]/.test(tail)) return true;
  if (
    new RegExp(
      `^${leading}[（(]?[ \\t]*(?:(?:此|该|这个)?(?:答案|回答|结果)[ \\t]*)?(?:(?:是)?(?:错的|错误的|错了|不对|不正确|有误)|错误|(?:(?:is|are|was|were)\\s+(?:definitely\\s+|clearly\\s+|actually\\s+)?)?(?:wrong|incorrect)\\b)`,
      'i',
    ).test(tail)
  ) {
    return true;
  }
  if (
    new RegExp(
      `^${leading}(?:(?:is|are|was|were)\\s+not|(?:is|are|was|were)n['’]?t|not)\\b(?!\\s*-?\\d)`,
      'i',
    ).test(tail)
  ) {
    return true;
  }
  if (new RegExp(`^${leading}(?:不是|并非)(?!\\s*-?\\d)`).test(tail)) return true;
  return false;
}

function isNegatedAt(text: string, token: NumberToken): boolean {
  const before = text.slice(Math.max(0, token.start - 16), token.start);
  const notOnly = NOT_ONLY_BEFORE.test(before);
  if (!notOnly && NEGATED_BEFORE.test(before)) return true;
  return isPostNegated(text.slice(token.end, token.end + 32));
}

export function checkAnswer(text: string, question: Question): boolean {
  const normalized = normalizeAnswerText(text);
  const stripped = stripLatexShellsPreservingLength(normalized);

  // \boxed{...} 是明确的终答标记；取框内最后一个数字。嵌套 \text 用非贪婪匹配，
  // 数字提取本身不受影响（框内最后一个数字即终答）。
  const finals: FinalCandidate[] = [];
  for (const match of normalized.matchAll(/\\boxed\s*\{([\s\S]*?)\}/g)) {
    const inner = match[1] ?? '';
    const innerTokens = extractNumberTokens(inner);
    const last = innerTokens[innerTokens.length - 1];
    if (last === undefined) continue;
    const markerIndex = match.index ?? 0;
    const innerOffset = Math.max(0, match[0].indexOf(inner));
    const numberStart = markerIndex + innerOffset + last.start;
    const absoluteToken = {
      value: last.value,
      start: numberStart,
      end: numberStart + (last.end - last.start),
    };
    if (isArithmeticOperandAt(normalized, absoluteToken)) continue;
    finals.push({
      value: last.value,
      markerIndex,
      numberStart,
      numberEnd: numberStart + (last.end - last.start),
    });
  }
  for (const match of stripped.matchAll(FINAL_MARKER_RE)) {
    if (match.index === undefined) continue;
    const token = finalNumberWithin(stripped, match.index + match[0].length, 12);
    if (token === null) continue;
    finals.push({
      value: token.value,
      markerIndex: match.index,
      numberStart: token.start,
      numberEnd: token.end,
    });
  }

  // 终答位置最后者优先。最后终答否定目标值时直接判错，不能拿更早的肯定出现「复活」；
  // 只有否定的是其他值时才回退宽松匹配（如「答案不是 43，是 42」）。
  const lastFinal = finals.sort((a, b) => a.markerIndex - b.markerIndex)[finals.length - 1];
  if (lastFinal !== undefined) {
    const negated = isNegatedAt(stripped, {
      value: lastFinal.value,
      start: lastFinal.numberStart,
      end: lastFinal.numberEnd,
    });
    if (!negated) return numbersEqual(lastFinal.value, question.answer);
    // 最后终答明确否定目标值时，直接判错；宽松回退不得拿更早的肯定出现把该终答“复活”。
    // 若被否定的是其他值（如「答案不是 43，是 42」），仍允许回退寻找肯定的目标值。
    if (numbersEqual(lastFinal.value, question.answer)) return false;
  }

  // 无可用终答：保留宽松口径——任一肯定位置命中即对。但被否定的同一出现不得算肯定，
  // 纯算术表达式的操作数也不得冒充终答（"5-3" 不是 3）。
  const tokens = extractNumberTokens(stripped);
  if (
    !tokens.some(
      (token) =>
        numbersEqual(token.value, question.answer) &&
        !isNegatedAt(stripped, token) &&
        !isArithmeticOperandAt(stripped, token),
    )
  ) {
    return false;
  }

  // exclusive 只在干扰项确实不在题面时生效：题面已列出的数字是选项，不是模型额外泄漏。
  if (question.exclusive && question.exclusive.length > 0) {
    const promptNumbers = extractNumberTokens(normalizeAnswerText(question.prompt)).map((token) => token.value);
    const active = question.exclusive.filter(
      (distractor) => !promptNumbers.some((value) => numbersEqual(value, distractor)),
    );
    if (active.length > 0 && tokens.some((token) => active.some((value) => numbersEqual(token.value, value)))) {
      return false;
    }
  }
  return true;
}

/** 剔除后有效分母低于原主问题数的 80% → 不再出分（样本太少，比例无统计意义），判 insufficient。 */
const MIN_USABLE_RATIO = 0.8;

interface MainFirstSample {
  question: Question;
  /** 多轮题集下的唯一样本标识：单轮 = 题 id，多轮 = r<轮次>/<题 id>（findings/证据/参考配对统一口径）。 */
  sampleId: string;
  correct: boolean;
  evidenceIds: string[];
}

interface ReferenceAssessment {
  metrics: Record<string, number | string | null>;
  findings: Finding[];
  systematicLevel: 'warn' | 'fail' | null;
}

async function assessQualityReference(
  ctx: ProbeCtx,
  mainFirst: readonly MainFirstSample[],
): Promise<ReferenceAssessment> {
  const metrics: Record<string, number | string | null> = {
    reference_configured: 0,
    reference_main: '0/0',
    reference_delta: 0,
    reference_systematic: 0,
    reference_discordant: 0,
    reference_main_better: 0,
    reference_ref_better: 0,
    reference_mcnemar_p: null,
  };
  const findings: Finding[] = [];
  if (ctx.referenceClient === null || ctx.referenceClient === undefined || !ctx.referenceModel) {
    return { metrics, findings, systematicLevel: null };
  }

  metrics['reference_configured'] = 1;
  const referenceCtx: ProbeCtx = {
    ...ctx,
    client: ctx.referenceClient,
    referenceClient: null,
    referenceModel: null,
    endpoint: 'reference',
    cfg: { ...ctx.cfg, model: ctx.referenceModel },
  };
  let pairedUsable = 0;
  let referenceCorrect = 0;
  let pairedMainCorrect = 0;
  let mainBetter = 0;
  let referenceBetter = 0;
  const mismatchIds: string[] = [];
  const mismatchEvidenceIds: string[] = [];
  const unusableIds: string[] = [];

  // 逐样本配对：多轮题集下同一题 id 会出现多次（不同题面），以 sampleId 区分；
  // 参考端点对与主端点拿到有效首答的完全同一批题面作答。
  for (const mainSample of mainFirst) {
    const question = mainSample.question;
    const messages: ChatMessage[] = [{ role: 'user', content: question.prompt }];
    const call = await chatWithStarveRetry(referenceCtx, {
      probe: 'quality',
      label: `reference main ${mainSample.sampleId}`,
      buildRequest: (maxTokens) => ({
        model: ctx.referenceModel as string,
        messages,
        temperature: 0,
        max_tokens: maxTokens,
      }),
      budget: PROBE_BUDGETS.quality,
      retryBudget: PROBE_BUDGETS.qualityRetry,
    });
    // 与主侧判定契约同口径（见上方 ①）：starved（finish=length）但截断正文已含答案 → 仍计可用并按对/错入配对；
    // 仅 starved 且未命中答案、或请求失败 / 空响应才剔除配对分母。
    // 旧实现对参考侧一刀切剔除 starved：两侧规则不一致，会把参考可用率与配对样本量系统性压低（漏检方向）。
    const referenceStarved = call.starved;
    const referenceBlank = isBlankAnswer(call.result);
    const referenceHit = checkAnswer(call.result.text, question);
    const referenceUsable =
      call.result.ok && ((!referenceStarved && !referenceBlank) || (referenceStarved && referenceHit));
    if (!referenceUsable) {
      unusableIds.push(mainSample.sampleId);
      continue;
    }
    pairedUsable += 1;
    if (referenceHit) referenceCorrect += 1;
    if (mainSample.correct) pairedMainCorrect += 1;
    if (referenceHit !== mainSample.correct) {
      mismatchIds.push(mainSample.sampleId);
      mismatchEvidenceIds.push(...mainSample.evidenceIds, ...call.evidenceIds);
      if (referenceHit) referenceBetter += 1;
      else mainBetter += 1;
    }
  }

  const delta = pairedMainCorrect - referenceCorrect;
  metrics['reference_main'] = `${referenceCorrect}/${pairedUsable}`;
  metrics['reference_delta'] = delta;
  if (pairedUsable === 0) {
    findings.push({
      level: 'warn',
      message: unusableIds.length > 0
        ? `参考端点未返回可配对的首答（${unusableIds.join('、')} 为空响应、截断或请求失败）：本轮不据此判定质量。`
        : '主端点和参考端点没有共同有效样本：本轮不据此判定质量。',
      evidenceIds: [],
    });
    return { metrics, findings, systematicLevel: null };
  }

  if (mismatchIds.length > 0) {
    findings.push({
      level: 'info',
      message: `主/参考首答差异 ${mismatchIds.length} 题（${mismatchIds.join('、')}）；单题差异仅披露，不单独定级。`,
      evidenceIds: mismatchEvidenceIds,
    });
  }
  if (unusableIds.length > 0) {
    findings.push({
      level: 'info',
      message: `参考端点 ${unusableIds.length} 题无有效首答（${unusableIds.join('、')}），已从配对分母剔除，不按答错计分。`,
      evidenceIds: [],
    });
  }

  const deficit = referenceCorrect - pairedMainCorrect;
  const relativeDeficit = referenceCorrect > 0 ? deficit / referenceCorrect : 0;
  // McNemar 精确单侧检验：把配对分歧样本（discordant = 恰好一侧答对的题数）放到「两侧无差异」的
  // Binomial(0.5) 零假设下，问 reference 多对 ≥ referenceBetter 题的概率。数量门槛（少对 ≥3 题且
  // 相对差距 ≥25%）之外再要求统计显著性（p ≤ 0.15）才升级系统性差分——小样本运气差分或
  // 反向分歧共存（主端点也有多对）时 p 会变大，避免假定罪；fail（定论级）要求更强显著性 p ≤ 0.05。
  const discordant = mainBetter + referenceBetter;
  const mcnemarP = exactMcNemarP(discordant, referenceBetter);
  metrics['reference_discordant'] = discordant;
  metrics['reference_main_better'] = mainBetter;
  metrics['reference_ref_better'] = referenceBetter;
  metrics['reference_mcnemar_p'] = Math.round(mcnemarP * 10000) / 10000;
  const systematic = deficit >= 3 && relativeDeficit >= 0.25 && mcnemarP <= 0.15;
  metrics['reference_systematic'] = systematic ? 1 : 0;
  if (!systematic) return { metrics, findings, systematicLevel: null };

  const referenceAccuracy = referenceCorrect / pairedUsable;
  const mainAccuracy = pairedMainCorrect / pairedUsable;
  const systematicLevel =
    referenceAccuracy >= 0.9 && mainAccuracy < 0.6 && mcnemarP <= 0.05 ? 'fail' : 'warn';
  findings.push({
    level: systematicLevel,
    message:
      `参考端点首答 ${referenceCorrect}/${pairedUsable}，主端点首答 ${pairedMainCorrect}/${pairedUsable}；` +
      `主端点少对 ${deficit} 题（相对差距 ${(relativeDeficit * 100).toFixed(1)}%，` +
      `配对分歧 ${discordant} 题中参考多对 ${referenceBetter} 题、主端点多对 ${mainBetter} 题，` +
      `McNemar 精确检验 p=${mcnemarP.toFixed(4)}），构成系统性质量差分。`,
    evidenceIds: mismatchEvidenceIds,
  });
  return { metrics, findings, systematicLevel };
}

export async function probeQuality(ctx: ProbeCtx): Promise<ProbeOutcome> {
  const findings: Finding[] = [];
  const metrics: Record<string, number | string | null> = {};
  // 题集轮数：缺省 1 轮（12 主问题 + 3 控制题）；--deep 3 轮；显式 --quality-samples 优先。
  // 每轮沿同一 rng 顺序生成一套全新程序化题面（同 seed 可复现），多轮聚合 pass@1——
  // 把单轮 12 题的小样本运气升级为统计上更稳的结论；控制题逐轮重新生成，仍须全对。
  const qualityRounds = ctx.cfg.qualitySamples ?? (ctx.cfg.deep ? 3 : 1);
  // 采样计划先行展开：逐轮生成题集；多轮时用 r<轮次>/ 前缀区分同 id 的不同题面。
  const plan: Array<{ question: Question; sampleId: string }> = [];
  for (let round = 0; round < qualityRounds; round += 1) {
    const prefix = qualityRounds > 1 ? `r${round + 1}/` : '';
    for (const question of generateQuestions(ctx.rng)) {
      plan.push({ question, sampleId: `${prefix}${question.id}` });
    }
  }

  let controlCorrect = 0;
  let mainCorrect = 0;
  let mainTotal = 0;
  let controlTotal = 0;
  let excluded = 0;
  let unavailableSamples = 0;
  let emptySamples = 0;
  let mainEmpty = 0;
  let controlEmpty = 0;
  let controlStarved = 0;
  // v0.2.2 复采样语义（v0.3.0 保持）：retriedCount = 触发复采样的主问题数（含复采样失败/starved 的），
  // recoveredCount = 复采样答对的主问题数（只记 main_recovered 证据，不改变首答计分）。
  let retriedCount = 0;
  let recoveredCount = 0;
  let blankRetriedCount = 0;
  let streamFallbackCount = 0;
  const streamFallbackEvidenceIds: string[] = [];
  const wrong: string[] = [];
  const mainFirst: MainFirstSample[] = [];

  for (const { question, sampleId } of plan) {
    if (question.control) controlTotal += 1;
    else mainTotal += 1;
    const messages: ChatMessage[] = [{ role: 'user', content: question.prompt }];
    // 预算实测：thinking 模型在 64 tokens 下推理即占满预算（content 空/截断），256 基本可用，仍截断升 512 重试一次。
    const call = await chatWithStarveRetry(ctx, {
      probe: 'quality',
      label: `${question.control ? 'control' : 'main'} ${sampleId}`,
      buildRequest: (maxTokens) => ({ model: ctx.cfg.model, messages, temperature: 0, max_tokens: maxTokens }),
      budget: PROBE_BUDGETS.quality,
      retryBudget: PROBE_BUDGETS.qualityRetry,
    });
    if (call.blankRetried) blankRetriedCount += 1;
    if (call.streamFallback) {
      streamFallbackCount += 1;
      streamFallbackEvidenceIds.push(...call.evidenceIds);
    }
    // 判定契约：
    // ① starved（finish=length）但答案已出现在（截断）正文中 → 正常计对；
    // ② 重试后仍 starved 且无答案 → 该题剔除分母 + warn（证据不足，不得按答错计 0）；
    // ③ 请求未成功（传输故障/5xx/上游错误载荷/非尺寸类 4xx）→ 同样剔除分母（证据不足），
    //    只有「拿到答案且答错」才计错。历史缺陷（层 3 审查）：请求失败原被计为答错，
    //    在有效样本刚过 MIN_USABLE_RATIO 的窄带里（n=15 时可用 12~14）可把正确率压到 <40
    //    触发质量硬红线封顶 45 —— 用「没答上来」冒充「答错了」属诬告。
    //    （控制题全对只能排除整体故障，不能排除「长题被拒/长题网络失败」的选择性失败。）
    const starved = call.starved;
    const unavailable = !call.result.ok;
    const blank = isBlankAnswer(call.result);
    const hit = checkAnswer(call.result.text, question);
    const label = `${question.control ? '控制题' : '题'} ${sampleId}`;
    if (!question.control && ((!starved && !unavailable && !blank) || (starved && hit))) {
      mainFirst.push({ question, sampleId, correct: hit, evidenceIds: call.evidenceIds });
    }
    if (question.control) {
      if (starved) {
        if (hit) {
          controlCorrect += 1;
        } else {
          controlStarved += 1;
          findings.push({
            level: 'warn',
            message: `控制题 ${sampleId} 因推理占满预算未作答（升预算重试仍截断，期望 ${question.answer}）：证据不足，本次质量结论不可信。`,
            evidenceIds: call.evidenceIds,
          });
        }
      } else if (unavailable) {
        // 请求失败时即使上游残留正文碰巧含答案，也不得把「未成功响应」当成控制题通过——
        // 否则端点故障会被残缺证据洗白，控制题失去「排除整体故障」的作用。
        findings.push({
          level: 'warn',
          message: `控制题 ${sampleId} 未通过（期望 ${question.answer}，请求失败 ${call.result.error ?? 'unknown'}）：端点当前不可用或严重异常，本次质量结论不可信。`,
          evidenceIds: call.evidenceIds,
        });
      } else if (blank) {
        // HTTP 200 空文本不是「答错」：没有答案可判，控制题同样不能算通过。
        emptySamples += 1;
        controlEmpty += 1;
        findings.push({
          level: 'warn',
          message: `控制题 ${sampleId} 返回空响应（HTTP 200，无 content${call.blankRetried ? '，已自动改用流式回退仍为空' : ''}；期望 ${question.answer}）：未获得答案，本次质量结论不可信（空响应 ≠ 答错）。`,
          evidenceIds: call.evidenceIds,
        });
      } else if (hit) {
        controlCorrect += 1;
      } else {
        findings.push({
          level: 'warn',
          message: `控制题 ${sampleId} 未通过（期望 ${question.answer}，响应：${preview(call.result.text)}）：端点当前不可用或严重异常，本次质量结论不可信。`,
          evidenceIds: call.evidenceIds,
        });
      }
    } else if (starved) {
      // 截断正文已含答案仍按计对（思考型模型常见：答案先出、后续推理被 max_tokens 截断）。
      if (hit) {
        mainCorrect += 1;
      } else {
        excluded += 1;
        findings.push({
          level: 'warn',
          message: `题 ${sampleId} 因推理占满预算未作答（升预算重试仍截断）：该题剔除分母，不计入答错。`,
          evidenceIds: call.evidenceIds,
        });
      }
    } else if (unavailable) {
      unavailableSamples += 1;
      findings.push({
        level: 'warn',
        message: `题 ${sampleId} 请求未成功（${call.result.error ?? 'unknown'}${call.result.attempts > 1 ? `；已尝试 ${call.result.attempts} 次` : ''}）：该题剔除分母（未获得答案 ≠ 答错）。`,
        evidenceIds: call.evidenceIds,
      });
    } else if (blank) {
      // 200 空文本：未获得答案，剔除分母且不触发复采样（复采样只会放大请求量，不能把空响应当答错）。
      emptySamples += 1;
      mainEmpty += 1;
      findings.push({
        level: 'warn',
        message: `题 ${sampleId} 返回空响应（HTTP 200，无 content${call.blankRetried ? '，已自动改用流式回退仍为空' : ''}）：该题剔除分母（空响应 ≠ 答错）。`,
        evidenceIds: call.evidenceIds,
      });
    } else if (hit) {
      mainCorrect += 1;
    } else {
      // v0.2.2 抗噪（F1）：干净答错 = 拿到答案（ok 且非 starved）但判错。仅对主问题复采样一次
      // （同题同 messages、temperature 0.7），复采样答对只记入 main_recovered 证据，不改变 pass@1；
      // 复采样仍错或未产出可用答案则维持首答判错。控制题/starved/请求失败分支不触发（不得扩大复采样面）。
      retriedCount += 1;
      const resampleBudget = call.retried ? PROBE_BUDGETS.qualityRetry : PROBE_BUDGETS.quality;
      const resampleRequest: ChatRequest = { model: ctx.cfg.model, messages, temperature: 0.7, max_tokens: resampleBudget };
      const resample = await ctx.client.chat(resampleRequest);
      const resampleEvidence = recordCall(ctx.evidence, {
        probe: 'quality',
        label: `${sampleId} (resample@0.7)`,
        request: { model: ctx.cfg.model, stream: false, temperature: 0.7, maxTokens: resampleBudget, messages },
        result: resample,
      });
      // 与 ① 判定契约一致：复采样 starved（截断）但截断正文已含答案可按计对；
      // 但请求失败（ok=false）的残缺正文不得洗白——失败样本绝不能因 partial 文本碰巧含答案而计对。
      const recovered = resample.ok && checkAnswer(resample.text, question);
      if (recovered) {
        mainCorrect += 1;
        recoveredCount += 1;
        findings.push({
          level: 'info',
          message: `题 ${sampleId} 首答错误、复采样（temperature 0.7）答对，仅记为复采证据（main_recovered），不改变 pass@1 首答计分；首答响应：${preview(call.result.text)}`,
          evidenceIds: [...call.evidenceIds, resampleEvidence.id],
        });
      } else {
        wrong.push(sampleId);
        // 复采样空响应/截断/请求失败都不是「复采样仍错」：没有可判定的答案，不能按答错归因。
        const resampleClean = resample.ok && !isStarved(resample) && !isBlankAnswer(resample);
        findings.push({
          level: 'warn',
          message: resampleClean
            ? `题 ${sampleId} 答错（复采样仍错；期望 ${question.answer}，首答响应：${preview(call.result.text)}）`
            : `题 ${sampleId} 答错（复采样未产出可用答案（空响应 ≠ 答错）；期望 ${question.answer}，响应：${preview(call.result.text)}）`,
          evidenceIds: [...call.evidenceIds, resampleEvidence.id],
        });
      }
    }
  }

  const usable = mainTotal - excluded - unavailableSamples - mainEmpty;
  // —— pass@1 主口径（2026-10-19 图纸双审裁决）：质量主指标 = 首答正确率；
  // metrics['main'] 记首答（与 headline/评分同口径），metrics['main_recovered'] 记两次机会口径。
  const firstCorrect = mainCorrect - recoveredCount;
  metrics['main'] = `${firstCorrect}/${usable}`;
  metrics['main_recovered'] = `${mainCorrect}/${usable}`;
  metrics['metric_version'] = 'pass1';
  metrics['quality_samples'] = qualityRounds;
  metrics['main_total'] = mainTotal;
  metrics['controls'] = `${controlCorrect}/${controlTotal}`;
  metrics['excluded'] = excluded;
  if (unavailableSamples > 0) metrics['unavailable'] = unavailableSamples;
  if (emptySamples > 0) metrics['empty'] = emptySamples;
  if (retriedCount > 0) metrics['retried'] = retriedCount;
  if (recoveredCount > 0) metrics['recovered'] = recoveredCount;
  if (blankRetriedCount > 0) metrics['blank_retried'] = blankRetriedCount;
  if (streamFallbackCount > 0) metrics['stream_fallbacks'] = streamFallbackCount;

  // 分项类目只做诊断：分母只含可判定首答（含 starved 截断正文命中），复采样恢复只计 total
  // 不计首答 correct；空响应/失败/截断无答案不计入，避免把「没答」当「答错」污染类目。
  const categoryStats = new Map<string, { correct: number; total: number }>();
  for (const sample of mainFirst) {
    const category = sample.question.category;
    if (category === undefined || category.length === 0 || category === 'control') continue;
    const entry = categoryStats.get(category) ?? { correct: 0, total: 0 };
    entry.total += 1;
    if (sample.correct) entry.correct += 1;
    categoryStats.set(category, entry);
  }
  for (const [category, stats] of [...categoryStats.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    metrics[`category_${category}`] = `${stats.correct}/${stats.total}`;
  }
  if (streamFallbackCount > 0) {
    findings.push({
      level: 'info',
      message: `质量探针有 ${streamFallbackCount} 题非流式空响应，已自动改用流式回退并取得答案（空响应 ≠ 答错）。`,
      evidenceIds: streamFallbackEvidenceIds,
    });
  }

  // Reference differential runs even when the main-side result is insufficient: the
  // comparison still explains whether a weak result is endpoint-specific.
  const referenceAssessment = await assessQualityReference(ctx, mainFirst);
  Object.assign(metrics, referenceAssessment.metrics);
  findings.push(...referenceAssessment.findings);

  if (controlCorrect < controlTotal) {
    return {
      id: 'quality',
      status: 'insufficient',
      score: null,
      level: 'unknown',
      headline:
        controlStarved > 0
          ? `控制题未产出答案（${controlStarved} 题推理占满预算未作答）：证据不足，质量评分不可信`
          : controlEmpty > 0
            ? `控制题未获得有效答案（${controlEmpty} 题空响应${blankRetriedCount > 0 ? '，已自动重试/流式回退仍为空' : ''}）：端点异常，质量评分不可信`
            : `控制题未全对（${controlCorrect}/${controlTotal}）：端点异常或拒答，质量评分不可信`,
      findings,
      metrics,
    };
  }
  if (usable <= 0) {
    return {
      id: 'quality',
      status: 'insufficient',
      score: null,
      level: 'unknown',
      headline: `主问题全部被剔除（0/${mainTotal} 有效：推理占满预算/请求失败/空响应${blankRetriedCount > 0 ? '，空响应已重试/流式回退' : ''}）：证据不足，无法评分`,
      findings,
      metrics,
    };
  }
  if (usable < mainTotal * MIN_USABLE_RATIO) {
    const reasons = [
      excluded > 0 ? `${excluded} 题推理占满预算` : '',
      unavailableSamples > 0 ? `${unavailableSamples} 题请求未成功` : '',
      mainEmpty > 0 ? `${mainEmpty} 题空响应${blankRetriedCount > 0 ? '（已重试/流式回退）' : ''}` : '',
    ]
      .filter((s) => s !== '')
      .join('、');
    return {
      id: 'quality',
      status: 'insufficient',
      score: null,
      level: 'unknown',
      headline: `有效样本不足（${usable}/${mainTotal}，其余因${reasons || '证据不足'}剔除）：证据不足，无法评分`,
      findings,
      metrics,
    };
  }

  // —— pass@1 判定（阈值不变：0.9/0.6；语义从「两次机会」改为「首答」）——
  // pass 既要求可用样本首答 ≥90%，也要求主问题覆盖 ≥90%：2 题空响应 + 10 题全对
  // 不能因剔除分母而洗成 100。fail 需同时满足首答 <0.6、复采后仍 <0.6、首答准确率
  // 95% Wilson 上界 <0.6；上界未排除 60% 时降 warn 并披露样本不足。
  const pass1 = firstCorrect / usable;
  const twoChance = mainCorrect / usable;
  const mainCoverage = usable / mainTotal;
  // CI 先算：fail 门控需要 95% 上界；指标与证据强度输出保持原口径（首答/可用样本）。
  const ciLow = wilsonLowerBound(firstCorrect, usable, 1.96);
  const ciHigh = wilsonUpperBound(firstCorrect, usable, 1.96);
  const ciWidth = ciHigh - ciLow;
  metrics['accuracy_ci95_low'] = Math.round(ciLow * 1000) / 1000;
  metrics['accuracy_ci95_high'] = Math.round(ciHigh * 1000) / 1000;
  metrics['accuracy_ci95_width'] = Math.round(ciWidth * 1000) / 1000;
  // 证据强度（仅披露，不参与判定阈值）：有效样本越多、区间越窄，结论越接近「可靠」。
  // high：≥45 个有效样本且 CI 宽 ≤0.10（约 4 轮题集全有效）；medium：≥24 且 ≤0.15；否则 low。
  const evidenceStrength =
    usable >= 45 && ciWidth <= 0.1 ? 'high' : usable >= 24 && ciWidth <= 0.15 ? 'medium' : 'low';
  metrics['evidence_strength'] = evidenceStrength;
  findings.push({
    level: 'info',
    message: `首答准确率 95% 置信区间为 [${(ciLow * 100).toFixed(1)}%, ${(ciHigh * 100).toFixed(1)}%]（证据强度 ${evidenceStrength}）` +
      (ciWidth > 0.15 ? '：样本量偏小、区间较宽，结论置信度有限，建议复测或用 --quality-samples/--deep 扩样后再定性。' : '。'),
    evidenceIds: [],
  });

  let score: number;
  let level: ProbeOutcome['level'];
  let whitewashRescued = false;
  let coverageLimited = false;
  let significanceLimited = false;
  const recoveredNote = recoveredCount > 0 ? `，复采样恢复 ${recoveredCount} 题` : '';
  if (pass1 >= 0.9 && mainCoverage >= 0.9) {
    level = 'pass';
    score = Math.round(pass1 * 100);
  } else if (pass1 >= 0.6) {
    // 可用样本首答达标但主问题覆盖不足：不判 pass，按覆盖比例计分（2 空响应 + 10 全对 = 83）。
    level = 'warn';
    score = Math.round(Math.min(pass1, mainCoverage) * 100);
    // 只有「首答本身达标、但覆盖不足」才是覆盖门控；8/12 之类的低准确率走普通 warn。
    coverageLimited = pass1 >= 0.9 && mainCoverage < 0.9;
    if (coverageLimited) {
      findings.push({
        level: 'warn',
        message: `首答正确率按可用样本为 ${firstCorrect}/${usable}，但主问题覆盖仅 ${usable}/${mainTotal}（${mainTotal - usable} 题无有效答案被剔除）：未达 90% 覆盖通过线，不判 pass，按覆盖比例计 ${score} 分。`,
        evidenceIds: [],
      });
    }
  } else if (twoChance >= 0.6) {
    // 首答跌破 0.6 线但复采样恢复：随机失误不定罪，warn；分数只按首答（pass@1）计，
    // 不再给复采样加分/封顶 80——复采只是避免误判 fail，不是洗白通道。
    level = 'warn';
    score = Math.round(pass1 * 100);
    whitewashRescued = true;
  } else if (ciHigh < 0.6) {
    level = 'fail';
    score = Math.round(pass1 * 100);
  } else {
    // 首答与复采都低于 0.6，但 95% 上界仍 ≥0.6：小样本不足以排除真实准确率 ≥60%，
    // 只降 warn 并披露，不用「疑似降智」定罪。
    level = 'warn';
    score = Math.round(pass1 * 100);
    significanceLimited = true;
    findings.push({
      level: 'warn',
      message: `首答 ${firstCorrect}/${usable}（${(pass1 * 100).toFixed(1)}%），复采样后 ${mainCorrect}/${usable}；首答准确率 95% 置信上界 ${(ciHigh * 100).toFixed(1)}% ≥ 60%，样本不足以排除真实准确率 ≥60%，不判 fail，建议扩样。`,
      evidenceIds: [],
    });
  }

  if (referenceAssessment.systematicLevel !== null) {
    const cap = referenceAssessment.systematicLevel === 'fail' ? 45 : 70;
    score = Math.min(score, cap);
    if (referenceAssessment.systematicLevel === 'fail' || level === 'pass') {
      level = referenceAssessment.systematicLevel;
    }
  }

  const excludedNote = excluded > 0 ? `，另有 ${excluded} 题因推理占满预算剔除分母` : '';
  const coverageNote =
    usable < mainTotal
      ? `，主问题覆盖 ${usable}/${mainTotal}（${mainTotal - usable} 题无有效答案被剔除）`
      : '';
  const referenceFail = referenceAssessment.systematicLevel === 'fail';
  let headline: string;
  if (level === 'pass') {
    headline = `质量题集通过：首答 ${firstCorrect}/${usable}${coverageNote}（控制题全对${excludedNote}${recoveredNote}）`;
  } else if (level === 'warn') {
    if (whitewashRescued) {
      headline = `质量未达通过线：首答仅 ${firstCorrect}/${usable}，复采样恢复至 ${mainCorrect}/${usable}（随机失误不足以定罪${excludedNote}）`;
    } else if (coverageLimited) {
      headline = `质量未达通过线：首答 ${firstCorrect}/${usable}，但主问题覆盖仅 ${usable}/${mainTotal}（${mainTotal - usable} 题无有效答案被剔除，未达 90% 覆盖线）`;
    } else if (significanceLimited) {
      headline = `质量未达通过线：首答 ${firstCorrect}/${usable}，复采样后 ${mainCorrect}/${usable}，样本不足以排除真实准确率 ≥60%（见置信区间）`;
    } else {
      headline = `质量未达通过线：首答 ${firstCorrect}/${usable}，错误集中在 ${wrong.slice(0, 4).join('、')}${excludedNote}${recoveredNote}`;
    }
  } else {
    headline = referenceFail
      ? `质量判定不通过：参考端点系统性优于主端点（首答 ${firstCorrect}/${usable}，参考 ${metrics['reference_main']}，见明细）`
      : `疑似降智：首答仅 ${firstCorrect}/${usable} 正确，复采样后 ${mainCorrect}/${usable} 仍未达 0.6 线（控制题全对），已答错 ${wrong.length} 题${excludedNote}`;
  }

  // 恢复率防洗白（F1 裁决口径，2026-10-19 收窄为纯披露）：端点识别「重复提问」后策略性作答时，
  // 复采样恢复率会异常高——只披露提醒人工复核，不再参与计分/判定（pass@1 主口径下复采样
  // 答对已不影响 pass 线，旧「过半依赖复采样 cap80」分支失去存在意义，删除）。
  if (retriedCount > 0 && recoveredCount >= 3 && recoveredCount / retriedCount >= 0.9 && firstCorrect <= Math.floor(mainTotal / 2)) {
    findings.push({
      level: 'info',
      message: `复采样恢复率异常高（${recoveredCount}/${retriedCount}，首答正确 ${firstCorrect}/${mainTotal}）：不排除端点识别重复提问后策略性作答，建议人工复核。`,
      evidenceIds: [],
    });
  }

  findings.push({
    level: 'info',
    message: `题集为程序化生成（seed=${ctx.rng.seed}，共 ${qualityRounds} 轮 ${mainTotal} 主问题 + ${controlTotal} 控制题），答案可在报告中复算；控制题全对用于排除端点整体故障。`,
    evidenceIds: [],
  });
  return { id: 'quality', status: 'ok', score, level, headline, findings, metrics };
}

function preview(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > 40 ? `${oneLine.slice(0, 40)}…` : oneLine;
}
