// web 控制台 0.3 改版契约：一键粘贴解析（非网关渠道导入）、主题/首屏三项/折叠结构、结果大字结论与异常置顶。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { WebApp } from '../../web/app.js';

function locateWebDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(dir, 'web', 'app.js'))) return join(dir, 'web');
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('未找到 web/ 目录：请先构建并在仓库内运行测试。');
}

const webDir = locateWebDir();
const webApp = (await import(pathToFileURL(join(webDir, 'app.js')).href)) as WebApp;
const { parseQuickPaste, renderScorecard, buildCommand } = webApp;
const html = readFileSync(join(webDir, 'index.html'), 'utf8');
const appSource = readFileSync(join(webDir, 'app.js'), 'utf8');

// ---------------------------------------------------------------------------
// parseQuickPaste：多格式解析
// ---------------------------------------------------------------------------

test('parseQuickPaste：bash 多行 curl（反斜杠续行 + Authorization Bearer + -d JSON）→ 三项全中并清理端点后缀', () => {
  const input = [
    'curl https://relay.example.com/v1/chat/completions \\',
    '  -H "Authorization: Bearer sk-bash1234567890" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"ping"}]}'`,
  ].join('\n');
  const r = parseQuickPaste(input);
  assert.equal(r.error, null);
  assert.deepEqual(r, {
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-bash1234567890',
    model: 'gpt-4o',
    found: ['接口地址', 'API Key', '模型 ID'],
    error: null,
  });
});

test('parseQuickPaste：cmd ^ 续行 / 转义 JSON / 粘连短参数（-Hxxx / -d{...}）/ --url', () => {
  const cmd = [
    'curl.exe ^',
    '  --url "https://cmd.example.com/v1/responses" ^',
    '  -H "Authorization: Bearer sk-cmd987654321" ^',
    '  --data-raw "{\\"model\\":\\"o3-mini\\"}"',
  ].join('\n');
  const rCmd = parseQuickPaste(cmd);
  assert.equal(rCmd.baseUrl, 'https://cmd.example.com/v1');
  assert.equal(rCmd.apiKey, 'sk-cmd987654321');
  assert.equal(rCmd.model, 'o3-mini');

  const attached = parseQuickPaste(`curl -H"Authorization: Bearer sk-att123456789" -d'{"model":"glm-4.6"}' https://att.example.com/v1/`);
  assert.equal(attached.baseUrl, 'https://att.example.com/v1');
  assert.equal(attached.apiKey, 'sk-att123456789');
  assert.equal(attached.model, 'glm-4.6');
});

test('parseQuickPaste：PowerShell 反引号续行、x-api-key、Invoke-RestMethod 与 $env: 变量', () => {
  const psCurl = "curl.exe `\n  \"https://ps.example.com/v1/messages\" `\n  -H \"x-api-key: sk-ant-ps123456789\" `\n  -d '{\"model\":\"claude-sonnet-4-5\"}'";
  const rCurl = parseQuickPaste(psCurl);
  assert.equal(rCurl.apiKey, 'sk-ant-ps123456789');
  assert.equal(rCurl.model, 'claude-sonnet-4-5');
  assert.equal(rCurl.baseUrl, 'https://ps.example.com/v1');

  const irm = 'Invoke-RestMethod -Uri "https://irm.example.com/v1/chat/completions" -Headers @{ Authorization = "Bearer sk-irm123456789" } -Body \'{"model":"deepseek-chat"}\'';
  assert.deepEqual(parseQuickPaste(irm).found, ['接口地址', 'API Key', '模型 ID']);
  assert.equal(parseQuickPaste(irm).apiKey, 'sk-irm123456789');

  const envPs = '$env:OPENAI_BASE_URL = "https://env.example.com/v1/"\n$env:OPENAI_API_KEY="sk-psenv123456"\nMODEL=gpt-4.1-mini';
  const rEnv = parseQuickPaste(envPs);
  assert.deepEqual([rEnv.baseUrl, rEnv.apiKey, rEnv.model], ['https://env.example.com/v1', 'sk-psenv123456', 'gpt-4.1-mini']);
});

test('parseQuickPaste：JSON（含 Claude Code env 块）优先主模型、忽略 SMALL_FAST_MODEL；兼容 Markdown 代码块包裹', () => {
  const config = JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://cc.example.com/v1/',
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-api03-abcdef123456',
      ANTHROPIC_MODEL: 'claude-sonnet-4-5',
      ANTHROPIC_SMALL_FAST_MODEL: 'claude-haiku-4-5',
    },
  });
  const r = parseQuickPaste(config);
  assert.equal(r.baseUrl, 'https://cc.example.com/v1');
  assert.equal(r.apiKey, 'sk-ant-api03-abcdef123456');
  assert.equal(r.model, 'claude-sonnet-4-5');

  const fenced = `把下面配置粘进去：\n\`\`\`json\n{"base_url":"https://fence.example.com/v1","api_key":"sk-fence123456789","model":"gemini-2.5-pro"}\n\`\`\``;
  const rFence = parseQuickPaste(fenced);
  assert.deepEqual([rFence.baseUrl, rFence.apiKey, rFence.model], ['https://fence.example.com/v1', 'sk-fence123456789', 'gemini-2.5-pro']);
});

test('parseQuickPaste：export / set / Python dict / 中文键名（全角冒号）', () => {
  const cases: Array<[string, string, string, string]> = [
    ['export BASE_URL="https://sh.example.com/v1"\nexport API_KEY="sk-export123456"\nexport MODEL="gpt-4o-mini"', 'https://sh.example.com/v1', 'sk-export123456', 'gpt-4o-mini'],
    ['set OPENAI_BASE_URL=https://win.example.com/v1\nset OPENAI_API_KEY=sk-set123456789\nset OPENAI_MODEL=gpt-5-mini', 'https://win.example.com/v1', 'sk-set123456789', 'gpt-5-mini'],
    ["{'base_url': 'https://py.example.com/v1', 'api_key': 'sk-py1234567890', 'model': 'gpt-4o-mini'}", 'https://py.example.com/v1', 'sk-py1234567890', 'gpt-4o-mini'],
    ['接口地址：https://foo.example.com/v1/\n密钥：sk-chn123456789\n模型：deepseek-chat', 'https://foo.example.com/v1', 'sk-chn123456789', 'deepseek-chat'],
    ['API Base URL: https://u.example.com/v1\nAPI Key: sk-api1234567890\nModel Name: kimi-k2', 'https://u.example.com/v1', 'sk-api1234567890', 'kimi-k2'],
  ];
  for (const [input, baseUrl, apiKey, model] of cases) {
    const r = parseQuickPaste(input);
    assert.equal(r.error, null, input);
    assert.deepEqual([r.baseUrl, r.apiKey, r.model], [baseUrl, apiKey, model], input);
  }
});

test('parseQuickPaste：一行「URL Key 模型ID」与部分识别（不误把带小数点模型 ID 当主机）', () => {
  const three = parseQuickPaste('https://one.example.com/v1 sk-onekey123456789 glm-4.6');
  assert.deepEqual([three.baseUrl, three.apiKey, three.model], ['https://one.example.com/v1', 'sk-onekey123456789', 'glm-4.6']);

  const two = parseQuickPaste('https://two.example.com/v1 sk-onlykey123456');
  assert.equal(two.baseUrl, 'https://two.example.com/v1');
  assert.equal(two.apiKey, 'sk-onlykey123456');
  assert.equal(two.model, '');
  assert.deepEqual(two.found, ['接口地址', 'API Key']);
  assert.equal(two.error, null);

  const cli = parseQuickPaste('model-xray test --base-url=https://cli.example.com/v1 --model gpt-5.2');
  assert.equal(cli.baseUrl, 'https://cli.example.com/v1');
  assert.equal(cli.model, 'gpt-5.2');
});

// ---------------------------------------------------------------------------
// parseQuickPaste：安全（占位符 / URL 清洗 / 错误脱敏 / key 不进命令串）
// ---------------------------------------------------------------------------

test('parseQuickPaste：占位符密钥与占位模型一律不填（不回填进表单）', () => {
  const placeholders = ['<YOUR_API_KEY>', '${API_KEY}', '$API_KEY', '%API_KEY%', '你的API密钥', 'your-api-key', 'sk-xxxxxxxxxxxx', 'sk-...abc'];
  for (const ph of placeholders) {
    const r = parseQuickPaste(`curl https://p.example.com/v1 -H "Authorization: Bearer ${ph}" -d '{"model":"<model>"}'`);
    assert.equal(r.apiKey, '', `占位符不应被识别为 Key：${ph}`);
    assert.equal(r.model, '', `占位模型不应被识别：${ph}`);
    assert.deepEqual(r.found, ['接口地址']);
    assert.equal(r.error, null);
  }
});

test('parseQuickPaste：URL 的 query key 被提取且 baseUrl 剥掉 query/hash/userinfo；userinfo 密码可作 Key', () => {
  const q = parseQuickPaste('https://q.example.com/v1/chat/completions?key=sk-querykey123456789&foo=1#frag');
  assert.equal(q.baseUrl, 'https://q.example.com/v1');
  assert.equal(q.apiKey, 'sk-querykey123456789');
  assert.ok(!q.baseUrl.includes('?') && !q.baseUrl.includes('#'));

  const u = parseQuickPaste('curl https://user:sk-pass1234567890@auth.example.com/v1/ -d \'{"model":"m1"}\'');
  assert.equal(u.baseUrl, 'https://auth.example.com/v1');
  assert.equal(u.apiKey, 'sk-pass1234567890');
  assert.ok(!u.baseUrl.includes('@'));
});

test('parseQuickPaste：错误文案绝不回显原文、key 或 HTML 注入载荷', () => {
  const secret = 'sk-supersecretkey998877';
  const badInputs = [
    '',
    '   \n  ',
    `base_url=ftp://relay.example.com/v1?key=${secret}`,
    `ftp://relay.example.com/v1?key=${secret}`,
    '<img src=x onerror=alert(1)> 普通说明文字',
    '<script>alert("x")</script>',
    null,
    undefined,
    12345,
    { apiKey: secret },
  ];
  for (const input of badInputs) {
    const r = parseQuickPaste(input);
    assert.equal(r.found.length, 0, JSON.stringify(input));
    assert.ok(r.error !== null && r.error.length > 0, JSON.stringify(input));
    assert.ok(!String(r.error).includes(secret), `错误不得含 key：${r.error}`);
    assert.ok(!String(r.error).includes('<img') && !String(r.error).includes('<script'), `错误不得含 HTML：${r.error}`);
  }
  // 夹杂 HTML 噪声的真实 sk- Key 仍可被识别填表，但返回的结构化字段绝不含 HTML 标签文本
  const mixed = parseQuickPaste(`<img src=x onerror=alert(1)> ${secret} 备注`);
  assert.equal(mixed.apiKey, secret);
  assert.equal(mixed.error, null);
  for (const field of [mixed.baseUrl, mixed.apiKey, mixed.model]) {
    assert.ok(!field.includes('<') && !field.includes('onerror'), field);
  }
});

test('parseQuickPaste → buildCommand：解析出的三项可直接生成命令且命令串不含 key', () => {
  const r = parseQuickPaste('curl https://relay.example.com/v1/chat/completions -H "Authorization: Bearer sk-live1234567890" -d \'{"model":"gpt-4o"}\'');
  const cmd = buildCommand({
    baseUrl: r.baseUrl, model: r.model, claimedContext: '', expect: [],
    priceInput: '', priceOutput: '', priceCachedRead: '', priceThreshold: '',
    priceInput2: '', priceOutput2: '', priceCachedRead2: '',
    seed: '', timeout: '', out: '', baseline: '', deep: false, dryRun: false, yes: true,
  });
  assert.equal(cmd.error, null);
  assert.equal(cmd.command.includes('sk-'), false);
  assert.equal(cmd.command.includes('--key'), false);
  assert.ok(cmd.command.includes("--base-url 'https://relay.example.com/v1'"), cmd.command);
  assert.ok(cmd.command.includes("--model 'gpt-4o'"), cmd.command);
});

// ---------------------------------------------------------------------------
// renderScorecard：大字总分 + 结论 + 异常置顶 + 折叠明细
// ---------------------------------------------------------------------------

function outcome(id: string, extra: Record<string, unknown> = {}) {
  return { id, level: 'pass', score: 95, status: 'ok', headline: `${id} 正常`, findings: [], metrics: {}, ...extra };
}

function report(overrides: Record<string, unknown> = {}) {
  return {
    meta: { model: 'gpt-4o' },
    total: 93,
    overall: 'pass',
    outcomes: [outcome('identity'), outcome('context'), outcome('quality')],
    notes: ['note-ok'],
    ...overrides,
  };
}

test('renderScorecard：大字总分 hero + 诚实结论文案（pass/warn/fail/unknown），无「通过」徽标', () => {
  const pass = renderScorecard(JSON.stringify(report()));
  assert.equal(pass.error, null);
  assert.ok(pass.html.includes('scorecard-hero scorecard-hero-pass'), pass.html);
  assert.ok(pass.html.includes('可信度总分：93'), pass.html);
  assert.ok(pass.html.includes('scorecard-verdict'), pass.html);
  assert.ok(!pass.html.includes('>通过</span>'), pass.html);
  assert.ok(pass.html.includes('class="anomaly-clear"'), pass.html);

  const warn = renderScorecard(JSON.stringify(report({ overall: 'warn', outcomes: [outcome('quality', { level: 'warn', findings: [{ level: 'warn', message: '输出抖动', evidenceIds: ['ev-1'] }] })] })));
  assert.ok(warn.html.includes('scorecard-hero-warn'), warn.html);
  assert.ok(warn.html.includes('退出码仍可能是 0'), 'warn 必须提示退出码可能为 0');

  const fail = renderScorecard(JSON.stringify(report({ overall: 'fail', total: 40 })));
  assert.ok(fail.html.includes('scorecard-hero-fail'), fail.html);
  assert.ok(fail.html.includes('>不通过</span>'), fail.html);
  assert.ok(fail.html.includes('身份或计费维度'), fail.html);
  assert.ok(!fail.html.includes('截断或乱收费'), 'overall fail 只由计费/身份触发，结论文案不得把上下文列成 fail 来源');
  assert.ok(appSource.includes('身份或计费维度存在 fail 实锤'), '运行横幅同样不得把上下文误列为 fail 来源');

  const unknown = renderScorecard(JSON.stringify(report({ overall: 'unknown', total: null, outcomes: [outcome('identity', { level: 'unknown', score: null, status: 'insufficient' })] })));
  assert.ok(unknown.html.includes('未判定'), unknown.html);
  assert.ok(unknown.html.includes('>N/A</span>'), unknown.html);
});

test('renderScorecard：异常要点置顶（fail 在前 warn 在后、跨 outcome.level 收集、合成 fail 补齐、证据 id 上限 12）', () => {
  const manyIds = Array.from({ length: 20 }, (_, i) => `ev-${i + 1}`);
  const data = report({
    overall: 'fail',
    total: 42,
    outcomes: [
      outcome('billing', { level: 'pass', findings: [{ level: 'warn', message: '零星 usage 异常', evidenceIds: ['ev-b'] }] }),
      outcome('identity', {
        level: 'fail',
        score: 30,
        headline: '身份换壳实锤 headline',
        findings: [
          { level: 'warn', message: '自述口径漂移', evidenceIds: manyIds },
          { level: 'fail', message: '回复自称竞品模型', evidenceIds: ['ev-id-1'] },
        ],
      }),
      outcome('quality', { level: 'fail', headline: '质量全错题但只发 warn', findings: [{ level: 'warn', message: '错题过多', evidenceIds: [] }] }),
    ],
  });
  const { html: out, error } = renderScorecard(JSON.stringify(data));
  assert.equal(error, null);
  assert.ok(out.includes('异常要点置顶（5 项）'), out);
  assert.ok(out.includes('top-anomalies"'), out);
  const box = out.slice(out.indexOf('class="top-anomalies'), out.indexOf('<table'));
  const posFirstFail = box.indexOf('回复自称竞品模型');
  const posSynthFail = box.indexOf('质量全错题但只发 warn');
  const posWarnBilling = box.indexOf('零星 usage 异常');
  const posWarnIdentity = box.indexOf('自述口径漂移');
  const posWarnQuality = box.indexOf('错题过多');
  assert.ok(posFirstFail > 0 && posSynthFail > posFirstFail, 'fail 行（含合成行）必须排在 warn 之前');
  assert.ok(
    posWarnBilling > posSynthFail && posWarnIdentity > posWarnBilling && posWarnQuality > posWarnIdentity,
    'warn 行在 fail 之后且保持 outcome 原顺序',
  );
  assert.ok(posWarnBilling > posFirstFail, 'pass 级 outcome 携带的 warn finding 仍须进入置顶异常盒');
  assert.ok(box.includes('ev-b'), box);
  assert.ok(box.includes('ev-id-1'), box);
  assert.ok(box.includes('ev-12'), box);
  assert.ok(!box.includes('ev-13'), '超过 12 个的证据编号必须折叠计数');
  assert.ok(box.includes('共 20 条'), box);
  assert.ok(out.indexOf('top-anomalies') < out.indexOf('class="probes"') || out.indexOf('top-anomalies') < out.indexOf('<table class="probes">'));
});

test('renderScorecard：outcome 判 fail 但 findings 只有 warn 时，异常盒与分项口径不矛盾', () => {
  const out = renderScorecard(JSON.stringify(report({
    overall: 'warn',
    outcomes: [outcome('quality', { level: 'warn', headline: '质量部分不达标 headline', findings: [{ level: 'warn', message: '2/3 样本答错', evidenceIds: [] }] })],
  })));
  assert.ok(out.html.includes('异常要点置顶（1 项）'), out.html);
  assert.ok(out.html.includes('2/3 样本答错'), out.html);
  assert.ok(out.html.includes('top-anomalies-warn'), '仅 warn 时异常盒用警示色而非失败红');
});

test('renderScorecard：计费块与 findings/notes 默认折叠；中文探针名与 id 并列', () => {
  const out = renderScorecard(JSON.stringify(report({
    outcomes: [outcome('identity'), outcome('billing', { metrics: { declared_model_ratio: 2, measured_ratio: 'N/A', balance_probe_reason: '无余额接口' } })],
  })));
  assert.equal(out.error, null);
  assert.ok(out.html.includes('<details class="metrics-detail"><summary>计费指标摘要（点击展开）</summary>'), out.html);
  assert.ok(out.html.includes('计费与倍率'), out.html);
  assert.ok(out.html.includes('全部 findings 原始明细'), out.html);
  assert.ok(out.html.includes('补充说明 notes（1 条'), out.html);
  assert.ok(out.html.includes('身份真伪'), out.html);
  assert.ok(out.html.includes('identity'), out.html);
  const withTokenizer = renderScorecard(JSON.stringify(report({ outcomes: [outcome('tokenizer', { level: 'unknown', score: null, status: 'insufficient' })] })));
  assert.ok(withTokenizer.html.includes('分词对照'), 'tokenizer 探针须显示中文名「分词对照」');
  assert.ok(!out.html.includes('<details open'), '评分卡内折叠块默认收起');
});

test('renderScorecard：异常置顶通道 XSS 全转义（message / headline / evidenceIds / 探针 id）', () => {
  const out = renderScorecard(JSON.stringify(report({
    overall: 'fail',
    outcomes: [{
      id: '<img src=x onerror=alert(1)>',
      level: 'fail',
      score: 10,
      headline: '<script>alert(2)</script>',
      findings: [{ level: 'fail', message: '<svg onload=alert(3)> 换壳', evidenceIds: ['<b onmouseover=alert(4)>ev</b>'] }],
      metrics: {},
    }],
    notes: ['<img src=x onerror=alert(5)>'],
  })));
  assert.equal(out.error, null);
  assert.ok(!out.html.includes('<script'), out.html);
  assert.ok(!out.html.includes('<img'), out.html);
  assert.ok(!out.html.includes('<svg'), out.html);
  assert.ok(!out.html.includes('onerror='), out.html);
  assert.ok(!out.html.includes('onload='), out.html);
  assert.ok(!out.html.includes('onmouseover='), out.html);
});

// ---------------------------------------------------------------------------
// index.html 首屏结构 / 默认折叠 / 主题切换 / 浅色默认 / 契约
// ---------------------------------------------------------------------------

function sliceBetween(startMarker: string, endMarker: string): string {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start);
  assert.ok(start !== -1 && end > start, `切片标记缺失：${startMarker} → ${endMarker}`);
  return html.slice(start, end);
}

test('index.html：浅色默认 + :root[data-theme="dark"] 覆盖 + head 内联恢复脚本 + 主题切换按钮', () => {
  assert.match(html, /<html[^>]*data-theme="light"/);
  assert.ok(html.includes('localStorage.getItem(\'mx-theme\')'), '缺少首屏防闪烁主题恢复脚本');
  assert.ok(html.indexOf("localStorage.getItem('mx-theme')") < html.indexOf('</head>'), '主题恢复脚本须在 head 内执行');
  assert.ok(html.includes(':root[data-theme="dark"]'), '缺少深色变量覆盖');
  assert.ok(html.includes('--bg: #f4f6fb'), '浅色背景变量须为浅色系');
  assert.ok(!/class="sidebar"/.test(html), '不得保留旧版固定深色侧栏');
  assert.ok(html.includes('id="btn-theme-toggle"'));
  assert.ok(appSource.includes("byId('btn-theme-toggle')"), '主题按钮须在 app.js 接线');
  assert.ok(appSource.includes("window.localStorage.setItem(THEME_STORAGE_KEY, next)"), '主题切换须持久化到 localStorage');
});

test('index.html：主表单默认可见区域只有接口地址、API Key（密码框）、模型 ID 三项输入；其余默认折叠', () => {
  const visibleMain = sliceBetween('id="quick-paste-status"', 'id="advanced-settings"');
  const inputIds = [...visibleMain.matchAll(/<input\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(inputIds, ['f-base-url', 'f-key', 'f-model'], `首屏可见输入框必须恰好三项：${inputIds.join(', ')}`);
  assert.match(visibleMain, /id="f-key"[^>]*type="password"/);
  assert.ok(visibleMain.includes('class="keybar"'), '凭证条必须在首屏三项之内');
  assert.ok(!visibleMain.includes('f-claimed-context') && !visibleMain.includes('f-dry-run'));

  for (const id of ['quick-paste-box', 'advanced-settings', 'log-details', 'command-details']) {
    const tag = new RegExp(`<details\\s+id="${id}"[^>]*>`).exec(html)?.[0] ?? '';
    assert.ok(tag !== '', `缺少 <details id="${id}">`);
    assert.ok(!/\bopen\b/.test(tag), `${id} 必须默认折叠：${tag}`);
  }

  const testPanel = sliceBetween('id="panel-test"', 'id="panel-gateway"');
  const runButtons = [...testPanel.matchAll(/<button[^>]*id="btn-run"[^>]*>/g)];
  assert.equal(runButtons.length, 1, '主运行按钮必须唯一');
  assert.ok(testPanel.indexOf('id="btn-run"') > testPanel.indexOf('id="advanced-settings"'), '一键检测按钮在高级设置之后且默认可见');
  assert.ok(testPanel.includes('一键检测'), '按钮文案须为「一键检测」');

  for (const expectId of ['f-expect-vision', 'f-expect-tool', 'f-expect-thinking']) {
    const tag = new RegExp(`<input id="${expectId}"[^>]*>`).exec(html)?.[0] ?? '';
    assert.ok(tag !== '' && !tag.includes('checked'), `${expectId} 不得默认勾选（防误报）`);
  }
});

test('index.html：一键导入入口在检测页、状态条在折叠块外部、网关页无导入回潮、按钮与日志/结果行为已接线', () => {
  const testPanel = sliceBetween('id="panel-test"', 'id="panel-gateway"');
  const boxStart = testPanel.indexOf('<details id="quick-paste-box"');
  const boxEnd = testPanel.indexOf('</details>', boxStart);
  assert.ok(boxStart !== -1 && boxEnd > boxStart);
  const boxInner = testPanel.slice(boxStart, boxEnd);
  assert.ok(boxInner.includes('id="f-quick-paste"') && boxInner.includes('id="btn-quick-fill"'), '导入文本框与解析按钮须在 quick-paste-box 内');
  const statusAt = testPanel.indexOf('id="quick-paste-status"');
  assert.ok(statusAt > boxEnd && statusAt !== -1, '状态条必须在 details 外部（折叠后仍可见）');

  const gatewayPanel = sliceBetween('id="panel-gateway"', 'id="panel-reports"');
  for (const bad of ['quick-paste', 'f-quick-paste', 'btn-quick-fill', 'f-import-text', 'btn-channel-import']) {
    assert.ok(!gatewayPanel.includes(bad), `网关面板不得出现检测页导入元素：${bad}`);
  }

  assert.ok(appSource.includes("byId('btn-quick-fill')") && appSource.includes("inputValue('f-quick-paste')"));
  assert.ok(appSource.includes("function applyQuickPaste()"));
  assert.ok(appSource.includes("byId('log-details')") && appSource.includes('logDetails.open = true'), '运行时日志自动展开');
  assert.ok(appSource.includes('logDetails.open = !hasVisibleResult'), '结束后按是否有可见结果收起或保留日志');
  assert.ok(appSource.includes('function scrollToRunOutput(') && appSource.includes("prefers-reduced-motion: reduce"), '滚动须尊重减少动态效果偏好');
  assert.ok(appSource.includes("runButtonLabel.textContent = '一键检测'"), '运行结束按钮文案恢复「一键检测」');

  assert.ok(!html.includes('#beb2e4') && !appSource.includes('#6cb2ff'), '不得残留浅色背景上看不清的硬编码浅色字色');
  assert.match(html, /pre\.hints\s*\{[^}]*white-space:\s*pre-wrap;[^}]*overflow-wrap:\s*anywhere;/, 'pre.hints 必须换行包裹，避免移动端 hints 撑破视口');
});

test('parseQuickPaste：畸形百分号编码不抛异常（兑现「不抛异常」契约），其余字段仍照常识别', () => {
  for (const input of [
    'curl https://a.example.com/v1 -d "model=%ZZ"',
    'curl https://a.example.com/v1 -d "foo=1&model=%E0%A4%A"',
  ]) {
    const result = parseQuickPaste(input);
    assert.equal(result.baseUrl, 'https://a.example.com/v1', `畸形编码不应影响 URL 识别：${JSON.stringify(result)}`);
    assert.equal(result.error, null);
  }
});

test('renderScorecard：置顶异常证据编号用内联 .anomaly-refs（不借用块级 .probe-id），且服务端拒收时不清空已输入 Key', () => {
  const report = JSON.stringify({
    overall: 'warn',
    total: 80,
    outcomes: [
      {
        id: 'identity',
        level: 'warn',
        score: 80,
        headline: 'h',
        findings: [{ level: 'warn', message: 'm', evidenceIds: ['ev-001'] }],
      },
    ],
  });
  const { html: out, error } = renderScorecard(report);
  assert.equal(error, null);
  assert.ok(out.includes('class="anomaly-refs"') && !out.includes('class="probe-id">(ev-001)'));
  assert.match(html, /\.anomaly-refs\s*\{[^}]*color:[^}]*\}/);
  assert.doesNotMatch(html, /\.anomaly-refs\s*\{[^}]*display:\s*block/);

  const runHandlerStart = appSource.indexOf("btnRun?.addEventListener('click'");
  const runHandler = appSource.slice(runHandlerStart, runHandlerStart + 3000);
  const notOkIdx = runHandler.indexOf('if (!res.ok)');
  const clearIdx = runHandler.indexOf("if (typedKey !== '')");
  assert.ok(runHandlerStart > 0 && notOkIdx !== -1 && clearIdx > notOkIdx, '必须在 !res.ok 提前 return 之后才清空 f-key');
});

test('审查建议钉子：badgeClass 白名单防 class 属性注入、_json 不进摘要/明细、脏 outcomes 不炸、URL 后缀只剥末尾完整段', () => {
  const badLevel = '"><img src=x onerror=window.__x=1>';
  const report = JSON.stringify({
    overall: 'warn',
    total: 88,
    outcomes: [
      null,
      'garbage',
      {
        id: 'custom',
        level: badLevel,
        score: 88,
        headline: '<script>alert(1)</script>',
        metrics: { secret_dump_json: '{"a":1}', measured_ratio: 1.25 },
        findings: [{ level: badLevel, message: 'm' }],
      },
    ],
    notes: ['<b>x</b>'],
  });
  const { html: out, error } = renderScorecard(report);
  assert.equal(error, null);
  assert.ok(!out.includes('badge-"><') && !out.includes('<img src=x onerror=window.__x=1>') && !out.includes('<script>alert(1)</script>'));
  assert.ok(out.includes('badge badge-unknown'));
  assert.ok(!out.includes('secret_dump_json') && !out.includes('_json'), '含 _json 的指标键不得出现在评分卡中');
  assert.ok(out.includes('measured_ratio') && out.includes('1.25'));

  const stripped = parseQuickPaste('https://relay.example.com/v1/chat/completions');
  assert.equal(stripped.baseUrl, 'https://relay.example.com/v1');
  const modelsEndpoint = parseQuickPaste('https://relay.example.com/v1/models');
  assert.equal(modelsEndpoint.baseUrl, 'https://relay.example.com/v1');
  const modelsList = parseQuickPaste('https://relay.example.com/v1/models/list');
  assert.equal(modelsList.baseUrl, 'https://relay.example.com/v1/models/list', '正则末尾 $ 锚点保证 /v1/models/list 不被误剥成 /v1/list');
});

test('审查建议钉子：粘贴成功清空原文粘贴框、warn 结论文案与运行横幅均明示退出码可能为 0、报告 JSON 读取失败有兜底', () => {
  assert.match(appSource, /if \(pasteInput\) pasteInput\.value = '';/);
  const { html: out } = renderScorecard(JSON.stringify({ overall: 'warn', total: 80, outcomes: [{ id: 'identity', level: 'pass', score: 100, headline: 'ok' }] }));
  assert.ok(out.includes('scorecard-hero-warn') && out.includes('退出码仍可能是 0'));
  assert.ok(appSource.includes('退出码仍可能为 0') && appSource.includes('scorecardRendered = result.error === null;'));
});
