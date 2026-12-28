# model-xray

**X-ray your LLM endpoints. One command, one report.**

`model-xray` is an open CLI that audits OpenAI-compatible LLM endpoints for **fake or watered-down models** — relabeled models, quietly shortened context, padded token billing, inflated latency. It never asks you to trust a vendor's word: it probes the endpoint empirically and produces a shareable red/green report.

[English](#english) | [中文](#中文)

---

## English

### Quick start: web console, 3 steps (recommended)

Form-driven and visual — nothing to memorize, nothing to mis-type. Requires **Node.js ≥ 22** (`node --version` to check).

```bash
git clone https://github.com/OpenLlamas/model-xray.git
cd model-xray
npm install
npm run build
npm run ui       # auto-opens http://127.0.0.1:8620 (loopback only)
```

In the page's **模型检测 (Model detection)** tab, the first screen has only **Base URL, API Key, Model ID** and one big **一键检测 (Run check)** button:

1. Fill **Base URL**, **API Key** (password box), and **Model ID**, then click **一键检测**. You do not need to click **暂存 Key** first: the typed key is submitted with the run and cleared from the input only after the server accepts it (kept in local server memory only, never echoed); if the server rejects the request (HTTP 400 etc.) the key stays in the box so you can fix and retry. If a key is already in server memory, you can leave the box empty.
2. Optional **一键导入：粘贴 cURL 或配置文本** (collapsed by default): paste a cURL command (bash / cmd / PowerShell line continuations), JSON (including `env`), `KEY=VALUE` / `export`, or a single line `base-url key model`, then click **解析并填入** (or `Ctrl/Cmd+Enter`). It **only parses and fills those three fields on the Model detection tab** (strips URL query/hash/userinfo and `/chat/completions`-style suffixes, skips placeholder keys), **never auto-submits**, and clears the pasted text after a successful fill. It is not a gateway-channel import.
3. Expand **高级设置 (Advanced settings)** (collapsed by default) only for deeper checks: tick capabilities the station actually claims (vision / tool / thinking are **all unchecked by default on the Web**, passing `--expect none`), claimed context window, claimed prices + balance reconciliation / public ratios, reference endpoint + `--fingerprint`, quality rounds (1–5; `--deep` defaults to 3), seed / timeout / baseline / dry-run.
4. Use the top-right **切换深色 / 切换浅色** button to switch between the default **light** theme and **dark** theme; the choice is persisted in `localStorage` (`mx-theme`) and applied before first paint.

**Logs and result caliber:** the collapsible log panel (任务实时输出与完整日志) opens automatically while running with colored, phase-tagged live lines and elapsed/phase status; once a scorecard renders it collapses and scrolls to the result (it stays open on abnormal termination or unreadable report data). The result shows a large **可信度总分：X**, a red/yellow/green banner, and a one-line verdict: **only `fail` gets a「不通过」badge and `unknown` gets「未判定」— `pass`/`warn` show the score without a "pass" label**. **Top anomalies come first** (FAIL/WARN badge + probe + message + up to 12 evidence refs), followed by the dimension table and collapsed billing summary (计费与倍率), per-probe metric tables, all findings/notes, and `.md`/`.html`/`.json`/baseline links. Overall state reads the report JSON's `overall` first: `fail` red (exit 1), `warn` yellow (**CLI exit code can still be 0** — trust the score and anomaly list), `pass` green; exit code is only a fallback when `overall` is unavailable. Reports land in `reports/` as `report-<model>-<YYYY-MM-DD_HH-mm-ss>` (local time) in three formats: `.md` (read this one), `.html` (open in a browser), `.json` (raw evidence). A full run typically costs a cent or two. Keys never enter logs or the collapsed CLI command preview (the preview uses environment variables, no `--key`). This path needs no `npm link` and no environment variable.

### CLI usage (optional)

Prefer the terminal:

- **Interactive wizard** (`npm run ask`, Windows): it asks for the endpoint / model / key, previews with a dry-run, confirms, then runs and prints the report path.
- **Bare command** — set your API key once (`test` and `guard` both read it; the key never enters the command line or shell history):

```powershell
# PowerShell
$env:MODEL_XRAY_KEY = 'sk-your-key'
```

```bash
# bash / zsh
export MODEL_XRAY_KEY='sk-your-key'
```

```bash
model-xray test \
  --base-url https://your-relay.example.com/v1 \
  --model gpt-4o \
  --yes
```

`npm link` (optional, after `npm run build`) gives you the short `model-xray` command; if npm refuses due to permissions, replace `model-xray` with `node dist/src/cli.js` everywhere. Exit code: `0` pass/warn · `1` fail · `2` usage error or inconclusive run (no scorable conclusion).

Know something about the station? Add it — unknown extras are simply skipped (these fields live inside the web console's collapsed **高级设置 / Advanced settings** panel):

| You know | Add to the command |
|---|---|
| advertised context window (e.g. 128000) | `--claimed-context 128000` — enables the needle test |
| advertised capabilities | `--expect vision,tool,thinking` (CLI default `vision,tool`; use `--expect none` if none claimed; **Web form defaults to all three unchecked = `--expect none`**) |
| advertised price per 1M tokens | `--price-input 0.2 --price-output 0.7` — enables the claimed-vs-published price check (1× when equal) and the probe cost estimate |
| your group's public ratios | `--expect-model-ratio 1.5 --expect-completion-ratio 4` — anchors the declared ratios read from `/api/pricing` (a > 5% mismatch fails billing) |
| a price page when `/api/pricing` is missing | `--declared-price-page /pricing` — same-origin path or same-origin absolute URL; the scraped price is a low-trust hint (warn-only, never a fail) |
| a non-new-api station (no `/api/pricing`) | automatic discovery: probes `/api/ratio_config`, OpenRouter `/api/v1/models`, LiteLLM `/model/info`, and the same-origin public tables (`/public/model-prices`, `/public/models`) by schema, then anchors the declared USD prices; this is a declared-price anchor, never proof of actual billing |

Preview without spending: add `--dry-run` (it prints the planned requests and token estimate, sends nothing).

**Re-audit later, or catch a silent model swap** — keep the `baseline-<model>-<YYYY-MM-DD_HH-mm-ss>.json` written by the first run and pass it back:

```bash
model-xray test --base-url https://your-relay.example.com/v1 --model gpt-4o --yes \
  --baseline reports/baseline-gpt-4o-2026-10-11_10-09-23.json
```

**Always-on monitoring (`guard`, CLI-only)** — a local transparent proxy that watches your real client traffic and scores it live (the console no longer starts or stops it):

```powershell
# 1) key via environment variable only (guard has no --key flag by design)
$env:MODEL_XRAY_KEY = 'sk-your-key'
# 2) start the proxy (listens on 127.0.0.1:8621 by default)
model-xray guard --base-url https://your-relay.example.com/v1 `
  --price-input 0.2 --price-output 0.7 --reconcile-minutes 15
# 3) point your client at http://127.0.0.1:8621/v1
#    with the client's API key set to the SAME value as MODEL_XRAY_KEY
```

What it scores per request is detailed in "Guard: local always-on monitor" below.

**Free rate watch (`pricing-watch`, CLI-only)** — reads the station's public rate interfaces only (no model requests, no billing, no API key needed) and flags any silent markup change:

```bash
model-xray pricing-watch --base-url https://your-relay.example.com/v1            # watch every hour
model-xray pricing-watch --base-url https://your-relay.example.com/v1 --once     # one shot
model-xray pricing-watch --base-url https://your-relay.example.com/v1 --model gpt-4o --interval 600
```

**Cross-site comparison (`pricing-scan`, CLI-only)** — scans multiple stations in one run, auto-detects `/api/pricing`, `/api/ratio_config`, OpenRouter, LiteLLM, and public price tables by schema, and prints every model's ratios plus USD-per-million prices. It also makes no model requests and sends no API key:

```bash
model-xray pricing-scan --base-url https://relay-a.example.com/v1 --base-url https://relay-b.example.com/v1
model-xray pricing-scan --base-urls sites.txt --json --out reports
model-xray pricing-scan --base-url https://relay.example.com/v1 --pricing-endpoint /custom/prices.json
```

`--json` includes the full model table, USD prices, quota, and the probe trace (404 / auth / schema mismatch / success); `--pricing-endpoint` accepts same-origin paths only. Exit codes: `0` every site succeeded and the target model was found · `1` any site failed / had no readable price table / lacked the target model · `2` bad arguments.

### How to read the result

- **Verdict** (CLI exit code): 完成 score-only (0) · 不通过 fail (1) · usage error / 未得出结论 (2). There is no middle "suspicious" verdict. The **web scorecard** prefers the report JSON's `overall` for its red/yellow/green banner and shows a large `可信度总分：X`: **only `fail` gets a「不通过」badge and `unknown` gets「未判定」** (`pass`/`warn` get no "pass" badge); `warn` means warning-level findings without a fail-level conviction and **its command exit code can still be 0** — read the score and the pinned anomaly list, not exit code alone.
- Dimensions without enough evidence are marked `N/A` and excluded from scoring — never counted as 0.
- **Scoring**: a weighted geometric credibility total (0–100): billing 25 / quality 25 / identity 15 / context 15 / capability 10 / tokenizer 5 / fingerprint 5 (opt-in `--fingerprint`); TTFT is observation-only and never scored. Overall fail is triggered **only** by a billing-dimension `fail` (ratio/metering fraud, overcharging) or an identity-dimension `fail` (obvious re-labeling: self-described family mismatch, baseline fingerprint drift); everything else just shows the score ("credibility total X/100" plus per-dimension scores). Billing / capability / context / quality / tokenizer / fingerprint at fail or below 40 hit a **hard red line** (credibility total capped at 45); a falsified capability (advertised capability measured wrong or explicitly refused) caps the credibility total at 60 — both are score effects only.
- **Quality caliber (probeset v0.3.0, metricVersion pass1)**: 12 main questions span 7 deterministic categories (multi-step arithmetic, code evaluation, exact substring counting, sequence/quantity reasoning, even/odd logic, instruction following, JSON data) plus 3 controls; per-category diagnostics are reported as `category_<name>`. The primary metric is **pass@1** (first-answer accuracy); a temperature 0.7 resample is evidence only (`main_recovered`), never a scoring boost. A `pass` requires pass@1 ≥0.9 **and** main-question coverage ≥0.9 — empty bodies and failed requests leave the denominator but make 10/10-plus-2-empty a warn 83, not a pass 100. A first answer below 0.6 that the resample rescues stays warn with the score based on pass@1 alone (no 80-point whitewash cap). A `fail` requires pass@1 <0.6, two-chance accuracy <0.6, **and** a Wilson 95% upper bound <0.6; weak samples stay warn with an explicit “expand the sample” note. Baseline carries `metricVersion: 'pass1'` plus `samples`; compare only same-round baselines, and use the displayed Fisher exact p-value before accepting a quality drift.
- **Quality reference differential (requires a same-model reference endpoint; CLI / WebUI):** with a trusted same-model reference endpoint configured, every main sample is paired on first answers. A systematic differential requires the main endpoint to miss at least 3 more questions, a relative deficit of at least 25%, **and** an exact one-sided McNemar p ≤ 0.15 across paired discordant samples; if reference accuracy is ≥90% while the main endpoint is <60% and p ≤ 0.05, quality is capped at 45, otherwise a systematic gap caps it at 70. Reverse mismatches raise the p-value and block a verdict; single-question differences are informational only; blank/starved/failed reference samples are removed from the paired denominator.
- Every finding carries its evidence: per-request findings link the exact `evidenceIds`; aggregate verdict findings link all contributing sample `evidenceIds`.
- **Run it more than once before concluding.** A single run can be skewed by transient endpoint anomalies (empty bodies / empty streams, 429/503 throttling, network hiccups) — failed samples leave dimensions `N/A` or force scoring via stream fallback. For any target that matters, run the audit 2–3 times (fixed `--seed` with `--baseline`/`--baseline-out` keeps the probeset comparable) and compare the reports. Intermittent failures usually indicate endpoint instability, not a model change.

### What it checks

| Check | What it does |
|---|---|
| Identity & fingerprint | 5 self-ID questions (8 in `--deep`, incl. 1 exact model-name-and-version question) + behavioral fingerprints catch relabeled/guardrail-swapped models (e.g.自称 Claude 却答 "我是 GLM"); a "brand name + assistant" persona in self-description (e.g. "I am NovaRelay assistant") → warn with score capped at 80; same family but a different variant suffix (claimed `glm-5.3`, self-reports `glm-5.3-flash`) → variant conflict, warn capped at 80; different family → fail 0. Consistency corroboration reuses the same samples (no extra requests): stable multi-cluster model echoes (≥8 echoed samples, top two clusters ≥3 each) → mixed-upstream warn; a known non-reasoning model returning substantive reasoning content (`usage.reasoning_tokens` ≥ 8) in ≥2 samples → type-contradiction warn; one response id reused across ≥3 questions, or ≥2 ids each across ≥2 questions → data-quality warn. These signals add no score deduction, they only block a `pass` | Reference differentials and response metadata (`responseId`, `systemFingerprint`, allowlisted headers) are corroborating evidence only, never standalone identity proof. When a same-model reference endpoint is configured, the tokenizer probe actively requests `logprobs` for the first-token fingerprint (see its row below)
| Context length (needle test) | Bursts needles at claim-depth to verify the advertised window is real, not truncated silently; endpoint-reported `prompt_tokens` is cross-checked against the actually-sent volume, and a pass whose usage cannot be calibrated is downgraded to undetermined. Depths run from deepest to shallowest; when the 90% tier gets ≥2 valid needle samples, all hit, usage calibrates and the tier is clean, shallower depths are early-stopped and disclosed (not counted as missing). With `--context-samples ≥2` this saves ~75% of the needle volume |
| Token counting | Runs a within-run linearity regression of endpoint-reported `prompt_tokens` against a conservative local estimate (not an official tokenizer) and checks `completion_tokens` for hard contradictions (non-empty body reported as 0, or a count above the request's `max_tokens`). The output side is additionally cross-checked in total: Σ(visible completion = completion − reasoning_tokens, `finish=stop` only) ÷ Σ(local estimate of the body) above 1.35 → suspected output-token inflation, warn capped at 70; below 0.6 → informational only. A nonzero constant offset in the regression (finite r²≥0.9, intercept above 120 tokens) is also suspected inflation → warn. Linear shape alone is **not** a pass: without an absolute cross-check (`--token-reference` or the measured-rate check) the dimension is reported as *undetermined* — no score, no total — because uniform rescaling or a constant offset is invisible to the regression. Partial/failed samples, potentially-billed retries (not gateway-rejected 429/503, which never entered inference and are usually not billed), and completion anomalies cap the score at 70 instead of passing. After a client timeout the same level is re-sampled once with a short-output prompt and the track continues with it; the failed attempt still counts as a sample gap. Endpoints that ignore `max_tokens` switch subsequent levels to the short-output prompt so the track does not time out; completion anomalies still score warn 70 even when the regression lacks samples |
| Measured rate (balance delta) | Snapshots the billing balance before/after the billing series. Both snapshots are **stabilized** — re-reads until two consecutive readings agree — and the pre-series snapshot must be stable on the **first comparison**: unsettled charges from before the window would land inside Δ and smear an honest station into a false overcharge verdict, so a still-moving pre-snapshot voids the ratio (non-attributable, info — never a fail). new-api style stations are supported: `GET /api/usage/token` (Bearer; key-level `total_used`/`total_available`) for the balance and `GET /api/status` (`quota_per_unit`) to calibrate the unit — calibration that is unreachable does not count for or against the score; a `baseUrl` ending in `/v1` is stripped automatically for console APIs. one-api style `/api/user/self` (user-level quota) is also calibrated into the station's pricing unit when `/api/status` is reachable, but a **user-level source can never produce a fail verdict** — other keys of the same user share the balance, so >1.5× readings are reported as warn with the underlying fail recorded in `metrics.ratio_masked_verdict` (definitive fails require a key-level source). Δspend ÷ expected cost (claimed price × self-reported usage) reveals the real multiplier behind "cheap" sticker prices. Rate > 1.5 → fail; (1.1, 1.5] or [0.5, 0.8) → warn; [0.8, 1.1] → consistent. A spend or Δ below 3× the balance's smallest step is N/A — when the expected cost alone is below that floor, the audit **auto-tops-up** with up to 8 extra large-prompt samples (budget-capped at 3× the target cost, skipped entirely if even 8 samples cannot reach the floor, stopped on the first unattributable event) to lift Δ into the measurable range instead of giving up. A ratio >10 cannot be attributed to this window (shared-account traffic/unit mismatch) and is reported as unverifiable, not a fail. Any potentially-billed retry (408/409/5xx/timeout after the first attempt — gateway-rejected 429/503 retries are exempt) or failed request inside the window voids the ratio. The numbers are surfaced in a dedicated **Ratio & billing** block (console scorecard, Markdown/HTML report, terminal summary): the station's declared input/output ratios, the measured ratio, the money-reconciliation state, and — when a ratio is unavailable — the exact reason (which balance endpoint failed, or that the station exposes no pricing API) |
| Token-count reference (`--token-reference`) | Compares per-tier prompt_tokens against a prior audit report of the SAME model (same probeset version): ratio > 1.25 → fail (score capped 30); 1.1–1.25 or < 0.8 → warn (capped 70); 0.8–1.1 → ok — the only check that catches uniform usage rescaling (invisible to the regression). Limitations: prompt_tokens only; trust of the reference report is on you; fetching official token counts automatically is still missing (TODO) |
| Fingerprint baseline | Saves/compares a versioned baseline (model family, quality, capability, billing slopes) across runs to catch silent model swaps |
| Capability gates | vision / tool-calling / thinking flags actually exercised, not just advertised |
| Fixed question bank + reference differential | A versioned, reproducible set scored against reference answers for quality drift; each round generates 12 main + 3 control questions and `--quality-samples 1–5` (`--deep` defaults to 3) aggregates rounds into one pass@1 figure. Reports disclose a 95% Wilson confidence interval plus an evidence-strength label (low / medium / high; informational only, thresholds unchanged). With a trusted same-model reference endpoint, first answers are paired per sample; only a >=3-question, >=25% relative deficit **with an exact McNemar p ≤ 0.15** is systematic, with single-question differences disclosed only |
| Tokenizer fingerprint (requires a same-model reference endpoint; CLI / WebUI) | With a reference endpoint, sends 7 fixed corpora to both sides and compares input-token increments after cancelling chat-template overhead with a baseline corpus; at least 5 comparable corpora are required. Consistent multi-category deviation -> fail, local deviation -> warn; response metadata is informational only. With a same-model reference (canonicalized names match), also runs the logprob first-token fingerprint: 6 randomized short prompts per round, confirmed by two consistently suspicious rounds → warn with the score capped at 65; unsupported logprobs are only disclosed, never scored; the fingerprint also runs when the corpus comparison is insufficient |
| Statistical fingerprint (opt-in; CLI / WebUI) | With `--fingerprint` and a canonical-name-matching reference endpoint (prefix/case/separator variants OK; date-pinned snapshots like `gpt-4o-2024-08-06` are a different model and exit 2 with zero requests): paired concurrent random 1..100 sampling per side (default 64, `--fingerprint-samples` 20–400), decile-bin (primary) + 100-bin (fine) JSD permutation tests with excess over the null median (removes finite-sample noise baseline, not sample-size independent) and Holm over `[overall, half1, half2, positive main-direction interaction]` per resolution when N≥40 (otherwise Holm over the 2 overall tests), plus logprob top-k JSD / ℓ3−ℓ4 gap. Each request carries a per-pair **8-letter uppercase** tag from the seed (identical within a pair, digits excluded so tag echoing never pollutes number parsing). Interaction attribution is signed: main-side interaction requires `jsdDelta > 0`, signed excess ≥0.05 and positive one-sided Holm p_adj ≤0.05. Fail 30 requires strong behavior effect with logprob corroboration or independently replicated halves. `splitRouting` (half asymmetry + significant positive interaction, reference baseline stable) gives warn 55, or fail 40 when logprob also diverges (both carry `fp_verdict: 'mixed_routing'`; severity is in `level`/`score` — logprob divergence alone never enables `splitRouting`). Single-dimension/main-unstable-without-asymmetry warns 65 (warn scores feed the geometric mean). If reference halves themselves drift significantly (`splitRef` self-test excess ≥0.05, p ≤0.05) more than main (negative-direction Holm p_adj ≤0.05), `fp_reference_unstable=1` and the outcome is `status: 'insufficient'`, `level: 'warn'`, `score: null` (warn finding, no main split/fail blame, no fingerprint score deducted; when behavior samples are contaminated the contamination gate wins and the outcome is `fp_verdict: 'inconclusive'` warn 65 with `fp_reference_unstable=1` still disclosed); a **strong** reference self-drift (either resolution: reference split-half p ≤0.01 with excess ≥0.10) marks the baseline unstable the same way and adds `fp_ref_self_drift_strong=1` with the reference's own half p/excess disclosed. When overall and main-direction interaction stay clean but some half is strongly deviant (half p_adj ≤0.01 with excess ≥0.10 in either resolution, `fp_half_strong_any=1`), the verdict is `inconclusive` at warn 65 instead of `match` — a half-level deviation is never silently passed. An `insufficient` fingerprint never enters the geometric-mean weight denominator but still counts in the coverage denominator (coverage below 60% withholds the total). Temperature-dropped or single-value-degenerate samples warn without behavior conviction; truncated (finish=length) or blank responses are excluded; low parse rate stays unscored |
| Streaming first-token latency | p50/p95 TTFT sampled under load, useful for spotting "queue-stretched" relays |

### Key options

| Flag | Meaning |
|---|---|
| `--key <key>` | API key; alternatively set `MODEL_XRAY_KEY` / `OPENAI_API_KEY` (recommended: keeps the key out of shell history; guard only supports the env var) |
| `--claimed-context <n>` | Advertised context window; enables the needle test |
| `--context-samples <n>` | Needle samples per depth, 1–5 (default 1; `--deep` 5). Use 3 for statistical confirmation resampling |
| `--quality-samples <n>` | Quality question-bank rounds, 1–5 (default 1; `--deep` 3). Each round adds 12 main + 3 control questions; more rounds tighten the 95% CI and raise the evidence-strength label (cost: +15 calls, up to +12 resample calls, and +12 reference calls per round when a reference endpoint is configured) |
| `--context-budget-usd <n>` | Soft spending cap for the context probe, estimated in the same unit as `--price-input/--price-output` (the flag name is historical; no FX conversion happens); requires `--price-input/--price-output`. Requests are skipped once the running estimate would exceed the cap, the tail echo is marked `budget-stopped`, and a pass proven only before the cap is downgraded to undetermined with the estimated spend disclosed. The estimate covers planned needle volume, not retries/stream fallbacks |
| `--expect <list>` | Claimed capabilities from `vision,tool,thinking` (or `none`; default `vision,tool`) |
| `--price-input <n>` / `--price-output <n>` | Claimed price per 1M tokens, must appear as a pair; enables the claimed-vs-published price check (1× when equal) and the probe cost estimate |
| `--price-cached-read <n>` | Optional cached-input price per 1M tokens (≥0; defaults to the input price) |
| `--price-threshold <n>` / `--price-input2 <n>` / `--price-output2 <n>` | Optional long-context tier: above this prompt-token threshold the whole request is billed at tier-2 prices (all three required together) |
| `--price-cached-read2 <n>` | Optional tier-2 cached-input price (≥0; defaults to the tier-2 input price; requires the tier group) |
| `--expect-model-ratio <n>` | Your declared `model_ratio` (site public value at `/api/pricing`); a mismatch > 5% fails the billing probe |
| `--expect-completion-ratio <n>` | Your declared `completion_ratio`; a mismatch > 5% fails the billing probe |
| `--quota-per-usd <n>` | Quota units per $1 (new-api `status.quota_per_unit`); overrides `/api/status` and enables quota-unit reconciliation. Must be in 1–1e12 — the same validity window the station's own value gets (below 1 means one quota unit is worth more than $1; above 1e12 is not a conversion factor at all) |
| `--declared-price-page <path>` | Price-page fallback when `/api/pricing` is unavailable: origin-relative path (warn-only, never fails the probe) |
| `--baseline <path>` | Compare fingerprints against a baseline file; its seed is reused unless `--seed` is explicit |
| `--baseline-out <path>` | Write this run's baseline file (defaults to `reports/baseline-<model>-<YYYY-MM-DD_HH-mm-ss>.json`) |
| `--reference-base-url <url>` | Trusted same-model reference endpoint; enables 12-question first-answer quality pairing, the 7-corpus tokenizer fingerprint, and the logprob first-token fingerprint (logprob also runs when the corpus comparison is insufficient). Available in CLI and WebUI |
| `--reference-api-key <key>` | Reference endpoint key; prefer `MODEL_XRAY_REFERENCE_KEY`. Required for a live reference run; `--dry-run` can omit it. CLI-only flag; WebUI never accepts or embeds the reference key and relies on server env `MODEL_XRAY_REFERENCE_KEY` inherited by the child |
| `--reference-model <model>` | Model id sent to the reference endpoint; defaults to the audited `--model`. Available in CLI and WebUI |
| `--fingerprint` | Opt-in professional statistical fingerprint (random 1..100 decile/100-bin JSD + signed split-half interaction + logprob distribution/ℓ3−ℓ4 gap); requires a canonical same-model reference endpoint (date-pinned mismatch or missing reference exits 2 with zero requests). Available in CLI and WebUI |
| `--fingerprint-samples <n>` | Random-number samples per side with `--fingerprint`, integer in [20, 400] (default 64; each sample = 1 main + 1 reference call) |
| `--token-reference <path>` | Compare per-tier prompt token counts against a prior audit report of the same model and probeset version — catches uniform usage inflation; model/version mismatch skips the comparison with a note |
| `--yes` | Skip the interactive token-cost confirmation on remote endpoints (required in scripts / non-TTY) |
| `--dry-run` | Print the planned requests and token estimate, then exit without sending anything |
| `--deep` | More samples per probe (slower, costs more) |
| `--http-retries <n>` | Per-request retries on gateway-rejected 429/503 responses (integer in [0, 6], default 2) — separate from `--retries` (200-empty-body retries). Such requests never entered inference and are usually not billed, so they do **not** contaminate billing evidence; the other retryable statuses (408/409/500/502/504) may already be billed, so retrying them counts as potentially-billed contamination and invalidates the measured rate. Timeout/network errors (status 0) are **not** retried at all. A run-level retry budget (24) bounds retry amplification when the endpoint is globally overloaded |
| `--out <dir>` | Report output directory (default `reports`) |

The three `--reference-*` flags are available in both CLI and WebUI (WebUI's reference key comes only from server env `MODEL_XRAY_REFERENCE_KEY`, never from the page or command line) and are distinct from `--token-reference <path>`, which compares token counts against a historical report. A fully configured reference run adds up to 50 calls (12 quality + 14 tokenizer + 24 logprob worst case) to the base plan; the quality-pairing part scales with `--quality-samples` (+12 calls and +12,000 input tokens per extra round), while the tokenizer and logprob parts stay fixed. Logprob costs 2 calls when unsupported, 12 when the first round is consistent, and up to 24 when a confirmation round is needed; `--dry-run` counts the 24-call worst case. Logprob runs only when the main and reference model names canonicalize to the same value, so different date-pinned snapshots are skipped and the 24-call worst case is not added to the estimate for them. `--fingerprint` is opt-in and adds `2×N + 12` logical calls (default N=64 → +140, N=400 → +812; with `--expect none`, a reference run goes from 108 to 248 calls, matching `--dry-run`). `--dry-run` estimates logical calls and, per CLI's stated rule, excludes output overage and retries (HTTP retries and 400 temperature-drop resends); one-shot `test --fingerprint` inherits runner retry settings, so physical requests can exceed `2×N + 12` on retries, whereas `guard --stat-fingerprint-minutes` disables HTTP retries and bounds physical requests by `4*N + 24` (N=64 → ≤280, N=400 → ≤1624). WebUI provides reference base URL / model, statistical fingerprint, and sample-count fields; leaving them empty preserves the baseline plan.

### Troubleshooting

| Symptom | Fix |
|---|---|
| `exit 2` / a cost confirmation appears | add `--yes` (required in scripts, CI, non-TTY terminals) |
| guard: client receives `401` | the client's API key must EXACTLY equal `MODEL_XRAY_KEY`; mismatched requests are rejected locally, never forwarded |
| guard: port already in use | `--port 8622` (default 8621) |
| cost dimension shows `N/A` / `skipped` | the station has no one-api style balance endpoint, or no `--price-input/--price-output` was given — reconciliation degrades to token-only stats, which is normal |
| a capability item fails but the station never claimed it | only put capabilities the station actually advertises into `--expect` (CLI default `vision,tool`; Web form defaults to all unchecked = `--expect none`); drop the rest or use `--expect none` |
| the endpoint answers 400 mentioning `temperature` | some gateways/models reject the parameter; the client automatically re-sends once without it and discloses `temperatureDropped` in the evidence — the audit proceeds normally and the param-validation rejection is not billed, so it never contaminates billing evidence |
| several dimensions *undetermined* with a headline mentioning "端点/网关拒绝" (endpoint/gateway rejected) | the endpoint was overloaded or rate-limited at that moment (e.g. HTTP 503 system cpu overloaded) — requests never entered inference; the report notes aggregate the failure share. Re-run at a quieter time; the tool does not disguise endpoint failures as model problems |
| web console: saving the key returns `403` mentioning `x-model-xray-token` | the page's session token no longer matches the server (the console was restarted). The console recovers by itself: it re-fetches `/`, takes the new token and retries the request once. If it still fails, refresh the page (Ctrl+R). The token is persisted in `tmp/console-token` (gitignored) so a normal restart keeps already-open tabs working |
| want a cheaper / faster run | omit `--price-*` and `--claimed-context`; try `--dry-run` first |
| `cmd.exe` rejects a command copied from the web shell | web-shell commands use single quotes — run them in PowerShell or bash |
| build fails / `node` not found | install Node.js ≥ 22 from https://nodejs.org |

### Boundaries & caveats

- **One unit, not one currency.** The measured-rate check is a ratio (Δspend ÷ expected cost), so the *currency* never enters the verdict — copy the numbers straight off the station's price table and do **not** convert them into another currency: a ¥-price entered next to a $-balance (or the reverse) shifts the ratio by the FX rate and yields a bogus "under-reported"/"overcharged" reading. The one real requirement is that the claimed price uses the **same unit as the balance reading**: quota-unit stations are converted for you with the station's own published `quota_per_unit` (`GET /api/status`, or `--quota-per-usd`), and `total_usage` readings with an undeclared unit are calibrated against the expected cost (cents / same-unit / quota candidates). Only a unit that cannot be converted at all is voided, with the reason stated. **Precision floor:** a spend or Δspend below 3× the reading's smallest step is rounding noise and voided too — the step follows the reading's own unit (1 cent, or 1 quota unit = 1/`quota_per_unit`), so the floor scales with the conversion automatically. A ratio above 10× cannot be attributed to the audit window (shared-account traffic, recharge/refund, or a unit mismatch): it is reported as unverifiable with the raw ratio and a masked fail for review, not as a fail.
- **No concurrent traffic.** During the measured-rate window, keep the audited key idle — parallel requests inflate Δspend and bias the ratio upward. (Under `guard`, all traffic through the proxy is accounted per request, so the caveat shrinks to: don't use the same key outside the proxy.)
- **Recharge interference.** A top-up between the two balance reads voids the measurement (Δ<0 is discarded); a recharge concurrent with spend remains undetectable — cross-check the station's billing log manually when in doubt.
- **Same-origin assumption.** The two balance reads assume the relay routes them to the same backend and returns fresh (non-cached) values; multi-backend gateways or cached balances can distort Δ.
- **Billing verifies self-reported usage.** The billing dimension judges the endpoint's *self-reported* token counts: linearity across input lengths (EN + ZH regression), internal consistency (`total = prompt + completion`, no negative values), output-side checks (`completion_tokens` vs the response body / requested `max_tokens`), an output-side total cross-check (visible completion ≈ local estimate of the body: above 1.35 → warn capped at 70, below 0.6 → informational only), a nonzero constant offset in the regression (intercept above 120 tokens with r²≥0.9 → warn), and constant-usage detection. When all of these pass with no absolute reconciliation available (no `--token-reference`, no claimed price + usable balance endpoint), billing reports **pass at 85**: no evidence of usage falsification was found, but a uniform rescaling (e.g. ×1.3), a constant offset, or inflated *charges* cannot be excluded by shape evidence alone — the headline and findings disclose this explicitly (`evidence_level: shape-only`). Absolute reconciliation that passes raises the score to 100; contradicting evidence (non-linear counts, constant usage, measured ratio >1.5, reference drift) still fails the dimension.
- **Heuristic thresholds.** Drift thresholds (quality 15%/30% with Fisher p≤0.10/0.01, billing slope 0.05/20%, rate 0.8–1.1–1.5) are versioned heuristic initial values so reports stay comparable across versions. A quality drop that crosses the effect-size threshold but is not statistically significant is disclosed without a cap.
- **Baseline seed reuse.** `--baseline` reuses the baseline's seed to keep the question set fixed — a relay could theoretically special-case seeded probes; the trade-off is disclosed by design.
- **Baseline format.** Baseline files are `version: 1` only; mismatched versions/models/probeset versions skip comparison with a note. A baseline holds aggregate fingerprints only (model families, accuracy, capability flags, billing slopes, seed) — never API keys, prompts, or balance values. Quality carries `metricVersion`: comparing against an older (non-pass@1) baseline skips the quality delta with a rebuild note; other dimensions still compare.
- **Endpoint URLs carry no credentials.** `--base-url` / `--reference-base-url` must be `http(s)` and must not carry query, fragment, or userinfo — `test`, `guard`, and the web console all reject them (exit 2 / HTTP 400, zero requests), because appending `/chat/completions` to a query-bearing base breaks the path and leaks the query into logs and reports (userinfo credentials ride along in the request chain and echoes; an empty `?`/`#` is rejected by raw-string check since it parses to an empty search/hash). Keys go through `--key` / env only, and every echo is redacted (userinfo, query, hash, `sk-…` path segments). Credentials echoed back by upstream in error text, raw bodies, upstream-controlled metadata (`model`/`id`/`system_fingerprint`/`finish_reason`) and response headers (`sk-…`, `Bearer …`, JSON credential fields such as `api_key`/`authorization`/`access_token`/`refresh_token`/`client_secret`/`secret`/`password`, and the runtime key at any length — short keys are scrubbed at delimited occurrences) are scrubbed at the client boundary before reaching findings, evidence, or reports; malformed HTTP-200 JSON keeps its HTTP status, `invalid JSON response` error, and up-to-16KB raw body for review; oversized `logprobs` evidence (>8192 serialized chars, or unserializable) is stored as a `{__truncated:true,…}` placeholder, and streamed logprob chunks are merged with a bounded 64-entry cap (no full spread of upstream arrays). Under `guard`, inbound credential headers (`authorization`, `cookie`, API-key/auth-token variants) are stripped before the guard's own upstream credential is injected, rejected target echoes are redacted, and upstream-controlled `model` / `finish_reason` are redacted then truncated to 200 chars (never splitting a surrogate pair) before entering state, anomaly text, and the journal.

### Principles

- **Platform-agnostic.** The tool has no "our own station" to favor. If you operate an endpoint, publish your own reports and let others verify — the credibility comes from third parties running the same command, not from shipped rankings.
- **No leaderboard.** Maintainers publish reports, not rankings, to keep the tool out of "hit piece" territory.
- **Evidence over verdicts.** Every finding carries `evidenceIds` into the raw request/response transcripts in the report (aggregate verdict findings link every contributing sample).
- **Versioned test sets.** Question banks and needles carry versions so a report is reproducible.

### Guard: local always-on monitor (P2)

`guard` runs a transparent local forwarding proxy that watches **real traffic** instead of firing one-shot probes (startup commands are under "CLI usage" above). What it watches per request:

- **Model consistency** — request `model` vs the model the endpoint actually answers with; a mismatch alerts immediately (`model_mismatch`). Ids are compared after canonicalization (lowercase, separators `. _ - /` removed), because relays commonly re-spell the same id (`glm-5.3-flash` → `glm-5-3-flash`); a different family or version still alerts.
- **Token accounting** — SSE/JSON responses are parsed for `usage` (bytes pass through untouched); negative or inconsistent token counts raise `usage_invalid`. Reported `cached_tokens` / `reasoning_tokens` details are captured when present.
- **Rolling billing reconciliation** — with claimed prices given, the balance is sampled at window boundaries: Δspend ÷ expected cost = measured rate. Rate > 1.5 alerts as fail; outside the drift band (|ratio−1| > 0.05 and > 0.2) warns; a top-up during the window (`Δ<0`) voids the window (`skipped_recharge`) instead of producing a bogus ratio; windows with missing usage or overlapped by direct fingerprint-probe calls to the main endpoint are skipped (`skipped`) instead of producing an inflated ratio, and non-token GET/HEAD/OPTIONS requests do not enter reconciliation.
- **JSONL audit log** — one line per request plus reconcile/anomaly/fingerprint/stat_fingerprint/score events under `--out` (default `reports/guard`), rotated daily. **Metadata only**: no conversation content, no credentials, no upstream error bodies, no query strings — verified by dedicated redaction tests.
- **Truncation / disconnects** — `finish_reason=length` is recorded; client disconnects mid-stream mark the request `aborted` (excluded from availability denominator), while upstream mid-stream drops record `upstream_interrupted` in `errors` with `aborted=false` and count as failures in availability.
- **Live scorecard** — every 20 forwarded requests a one-line multi-dimension score is printed (availability / accounting / identity / latency / cost), plus a final card on exit; rolling window = last 100 forwarded requests (locally rejected 401/403 never enter the window); the `观测` (observed) counters — truncation rate / missing usage / aborts — are informational and never affect the grade; with tiny windows a single request can pull the overall grade red, which is normal jitter.

Optional: `--fingerprint-minutes 60` re-runs the identity-family self-report probe periodically and alerts when the reported model-family set is fully disjoint from the previous check (the probe sends real requests and costs real money — off by default). This is **not** a statistical distribution fingerprint. For periodic statistical fingerprint auditing, opt in with `--stat-fingerprint-minutes 60` together with a same-model `--reference-base-url` and server env `MODEL_XRAY_REFERENCE_KEY`: each cycle runs `probeFingerprint` (random 1..100 JSD permutation test + logprob + split-half stability) with ≤ `2*N + 12` logical billed calls (default N=64 via `--stat-fingerprint-samples`, range 20–400; optional `--reference-model`; fewer on early stop). HTTP retries are disabled: physical requests match that bound when `temperature` is accepted, or ≤ `4*N + 24` when 400 temperature-rejection triggers a temperature-drop resend (kept so the probe can flag temperature-drop contamination). It writes only `stat_fingerprint` journal events plus stderr/summary alerts (failure/early-stop counts appended to `message`) — it does not affect the scoreboard and never auto-blocks or switches.

Boundaries: only `chat/completions`, `completions`, and `embeddings` get deep inspection; other paths are forwarded untouched with a basic log line. HTTP/1.1 only; upstream responses are requested with `Accept-Encoding: identity` on deep-inspected endpoints (the only byte-level rewrite besides credential replacement). The balance probe polls the one-api style usage endpoint (`total_usage`) and resolves its unit without assuming a currency: integer-cent readings keep the cent scale as a verifiable candidate, non-integer readings are calibrated against the expected cost (cents / same-unit / quota), and `quota` readings are converted with the station's published `quota_per_unit` when one is available in the reading context — a unit that cannot be resolved at all skips that window with the reason disclosed, and stations without a usable endpoint degrade reconciliation to token-only stats with a `skipped` note. Local auth uses a constant-time comparison; `Ctrl+C` (or closing stdin) stops guard and settles the final window before flush.

### Price ledger & rate watch (free, no model spend)

Every `test` run appends the station's public rate snapshot to a local **price ledger** (`reports/pricing/<host>-<hash>.jsonl`, append-only, one JSON object per line). The next run compares the freshly fetched public rates against the newest snapshot **automatically — no `--baseline` needed**: a significant increase or basis break is reported as a drift warning and caps the billing dimension at 85; an explicit decrease is disclosed as cheaper and does not lower the score. The ledger is archived per **host + port**, so switching a relay's path alias (`/v1` → `/relay/v1`) does not erase its history.

`model-xray pricing-watch` is the free, always-on counterpart: it only reads the station's public rate interfaces (`/api/pricing`, `/api/ratio_config`, OpenRouter, LiteLLM, public price tables) — **no model requests, no billing, no API key** — appends each snapshot to the same ledger, and flags any change:

```bash
model-xray pricing-watch --base-url https://relay.example.com/v1            # watch every hour
model-xray pricing-watch --base-url https://relay.example.com/v1 --once     # one shot
model-xray pricing-watch --base-url https://relay.example.com/v1 --model gpt-4o --interval 600
```

Exit codes: `0` no drift · `1` significant drift detected · `2` fetch failed / ledger untrustworthy / bad arguments. Sources are not interchangeable: if the station switches between the API table and the public price table, the watch refuses to conclude "no change" instead of reporting a false all-clear; a corrupted ledger tail is likewise never read as "no change" (and is never appended to).

**Billing caliber is compared before numbers are.** A rate means something only together with *how* the station charges for it: a per-token model publishes `model_ratio` / `completion_ratio`, a per-call model publishes `model_price`, and the two are never the same currency — so a model that switches from per-token to per-call yields a **basis change** (significant, no number comparison at all) rather than a pile of bogus ratio drift. The same applies to the quota conversion factor: a `quota_per_unit` that the *station itself* published changing is drift evidence (rates unchanged, real spend changed), while a change that only comes from your `--quota-per-usd` override or from an older ledger row is disclosed but never scored. When either side has no explicit `quota_type` (an older ledger row, or a station that doesn't publish it), the watch discloses the unknown caliber and compares on the known side instead of asserting a basis change it cannot prove.

### Common relay tricks: faking & hidden rate markups (audit via the web console)

Two problems dominate the relay market, and both are designed to be invisible:

- **Faking (model swap / lighter variant)** — the relay serves a lighter sibling from the same family in place of the flagship: e.g. `glm-5.3-flash` standing in for `glm-5.3`. The docs, the self-reported model name, and everyday answers all look right, so it is nearly impossible to notice in normal use; only probes that compare the requested model against the endpoint's self-described identity / answer fingerprints catch it.
- **Hidden rate markup** — sticker prices look normal while the billing backend quietly applies a modest multiplier (e.g. 1.5×): no single bill looks alarming, so eyeballing statements never catches it; only an absolute check — measured spend ÷ (claimed price × self-reported usage) — produces a verdict.

Best run from the web console (see "Web console" below): expand **高级设置 (Advanced settings)** to tick only the capabilities the station actually claims and enter the claimed prices — the more you declare, the deeper the probes run, and page checkboxes avoid the CLI format mistakes (missing items, typos, wrong separators) that can skew the audit: a wrongly-ticked or missing capability makes its probes pass as "unclaimed" or misfire (Web leaves all three unchecked by default = `--expect none`). Cost verification only turns on once you enter the claimed prices; catching a rate markup requires them.

Real case (scorecard below, from `reports/report-glm-5.3-2026-10-20_03-25-22`): a relay served `glm-5.3-flash` in place of `glm-5.3` and set the rate to 1.5×. One "一键检测" run caught it: all 6 identity probes echoed back a different model (requested `glm-5.3`, upstream echoed `glm-5.3-flash` — suspected swap/channel change), the measured rate came out 1.5 > 1.5 claimed (fail, capped at 30), plus 32/62 empty non-streaming bodies as further evidence — final score 45 · fail (billing hard red line caps the total). The sticker prices on the page looked perfectly normal; without entering them and actually measuring, nothing would have surfaced.

![Case: `glm-5.3-flash` standing in for `glm-5.3` with a 1.5× markup — score 45/100, fail (endpoint redacted)](audit-case-glm-5.3.png)

Same case audited from the web console (form with claimed prices entered, in-place scorecard): ![Web console: glm-5.3-flash standing in for glm-5.3, claimed prices entered, score 45/100 fail (endpoint redacted)](audit-case-glm-5.3-webui.png)

Only the first character `x` and the trailing `1` of the endpoint host remain visible; the rest of the hostname is pixelated in both screenshots.

### Web console (local, executable)

`npm run ui` starts a local server on <http://127.0.0.1:8620> (loopback only; auto-opens the browser) and turns the page into a real detection entry point with two tabs (the API aggregation tab is temporarily hidden — pending a later iteration; see below):

1. **模型检测 (Model detection)** — first screen shows only Base URL, API Key (password box), Model ID and the big **一键检测** button, plus collapsed **一键导入：粘贴 cURL 或配置文本** (fill-only paste parser for this form, never auto-runs, not a channel import), collapsed **高级设置** (claimed context / capabilities — all unchecked by default = `--expect none` — / prices, balance reconciliation, public ratios, `quota_per_unit`, reference endpoint & `--fingerprint` / sample counts / seed / timeout / baseline / dry-run), collapsed **任务实时输出与完整日志** (auto-opens during run, auto-collapses when a scorecard renders; stays open on failure/unreadable report), and collapsed **查看可复制的 CLI 命令** (no `--key`, env-var key). Key typed into the key bar is sent with `/api/test` and kept in server memory only (never echoed, logged, or put into the command preview); clicking **一键检测** runs the CLI locally. Default probes cover identity, quality, billing token-shape, and TTFT; the context needle test runs only when claimed context is entered, and capability probes run only for ticked claims (unticked items are excluded from the scoring denominator). The entered-vs-public price ratio check enables when input+output prices are entered, and balance-delta reconciliation enables with `余额对账`. The scorecard shows a large `可信度总分：X`, a one-line verdict (`不通过` badge only for `fail`, `未判定` for `unknown`, no `通过` badge), top-pinned anomalies (up to 12 evidence ids shown inline), the dimension table, a collapsed **计费指标摘要（点击展开）** containing **计费与倍率** (with `N/A` reasons explained), collapsed per-probe full metrics, collapsed findings/notes, and md/html/json/baseline links. Banner color prefers report `overall` (`fail` red, `warn` yellow — CLI exit may still be 0, `pass` green) and falls back to exit code only when `overall` cannot be read.
2. **API aggregation & live monitoring — temporarily disabled in this version (pending a later iteration)** — the tab is hidden and every console `/api/gateway/*` endpoint returns 503; the implementation stays in place behind a feature flag. Designed behavior for when it ships: start a local multi-channel gateway in four steps: ① configure channels (name / protocol — Unified relay, OpenAI-compatible, or Anthropic Messages — / base URL / API key) and build each channel's model list by one-click probing the upstream `/models` endpoint (the request is made by the local server; the key never leaves your machine) or adding model rows manually (upstream model + optional public alias); optionally attach per-model prices (input/output per million tokens, optional cached-read rate, optional >threshold second tier) to track per-model cost; ② click **Start local API** to get the access address and the page-issued virtual client key; ③ watch every channel's live usage (requests, prompt/completion/cached tokens, cost) and anomaly alerts; ④ point your client at the address with the virtual key. Channel configuration lives in the console process, so it survives gateway stops/starts and can be prepared before starting (still lost if the console process itself exits). Data plane: OpenAI-compatible channels serve `chat/completions` + `responses` + `models`; Anthropic-compatible channels serve `messages` + `messages/count_tokens` (auth via `x-api-key` or Bearer); Unified-relay channels accept all of the above and forward each request in the format the client used — ideal for relays that speak both OpenAI and Anthropic formats, no need to distinguish them. One alias routes to exactly one channel with no retry/fallback/failover; a 3xx upstream response is rejected, and channel keys never touch disk or logs. Every forwarded request is recorded in a local ledger (`reports/gateway-ledger.db`, metadata only) and the console shows live usage plus anomaly alerts (model self-ID mismatch / error rate / truncation / usage anomalies / high TTFT) — see "API gateway: observability & data guarantees" below.
3. **检测报告 (Test reports)** — list everything under `reports/`: baseline files carry a `基线 ·` prefix in metadata and an **打开 ↗** link only; `report-*.json` files can be clicked by filename to render the scorecard in-page (same renderer as one-shot results), and md/html open in a new tab.

Notes:

- Theme: light by default; the top-right **切换深色 / 切换浅色** button toggles `data-theme` and persists `light`/`dark` in `localStorage` under `mx-theme` (an inline `<head>` script restores it before paint to avoid a flash). Keep animations respectful of `prefers-reduced-motion`.
- The `guard` transparent proxy is CLI-only (see "Guard" above): it requires the client key to equal `MODEL_XRAY_KEY` exactly and keeps running outside the console; the console no longer starts or stops it. It is also the only live-monitoring path for now: API aggregation (and the in-console live usage/alert panels) is temporarily disabled in this version.
- The server binds to 127.0.0.1 only; every mutating API call requires a session token injected into the page (persisted in `tmp/console-token`, gitignored, so a restart keeps already-open tabs working). Report files are served from `reports/` with an extension whitelist, path-traversal protection, a 32 MB size cap, and a sandboxed CSP (a report is same-origin with the console, so it must not be able to script or read the console's token).
- The console's `baseline` field only accepts a `.json` file inside this repository (relative path or in-repo absolute path; UNC/network paths are refused) — the console hands the path to a local subprocess, so it must never be able to point at arbitrary files on the machine. Report `out` must stay inside the repository and cannot equal the repository root itself (`400` otherwise; the key you just typed is preserved on rejection).
- The key lives in the local server process memory (or your env `MODEL_XRAY_KEY`); page-entered keys are memory-only and cleared on server restart (`keyConfigured:false` in `/api/status`). It is never written to logs (secrets are masked) and never appears in any command preview. The key bar and quick-import parser live in the Model detection tab only.
- Opening the HTML without the local server shows an offline banner (a copyable command preview still renders); detection and report lists require `npm run ui`.

### API gateway: observability & data guarantees

The local API gateway (Web console tab 2) records every forwarded request into a local SQLite ledger and watches channels for anomalies in real time. **It is temporarily disabled in this version** — the tab is hidden and all console `/api/gateway/*` endpoints return 503 (a request without a valid session token is still rejected with 403 first). The guarantees below describe the implemented behavior that ships when the feature is re-enabled; the verification scripts remain runnable because they exercise the gateway modules directly:

- **Ledger** — `reports/gateway-ledger.db`: structure metadata only (origin / channel / alias / status / tokens / cost / TTFT — no message content; channel keys are never written). Runtime data, gitignored.
- **Retention** — nothing is cleaned up automatically in this version: archive or delete the whole file when needed. Don't delete single rows — that breaks the hash chain by design; archiving means moving/renaming the whole database.
- **Hash chain** — every ledger row carries `row_hash = sha256(prev row_hash + canonical row JSON)`, chained per table (`requests`, `settlements`); `verifyChain()` reports the first broken row and counts rows predating the chain as legacy. It detects partial tampering (accidental edits, single-row rewrites); it is not keyed, so it cannot stop someone who rewrites the whole file.
- **Crash recovery** — on gateway start, requests without a settlement are closed as `interrupted` / `error_source=gateway` (the gateway restarted — never blamed on the relay); repeated recovery is idempotent.
- **Degraded, never blocking** — if a ledger write fails, forwarding continues unchanged; the observation gap is disclosed (console banner + `status().degraded`), never silently absorbed.
- **Anomaly alerts** — per-channel rolling window of the last 100 observations: model-name mismatch ≥ 2, error rate > 50% (n ≥ 5), any truncated response (n ≥ 3),  malformed `usage` > 30% (n ≥ 10), TTFT too high (uncontaminated samples n ≥ 20 and p95 ≥ 300 ms — an absolute floor, not a history comparison).  The same (channel, kind) alerts at most once per 30 min (suppressed repeats are counted and disclosed via `status().alertSuppressed`); all alerts stay silent  for the first 5 min after gateway start (`status().alertSilenceRemainingMs`; sticky `alertSilenceWasActive` discloses that the silence window was in effect).  Each event carries up to 10 evidence request ids to drill into via the ledger.
- **TTFT dual gauge + contamination guard** — each settlement carries two independent clocks:  `ttft_upstream_ms` (request sent → first content frame from upstream; for **non-streaming** responses there is no intermediate frame, so the clock measures to full-body arrival — compare TTFT only between same-mode samples) and `ttft_client_ms` (request accepted → first byte written to the client;  recorded for error relays too, NULL only when nothing was ever written — never a fake 0).  An event-loop delay ≥ 50 ms during a sample window marks the upstream sample contaminated: still recorded in the ledger (`ttft_contaminated = 1`, raw value kept)  but excluded from p50/p95, so a stalled machine cannot pollute the latency stats.
- **Console endpoints (token required)** — `GET /api/gateway/status`, `GET /api/gateway/usage`, `GET /api/gateway/events`, channel CRUD under `/api/gateway/channels`, and `POST /api/gateway/probe-models` (one-click upstream model-list probe) exist on the console port (8620) only; the data plane runs on a separate loopback port (random by default, configurable) and exposes no management endpoints.
- **Verification scripts** — each guarantee above maps to a runnable check (`npm run <script>`):
  `verify:sse` (byte-sliced SSE replay + UTF-8 boundary + usage rejection), `verify:usage` (usage validation matrix: the four rejection reasons of the usage validator),
  `verify:ledger` (hash chain + tamper detection + idempotent settle/recover), `verify:crash` (real SIGKILL crash recovery), `verify:leak` (canary key never in ledger/logs),
  `verify:ttft` (role-only fake first chunk excluded), `verify:tz` (epoch-ms timestamps), `verify:looplag` (contaminated sample eviction keeps conservation),
  `verify:alerts` (alert thresholds incl. `ttft_high` boundaries), `verify:degraded` (ledger failure → fail-open + disclosure). These cover the implemented slices;
  `verify:sched` / `verify:delta` / `verify:ports` / `verify:retry` belong to the not-yet-built M4–M6 slices and are intentionally absent.

### Status

v0.3.0 — `test` and the P2 `guard` proxy (CLI-only) are functional, and in-repo you also get the executable web console (`npm run ui`) with two visible tabs: 模型检测 (Model detection — three-field hero, fill-only quick paste, collapsed advanced settings/logs/CLI preview, light/dark theme, large-total scorecard) and 检测报告 (Test reports). The local API gateway (multi-channel model-alias routing, no retry/fallback yet; OpenAI-compatible + Anthropic Messages + Unified-relay protocols incl. the OpenAI Responses format; optional per-model prices with cost stats; the local ledger, live usage stats and anomaly alerts from S1–S3) is implemented but **temporarily disabled in this version** (console tab hidden, `/api/gateway/*` returns 503) — it will return in a later iteration. Not yet published to npm: run from source (see Quick start); after publishing, `npx model-xray` works out of the box. This repository hosts the CLI and the versioned test assets; audit reports are generated locally under `reports/` and stay out of git (runtime data, .gitignore).

## 中文

`model-xray` 是一个开源 CLI，用实证手段检测兼容 OpenAI 协议的 LLM 接入点是否存在**模型真伪 / 掺水**问题（换壳、降智、截断上下文、虚标 token 计数等中转站常见套路）。它不要求你相信任何厂商的话：直接探测端点行为，产出可分享的红绿报告。

### 快速开始：Web 控制台三步走（推荐）

全程表单可视化——无参数要背、无格式可写错。需要 **Node.js ≥ 22**（用 `node --version` 确认）。

```bash
git clone https://github.com/OpenLlamas/model-xray.git
cd model-xray
npm install
npm run build
npm run ui       # 自动打开 http://127.0.0.1:8620（仅本机回环）
```

在「模型检测」标签页里，首屏只有 **接口地址、API Key、模型 ID** 三项和一个大按钮 **「一键检测」**：

1. 填 **接口地址**、**API Key**（密码框）、**模型 ID**，点 **「一键检测」**。Key 不必先点「暂存 Key」：随本次请求提交、服务端接收成功后才从密码框清空并存入本地服务进程内存（绝不回显）；若被服务端拒绝（如 400）会保留你刚输入的 Key。本地服务内存已有 Key 时密码框可留空复用；
2. 可选 **「一键导入：粘贴 cURL 或配置文本」**（默认折叠）：粘贴 cURL（bash/cmd/PowerShell 多行续行）、JSON（含 `env`）、`KEY=VALUE`/`export` 或一行「接口地址 Key 模型ID」，点「解析并填入」（或 `Ctrl/Cmd+Enter`）。它**只在「模型检测」页解析并填入这三项**（剥掉 URL 的 query/hash/userinfo 与 `/chat/completions` 等后缀，跳过占位符 Key），**绝不自动发请求**，填入成功后清空粘贴原文；它不是网关渠道导入；
3. 需要更深探针再展开 **「高级设置」**（默认折叠）：站方明确宣称的视觉/工具/推理（Web 默认全不勾，传 `--expect none`）、标称上下文窗口（填了才跑上下文 needle 实测）、标称单价与「余额对账」/公示 `model_ratio`/`completion_ratio`/`quota_per_unit`/同源价格页、参考端点 Base URL/参考模型/`--fingerprint` 与样本数（20–400）、质量轮数（1–5；留空默认 1，勾「增强样本」默认 3）、seed/超时/基线/仅预演。参考端点密钥不进页面与命令串：须在启动控制台的终端设 `MODEL_XRAY_REFERENCE_KEY` 由服务端注入子进程（未设时实跑由 CLI 以 exit 2 提示，`--dry-run` 可先预估）；
4. 右上角 **「切换深色 / 切换浅色」**：默认浅色主题，切换后写入 `localStorage`（键 `mx-theme`），刷新页面无闪烁恢复。

**日志与结果口径**：「任务实时输出与完整日志」（默认折叠）运行时自动展开并流式着色滚动（中文探针阶段标签、已用时长/当前阶段）；评分卡成功渲染后自动收起并滚到结果，任务异常或报告不可读时保持展开。结果区给大字 **「可信度总分：X」**、红黄绿横幅与一句话结论：**只有 `fail` 显示「不通过」徽标、`unknown` 显示「未判定」，pass/warn 不贴「通过」标签**；**异常要点置顶**（FAIL/WARN 徽标 + 探针 + 结论 + 最多 12 条证据编号），下方是探针分项表、默认折叠的「计费指标摘要（点击展开）」（内含「计费与倍率」块：公示 vs 实扣倍率、分组折扣、quota→USD 系数、余额扣费差值、金额核验状态，`N/A` 附原因）、各探针折叠指标明细（`_json` 原始串不刷表格）、折叠的全部 findings/notes 以及 md/html/json/基线链接。横幅优先读报告 JSON 的 `overall`：`fail` 红（exit 1）、`warn` 黄（**命令退出码仍可能是 0**，以分数与异常要点为准）、`pass` 绿；读不到 `overall` 才按退出码兜底。

报告落盘到 `reports/`，文件名主干 `report-<模型名>-<YYYY-MM-DD_HH-mm-ss>`（本地时间）三份：`.md`（看这份）、`.html`（浏览器打开）、`.json`（原始证据）。一整轮通常只花几分钱。Key 不进日志与默认折叠的「查看可复制的 CLI 命令」预览（预览不含 `--key`，走环境变量）。此路径无需 `npm link`、无需环境变量。

### 命令行运行（可选）

偏好终端时：

- **交互式向导**（Windows）：`npm run ask`——逐项询问端点/模型/key，可先 dry-run 预估，确认后执行并输出报告路径。
- **裸命令**——先把 key 设进环境变量（`test` 与 `guard` 都读它；key 不进命令行、不进 shell 历史）：

```powershell
# PowerShell
$env:MODEL_XRAY_KEY = 'sk-你的key'
```

```bash
# bash / zsh
export MODEL_XRAY_KEY='sk-你的key'
```

```bash
model-xray test \
  --base-url https://your-relay.example.com/v1 \
  --model gpt-4o \
  --yes
```

`npm run build` 之后可选 `npm link` 拿到短命令 `model-xray`（npm 报权限错误则把 `model-xray` 换成 `node dist/src/cli.js`）。退出码：`0` 完成（未触发不通过，只给分数）· `1` 不通过 · `2` 用法错误或未得出结论。

知道站方什么就补什么，不知道的项自动跳过（这些参数都在 Web 控制台默认折叠的「高级设置」里）：

| 你知道 | 加上 |
|---|---|
| 标称上下文窗口（如 128000） | `--claimed-context 128000` —— 启用 needle 实测（不填则上下文项跳过、不计入分母） |
| 宣称能力 | `--expect vision,tool,thinking`（CLI 默认 `vision,tool`，都没宣称用 `--expect none`；Web 高级设置默认全不勾 = `none`） |
| 标称价格（每百万 tokens） | `--price-input 0.2 --price-output 0.7` —— 启用录入价/当前公示价核对（一致=1×）与计费探针费用 |
| 你所在分组的公示倍率 | `--expect-model-ratio 1.5 --expect-completion-ratio 4` —— 锚定 `/api/pricing` 读到的公示倍率（偏差 > 5% 判计费失败） |
| 站点没有 `/api/pricing` 但有价格页 | `--declared-price-page /pricing` —— 同源路径或同源绝对 URL；抓到的价格是低信任参照（仅 warn，不产生 fail） |
| 非 new-api 站点（没有 `/api/pricing`） | 自动发现：按 schema 依次探测 `/api/ratio_config`、OpenRouter `/api/v1/models`、LiteLLM `/model/info`、公开价表 `/public/model-prices` / `/public/models`，作为模型级公示价锚；这只是公示价锚点，不等于实收对账 |

想先看会发什么请求、大约花多少：加 `--dry-run`（不发任何请求）。

**过段时间复测 / 抓偷换模型** —— 保留第一次产出的 `baseline-<模型名>-<YYYY-MM-DD_HH-mm-ss>.json`，复测时带上：

```bash
model-xray test --base-url https://your-relay.example.com/v1 --model gpt-4o --yes \
  --baseline reports/baseline-gpt-4o-2026-10-11_10-09-23.json
```

**常驻监控（`guard`，仅命令行）** —— 本地透明代理，盯真实客户端流量并实时打分（控制台不再提供启停入口）：

```powershell
# ① key 只走环境变量（guard 没有 --key 旗标，key 不进命令行历史）
$env:MODEL_XRAY_KEY = 'sk-你的key'
# ② 启动代理（默认监听 127.0.0.1:8621）
model-xray guard --base-url https://your-relay.example.com/v1 `
  --price-input 0.2 --price-output 0.7 --reconcile-minutes 15
# ③ 把客户端 base-url 指向 http://127.0.0.1:8621/v1，
#    并把客户端 key 设为与 MODEL_XRAY_KEY 相同的值
```

逐请求盯什么、评分卡长什么样，见下文「Guard：本地常驻监控」。

**免费盯倍率（`pricing-watch`，仅命令行）** —— 只读站点公开倍率接口（不发模型请求、不计费、不需要 API key），站点偷偷改倍率即告警：

```bash
model-xray pricing-watch --base-url https://your-relay.example.com/v1            # 每小时盯一次
model-xray pricing-watch --base-url https://your-relay.example.com/v1 --once     # 只查一次
model-xray pricing-watch --base-url https://your-relay.example.com/v1 --model gpt-4o --interval 600
```

**横向比价（`pricing-scan`，仅命令行）** —— 一次扫描多个站点，按 schema 自动识别 `/api/pricing`、`/api/ratio_config`、OpenRouter、LiteLLM、公开价表，输出每个站点的全模型倍率与 USD/百万 tokens 价；同样零模型消耗、不携带 API key：

```bash
model-xray pricing-scan --base-url https://relay-a.example.com/v1 --base-url https://relay-b.example.com/v1
model-xray pricing-scan --base-urls sites.txt --json --out reports
model-xray pricing-scan --base-url https://relay.example.com/v1 --pricing-endpoint /custom/prices.json
```

`--json` 输出含完整模型表、USD 价、quota 与每个端点的探测轨迹（404 / 鉴权 / schema 不符 / 成功），适合脚本汇总；`--pricing-endpoint` 只允许同源地址，用于站点把价表挂在非标准路径的情况。公开价表不公示 `quota_per_unit` 时，JSON 中 `quotaPerUnit` 为 `null`、`quotaPerUnitSynthetic` 为 `true`（公开 USD 价直接展示；由倍率折算的 USD 才使用标准基价，不写入账本）；可用 `--quota-per-usd` 提供真实换算率。退出码：`0` 全部站点成功且找到目标模型 · `1` 任一站点失败/无价表/目标模型缺失 · `2` 参数错误。

### 结果怎么读

- **判定**（同退出码）：完成（只给分数）（0）· 不通过（1）· 用法错误/未得出结论（2）。不设「可疑」结论档。
- 证据不足的维度标 `N/A` 并排除在计分之外——绝不按 0 分算。
- **计分**：加权几何合成 0–100 可信度总分：计量 25 / 质量 25 / 身份 15 / 上下文 15 / 能力 10 / tokenizer 5 / 专业统计指纹 5（opt-in，仅 `--fingerprint` 时计入）（TTFT 仅观测，不计分）。**不通过仅由两类实锤触发**：计量维度 fail（倍率/计量造假、乱收费）或身份维度 fail（明显换壳：自述族矛盾、基线指纹漂移）；其余情况结论就是分数本身（「可信度总分 X/100」+ 分项分数）。计量/能力/上下文/质量/tokenizer/专业统计指纹 为 fail 或低于 40 触发**硬红线**（可信度总分封顶 45）；能力被证伪（标称能力实测答错/被明确拒绝）→ 可信度总分封顶 60——两者都只压分数。
- **实锤不保留及格分**：fail 档位由实测硬证据产生（档位已定罪），定罪维度的分项分一律封顶 45（如换芯实锤下计量维度残余的 usage 形状分 70 会被压到 45）；计量/身份实锤（不通过）时可信度总分同样封顶 45——「不通过」结论不得配上及格区分数。
- **质量口径（题集版本 v0.3.0，metricVersion pass1）**：12 道主问题覆盖 7 个确定性类目（多步算术、代码求值、精确子串计数、数列/数量推理、奇偶逻辑、指令遵循、JSON 数据），另有 3 道控制题；分项指标以 `category_<name>` 披露，不改变总分。主指标为 **pass@1**（首答正确率）；temperature 0.7 复采样只记入 `main_recovered` 证据，不再加分。`pass` 同时要求 pass@1 ≥0.9 **且**主问题覆盖 ≥0.9——空响应/请求失败剔除分母后，10 题全对 + 2 题空响应只判 warn 83，不判 pass 100。首答 <0.6 但被复采样救回时仍判 warn，分数只按 pass@1 计（取消 80 分洗白封顶）。`fail` 要求首答 <0.6、两次机会口径 <0.6 **且**首答准确率 Wilson 95% 上界 <0.6；样本不足时只判 warn 并明确建议扩样。基线带 `metricVersion: 'pass1'` 与轮数 `samples`：仅同轮数基线可比，质量漂移必须同时满足效应量阈值与 Fisher 单侧精确检验显著性（warn p≤0.10、fail p≤0.01），报告中会给出 p 值与不显著时的「只披露不扣分」说明。
- **质量参考差分（需同模型参考端点；CLI / WebUI）**：配置可信的同模型参考端点后，质量探针同题集逐样本做首答配对比较（多轮题集下同一题 id 出现多次，按 `r<轮次>/<题 id>` 逐样本配对）；主端点少对至少 3 题且相对差距至少 25%、且配对分歧的 McNemar 精确单侧检验 p ≤ 0.15 才判系统性差分。参考正确率 ≥90%、主端点 <60% 且 p ≤ 0.05 时质量封顶 45，其余系统性差距封顶 70；主端点反而多对的反向分歧会抬高 p 值、阻假定罪；单题差异只披露。参考侧 blank/starved/失败样本从配对分母剔除，不按答错计分。
- 每条结论都附原始请求/响应证据，可回查。
- **建议多测几次再下结论。** 单轮结果可能受端点瞬时异常干扰（空正文/empty stream、429/503 限流、网络抖动等）——失败样本所在维度会 `N/A` 或被迫用流式回退评分；对同一目标跑 2–3 轮（固定 `--seed` 配合 `--baseline`/`--baseline-out` 保证题集可比）并对比多份报告，结论才稳。间歇性失败通常反映端点稳定性问题，而不是模型能力变化。

### 检测项

| 检测项 | 做法 |
|---|---|
| 身份与指纹 | 自我身份问答（5 次自述，`--deep` 8 次，含 1 道完整模型名称与精确版本自述题）+ 行为指纹，识破换标签/换护栏的"套皮"模型（如自称 Claude 却答"我是 GLM"）；检测到「品牌名 + assistant/助手」形态的人格自述（如 "I am NovaRelay assistant"）→ warn 并分数封顶 80；同族但变体后缀不符（宣称 `glm-5.3`、自述 `glm-5.3-flash`）→ 变体冲突 warn 封顶 80；跨族 → fail 0 分。另有一致性旁证：同一模型名的回显形成稳定多簇（样本 ≥8 且两簇各 ≥3）→ warn 混流；明确非推理模型 ≥2 次返回实质推理内容 → warn 类型不符；同一 response id 跨 ≥3 个问题复用，或 ≥2 个 id 分别跨 ≥2 个问题复用 → warn 数据质量。三类旁证不额外扣分，只阻止 pass。 | 参考差分与响应元数据（`responseId`、`systemFingerprint`、白名单响应头）只作旁证，不单独证明身份。配置同模型参考端点时，tokenizer 会主动请求 `logprobs` 做首 token 指纹（见 Tokenizer 指纹行）。
| 上下文长度实测 | 在标称深度埋 needle，验证标称窗口是真实的，而非静默截断；同时核对端点自报 `prompt_tokens` 与实际发送量，未通过校准的「通过」降为无法判定。深度档自深到浅执行；90% 档取得 ≥2 发有效 needle 全中、usage 校准可信且该档干净时，更浅各档**早停**并如实披露（不计入缺失深度）；`--context-samples ≥2` 时可省约 75% 的 needle 发送量 |
  | Token 计数对比 | 对端点自报 `prompt_tokens` 与本地保守估算（非官方 tokenizer）做同轮线性回归，暴露非线性/硬编码计数；并检查 `completion_tokens` 的硬矛盾（非空正文却报 0、或超过请求 `max_tokens`）。输出侧另有合计比对：Σ(可见 completion = completion − reasoning_tokens，仅 `finish=stop`) ÷ Σ(正文本地估算) > 1.35 → 疑似输出 token 灌水，warn 封顶 70；< 0.6 → 仅提示。回归存在非零常量偏移（finite r²≥0.9 且截距超 120 tokens）同样按疑似灌水 warn。形状/一致性/输出侧全过即判定「usage 未发现造假证据」：无绝对对账（`--token-reference` 或实扣倍率）时该项 85 分并通过，headline 与 findings 如实披露「扣费金额真实性未验证」（全量等比缩放/常量偏移在回归中不可见）；绝对对账成立则 100 分。缺 usage 的样本、请求失败、可能已计费的重试（网关层 429/503 拒绝例外——未进入推理、通常不计费）、completion 异常一律封顶 70 而非通过；completion 硬矛盾在回归样本不足时仍出 warn 70，不被 `insufficient` 吞掉。客户端超时后同档改用短输出提示重采一次并沿用，原失败仍计入样本缺口；端点忽略 `max_tokens` 时后续档位自动切换短输出提示，避免整轨超时 |
| 实扣倍率（余额差值法） | 计费序列前后各查一次余额，两个快照都做**稳定化轮询**——连续两次读数一致才认稳定；且序列前的 pre 快照必须**首比即稳**：窗口前未结算的旧账会在 pre 之后入账混入 Δ，把诚实站点诬陷成虚高倍率（post 侧误差方向是漏计、pre 侧是诬告，不对称从严），pre 仍在动的窗口直接作废倍率（不可归因 info，绝不判 fail）。支持 new-api 风格站点：余额取 `GET /api/usage/token`（Bearer；key 级 `total_used`/`total_available`），`GET /api/status`（`quota_per_unit`）校准单位——校准不可达时不加分也不扣分；控制台 API 调用会自动剥掉 `baseUrl` 结尾的 `/v1`。one-api 风格 `/api/user/self`（用户级 quota）在 `/api/status` 可达时同样折算为站点计价单位，但**用户级口径永不产出 fail**：同一用户全部 key 共享该余额，其他 key 的并发消费可把倍率推入 (1.5,10]，>1.5 只降为 warn 并把底层档位记入 `metrics.ratio_masked_verdict`（定论级指控只认 key 级来源）。实际扣费 ÷（录入价 × 端点自报 usage）的应缴金额，揭示"低价"背后的真实倍率。倍率 > 1.5 → fail；(1.1, 1.5] 或 [0.5, 0.8) → warn（低报可能意味着 usage 少计或单位错配）；[0.8, 1.1] → 与录入价一致。应缴金额或 Δ 低于余额最小刻度 3 倍时判 N/A——若应缴金额本身低于该门槛，审计会**自动补采**最多 8 笔大 prompt 样本抬升 Δ 至可测区间（预算封顶 3× 目标额、预估不可达则整段跳过、出现首个不可归因事件立即停），而不是直接放弃；>10 倍的差值无法归因到本次窗口（账户级并发/单位错配），只报不可验证并保留原始倍率，不判 fail；窗口内出现可能已计费的重试（408/409/5xx/超时后重试——网关层 429/503 重试豁免）或失败请求时倍率作废。默认 `test` 不读余额，直接给出「你填的单价÷站点现价」（一致=1×），并单列站内「站点现价÷官方列表价」、披露「不代表实际扣款」；guard/显式余额模式下余额接口不可用时，实扣槽位显示「实扣 N/A（原因）」。不会把余额差值 N/A 当成唯一结论。这些数字统一进「计费与倍率」块（控制台评分卡、Markdown/HTML 报告、终端摘要各一份）：公示输入/输出倍率、你填的单价÷站点现价、站点现价÷官方列表价、实扣倍率、金额核验状态，以及拿不到倍率时的确切原因（哪个余额接口失败、站点是否提供公示价接口） |
| Token 计数参照对比（`--token-reference`） | 与同名模型历史报告的逐档 prompt_tokens 对比（同题集版本才生效）：比值 > 1.25 → fail（分数封顶 30）；1.1–1.25 或 < 0.8 → warn（封顶 70）；0.8–1.1 → ok——唯一能识别"全量等比缩放"型计数虚增的手段（回归对此不可见）。限制如实声明：仅对比 prompt_tokens；参考报告须用户自行确认为可信来源；自动获取官方计费计数的能力暂缺（TODO） |
| 指纹基线对比 | 保存/对比版本化指纹基线（模型族、质量、能力、计费斜率），识别两次检测之间模型被偷换 |
| 能力校验 | vision / tool calling / thinking 标称能力逐项实测，而非只看宣称 |
| 固定题集质量打分 + 参考差分 | 版本化可复现题集，对照参考答案量化质量（降智检测）；每轮生成 12 道主题 + 3 道控制题，`--quality-samples 1–5`（`--deep` 默认 3 轮）把多轮聚合成同一 pass@1 口径。报告附准确率 95% Wilson 置信区间与证据强度（low / medium / high；仅披露，不改变判定阈值）。配置可信的同模型参考端点后，逐样本做首答配对；只有少对 ≥3 题、相对差距 ≥25% 且 McNemar 精确检验 p ≤ 0.15 才判系统性差分，单题差异只披露 |
| Tokenizer 指纹（需同模型参考端点；CLI / WebUI） | 配置参考端点后，7 类固定语料分别请求主/参考端点，比较输入 token 增量向量（用基线语料抵消聊天模板开销）；至少 5 类可比才评分。阈值：≥3 类偏离且 ≥50%、中位相对差 ≥20% → fail；≥2 类偏离或中位差 ≥12% → warn；仅 1 类偏离 → pass（单项差异不算实锤）；响应元数据仅作旁证。规范化同名的参考端点另做 logprob 首 token 指纹：每轮 6 条随机短题，两轮同向可疑才 warn 并封顶 65 分；不支持 logprobs 只披露不扣分，语料不足时仍会尝试 |
| 专业统计指纹（opt-in；CLI / WebUI） | 配置规范化同名参考端点（允许前缀/大小写/分隔符差异；日期钉版如 `gpt-4o-2024-08-06` 视为不同快照，CLI exit 2 零请求）并加 `--fingerprint`：主/参考成对并发采样随机数 1..100（每侧默认 64，`--fingerprint-samples` 20–400），十位桶（主判定）+ 100 桶（细粒度）双分辨率 JSD 置换检验，以扣除置换零分布中位数的超额 JSD 作效应量；分半在 N≥40 启用，各分辨率对 `[整体、前半、后半、主向正向交互]` 做 4 项 Holm（不分半时整体 2 项 Holm）。每请求带同 seed 预生成的 **8 位纯大写字母**配对 tag（同对主/参考逐字相同），既防中转缓存又避免模型回显 tag 引入数字污染。交互按有符号方向归责：`jsdDelta > 0`、有符号超额 ≥0.05、正向单侧 Holm p_adj ≤0.05 才算主端点相对参考的额外变化（`fp_unstable` 文案为「主端点变化显著大于参考」）。行为强偏离且 logprob 偏离或前后半段复现 → fail 30；`splitRouting`（同一分辨率下半段不对称且主向交互显著，跨分辨率不拼接，且参考基线稳定）→ warn 55，若 logprob 同步偏离升级 fail 40（两者 `fp_verdict` 均为 `'mixed_routing'`，严重程度看 `level`/`score`；logprob 偏离本身不再单独放行 `splitRouting`）；单维度偏离或仅主向交互 → warn 65（warn 分计入总分）。当参考端点自身两半段漂移显著且大于主端点（参考自身半段差异检验超额 ≥0.05/p ≤0.05，且负向交互 p_adj ≤0.05）时记 `fp_reference_unstable=1`，返回 `status='insufficient', level='warn', score=null`（warn 披露参考基线不稳定，不归罪主端点也不扣指纹分；采样污染时污染门优先，改为 `fp_verdict='inconclusive'` warn 65 并仍带 `fp_reference_unstable=1` 披露）；参考端点自身半段**强显著**漂移（任一分辨率：参考自身分半 p ≤0.01 且超额 ≥0.10）同样判参考基线不稳并记 `fp_ref_self_drift_strong=1`（披露参考自身两半 p 与超额）。整轮与主向交互均不显著但存在**半段级强显著偏离**（任一分辨率半段 p_adj ≤0.01 且超额 ≥0.10，`fp_half_strong_any=1`）时判 `fp_verdict='inconclusive'` warn 65，不得判 match/pass 100。`insufficient` 不进入几何均值权重分母，但仍计入评分覆盖率分母（覆盖率 <60% 时不出总分）。`temperature` 剥除/单一取值退化按污染只 warn；截断/空正文/HTTP 请求失败剔除（随机数 401/402/403/404 或配额耗尽首次即停、单侧连续失败达阈值即停止派发并披露失败数与首次错误；logprob 首题不可用即停、后续题遇硬失败亦提前停止），解析率不足不扣分 |
| 流式首字延迟 | 采样 p50/p95 TTFT，识别"排队拉长"型中转 |

### 关键参数

| 参数 | 说明 |
|---|---|
| `--key <key>` | API key；也可改用环境变量 `MODEL_XRAY_KEY` / `OPENAI_API_KEY`（推荐：key 不进 shell 历史；guard 只能用环境变量） |
| `--claimed-context <n>` | 标称上下文窗口；启用 needle 实测 |
| `--context-samples <n>` | 每档 needle 样本数，1–5（默认 1；`--deep` 5）；3 = 统计定论档（自动复采） |
| `--quality-samples <n>` | 质量题集轮数，1–5（默认 1；`--deep` 3）。每轮新增 12 道主题 + 3 道控制题；轮数越多置信区间越窄、证据强度越高（成本：每轮 +15 calls、至多 +12 发复采样；配置参考端点时每轮再 +12 发参考配对） |
| `--context-budget-usd <n>` | 上下文探针的**软**预算（估算值，单位与 `--price-input/--price-output` 一致；旗标名是历史遗留，工具不做币种换算）；必须与 `--price-input/--price-output` 成对提供。运行估算超过上限即停发后续请求，结尾回显标记 `budget-stopped`，若「通过」结论只建立在停发前的证据上则降为无法判定并披露估算花费。估算只覆盖计划内 needle 发送量，不含重试/流式回退的实际计费 |
| `--expect <list>` | 宣称能力，取值 `vision,tool,thinking`（或 `none`；默认 `vision,tool`） |
| `--price-input <n>` / `--price-output <n>` | 每百万 tokens 的录入价，必须成对出现；启用「录入价 ÷ 当前公示价」核对（一致=1×）与计费探针费用；列表价折扣只披露，默认不读余额 |
| `--price-cached-read <n>` | 可选的缓存读单价（与录入价同单位/百万 tokens，≥0；缺省按输入价） |
| `--price-threshold <n>` / `--price-input2 <n>` / `--price-output2 <n>` | 可选长上下文二档：prompt tokens 超过阈值时整单按二档价（三项必须同时提供） |
| `--price-cached-read2 <n>` | 可选的二档缓存读单价（≥0；缺省按二档输入价；须配合阶梯组） |
| `--expect-model-ratio <n>` | 你宣称的 `model_ratio`（站点公示值，取自 `/api/pricing`）；偏差 > 5% 判计费探针失败 |
| `--expect-completion-ratio <n>` | 你宣称的 `completion_ratio`；偏差 > 5% 判计费探针失败 |
| `--quota-per-usd <n>` | 每 $1 对应的 quota 单位数（new-api `status.quota_per_unit`）；覆盖 `/api/status`，供 guard/显式余额对账使用；`test` 默认不读余额。必须落在 1~1e12（与站点公示值同一有效域：低于 1 等于 1 个 quota 值超过 $1，高于 1e12 就不是换算系数） |
| `--declared-price-page <path>` | `/api/pricing` 不可用时的网页价格兜底：同源相对路径（仅 warn 级，不产生 fail 判罚） |
| `--baseline <path>` | 与基线文件做指纹对比；未显式给 `--seed` 时沿用基线 seed |
| `--baseline-out <path>` | 落盘本轮基线（缺省写到 `reports/baseline-<模型名>-<YYYY-MM-DD_HH-mm-ss>.json`） |
| `--reference-base-url <url>` | 可信的同模型参考端点；启用 12 道主题首答质量配对、7 类语料 tokenizer 指纹与 logprob 首 token 指纹（两轮随机题确认，不支持 logprobs 时只披露不扣分；logprob 不依赖语料 usage，语料不足时仍会尝试）。CLI 与 WebUI 均可用 |
| `--reference-api-key <key>` | 参考端点 key；推荐使用 `MODEL_XRAY_REFERENCE_KEY`。实际运行必须提供，`--dry-run` 可省略。仅 CLI 旗标；WebUI 不接收/不内嵌参考 key，只从服务端环境变量 `MODEL_XRAY_REFERENCE_KEY` 注入子进程 |
| `--reference-model <model>` | 发给参考端点的模型名；缺省与待测 `--model` 相同。CLI 与 WebUI 均可用 |
| `--fingerprint` | 专业统计指纹（opt-in）：随机数 1..100 分布十位桶/100 桶双分辨率 JSD 置换检验（超额效应量 + Holm 校正）+ 分半有向同期交互（参考自身显著漂移不裁决主）+ logprob 分布/ℓ3−ℓ4 间隙；需规范化同名参考端点（日期钉版不同/缺参考 exit 2 且零请求）。CLI 与 WebUI 均可用 |
| `--fingerprint-samples <n>` | 配合 `--fingerprint` 的每侧随机数样本数，整数 [20, 400]（默认 64；每样本 = 主/参考各 1 次请求） |
| `--token-reference <path>` | 与同名模型历史报告对比逐档 prompt token 计数（同题集版本才生效）——识别全量等比虚增；模型/题集版本不符时跳过并提示 |
| `--yes` | 跳过远程端点的交互式成本确认（脚本/非 TTY 环境必需） |
| `--dry-run` | 只打印计划请求量与 token 预估，不发任何请求 |
| `--deep` | 每项探针更多样本（更慢、更贵） |
| `--http-retries <n>` | 端点/网关层 429/503 拒绝时的每请求重试次数（整数 [0, 6]，默认 2）——与 `--retries`（200 空正文重试）分开计预算。此类请求未进入推理、通常不计费，因此**不污染**计费证据；其余 HTTP 可重试状态（408/409/500/502/504）仍按「可能已计费」判污染并作废实扣倍率；客户端对超时/网络错误（status=0）单次尝试即返回、绝不自动重试（避免对可能已执行计费的请求盲目重发，需要重试请调大 `--timeout` 或重跑整轮）。运行级重试总预算（24）限制端点整体过载时的重试放大 |
| `--out <dir>` | 报告输出目录（缺省 `reports`） |

三个 `--reference-*` 参数在 CLI 与 WebUI 均可用（WebUI 默认折叠的「高级设置」内提供参考端点 / 参考模型输入框；参考 key 不进页面与命令串，只从服务端环境变量 `MODEL_XRAY_REFERENCE_KEY` 继承注入子进程）；它们与历史报告计数对比 `--token-reference <path>` 不同。完整参考配置会在基准计划上新增 26 calls（质量 12 + tokenizer 14）；其中质量配对部分随 `--quality-samples` 轮数扩大（每多一轮 +12 calls、+12,000 输入 tokens），tokenizer 侧恒为 14 calls。logprob 指纹另计：第一对请求兼作能力探测，端点不支持时 +2 calls 即提前退出；支持时第一轮 12 calls，首轮可疑再复测一轮 +12 calls（logprob 两轮合计最多 24）。logprob 要求主/参考模型规范化后完全同名，日期钉版不同会跳过；`--dry-run` 仅在主/参考模型规范化同名时才把 24 calls 的最坏情形计入预估（`--dry-run` 可省略参考 key 以预览参考配置费用，此时 stderr 会提示实跑须补 `--reference-api-key` / `MODEL_XRAY_REFERENCE_KEY`；库调用缺 key 时 runner 不发参考请求）。`--fingerprint` 同样要求规范化同名（允许 `openai/` 前缀、大小写、分隔符差异；日期钉版如 `gpt-4o-2024-08-06` 视为不同模型，CLI exit 2 零请求；探针内部遇到不一致也返回 insufficient 零请求）。完整参考配置最多新增 50 calls（26 + 24；其中 24 次 logprob 为 `max_tokens=2` 短请求，质量与 tokenizer 调用按各自探针预算）。`--fingerprint` opt-in 另加 `2×N + 12` 逻辑 calls（默认 N=64 → +140，N=400 → +812；`--expect none` 时参考配置 108 → 248，与 `--dry-run` 一致；`--dry-run` 预估口径与 CLI 提示「不含输出与重试」一致，不含 HTTP 重试与 400 去 temperature 重发。一次性 `test --fingerprint` 沿用 runner 客户端重试设置，物理请求会随重试增加；`guard --stat-fingerprint-minutes` 已关闭重试，其物理上界见下文 `4*N+24`，N=64 → ≤280、N=400 → ≤1624）。

### 出错了怎么办

| 现象 | 处理 |
|---|---|
| `exit 2` / 提示成本确认 | 加 `--yes`（脚本、CI、非交互终端必需） |
| guard：客户端收到 `401` | 客户端 key 必须与 `MODEL_XRAY_KEY` **完全一致**；不一致的请求本地即拒、绝不转发 |
| guard：端口被占用 | `--port 8622`（默认 8621） |
| 成本维度 `N/A` / `skipped` | 站点没有公开价，或没给 `--price-input/--price-output`——降级为纯 token 统计，属正常；余额消耗请自行核对 |
| 能力项 fail 但站方从没宣称过 | 只把站方确实宣称的能力放进 `--expect`（CLI 默认 `vision,tool`；Web 默认全不勾即 `--expect none`），其余去掉或用 `--expect none` |
| 端点对请求报 400 且错误信息含 `temperature` | 部分网关/模型拒绝该参数；客户端会自动去参重发一次并在证据中披露 `temperatureDropped`，审计照常进行——参数校验失败不进入推理、不计费，不构成计费污染 |
| 多个维度「未判定」且标题提示「端点/网关拒绝」 | 端点当时过载/限流（如 HTTP 503 system cpu overloaded），请求没进入推理。报告 notes 会汇总失败占比；建议错峰重测——工具不会把端点故障伪装成模型问题 |
| Web 控制台保存 key 报 `403` 且提示 `x-model-xray-token` | 页面里的会话 token 与服务端不一致（控制台重启过）。控制台会自动重取 `/` 的 token 并重试一次；仍失败请刷新页面（Ctrl+R）。token 持久化在 `tmp/console-token`（已被 gitignore），正常情况下重启后旧标签页仍可用 |
| 重启 Web 控制台后又要重填 Key | 页面录入的 Key 只存于服务进程内存（`keySource=page`），不落盘；重启后 `/api/status` 为 `keyConfigured:false` 属预期，在页面重新粘贴即可（也可直接随「一键检测」提交） |
| 点「一键检测」后 Key 还留在密码框 | 说明 `/api/test` 未接收本次请求（如参数/目录校验 `400`、并发冲突 `409` 或服务异常），页面刻意保留 Key 供修正；看红色错误提示改好后重试即可，若服务端已接收成功则会自动清空密码框 |
| 想跑得更省更快 | 不传 `--price-*` 与 `--claimed-context`；在「高级设置」勾「仅预演，不发送请求」预估 |
| cmd.exe 执行 Web 预览命令报错 | 预览命令按单引号引用，请改用 PowerShell 或 bash 执行；cmd.exe 用户可先 `set MODEL_XRAY_KEY=你的key`，再把命令里参数外层的单引号替换为双引号 |
| 构建失败 / 找不到 node | 安装 Node.js ≥ 22（https://nodejs.org） |

### 边界与注意

- **余额对账（`--read-balance` / 控制台勾选 / guard）。** `test` 默认不读余额：把你填的单价与站点现价做 1:1 对比（一致=1×），站点现价÷官方列表价另列；并把本轮主端点带 usage 请求的总费用写入报告 notes（参考端点请求不计入：其单价可能不同），余额消耗由用户自行核对。勾选「余额对账」（CLI `--read-balance`，须与 `--price-input/--price-output` 成对使用，Web 表单同名勾选框已透传）后，审计序列前后各读一次余额，产出实扣倍率——这是发现「站点暗中调高倍率」的唯一实测手段。所有金额与倍率都带证据口径标签：实测（实扣/实扣倍率）、估算（按价目应扣，上界时标「上界」）、只比价目（你填的单价÷站点现价，未看实际扣款）、推断口径（单位校准采信，附置信档）；金额侧以「按价目应扣（估算）+ 实扣」成对披露：实测标「实扣（实测）」、未读余额标「实扣 未测（默认不读余额）」、余额接口不可用/窗口混入标「实扣 N/A（原因）」，仅当价格与余额都未启用时才以「实际扣款未核对（默认不读余额）」收尾。实扣倍率是比值（实际扣费 ÷ 应缴金额），公式本身不关心币种，但录入价必须与余额折算后的单位一致：用 ¥ 价格配 $ 余额（或反之）会让倍率整体偏移一个汇率，产出「少计/虚高」的假结论；价目表币种与余额单位不同时，先统一到同一币种再录入。唯一要求是录入价与余额读数**同一单位**：quota 单位余额由工具按站点自己公示的换算率（`GET /api/status` 的 `quota_per_unit`，或 `--quota-per-usd`）折算，单位不明的 `total_usage` 读数按应缴金额为锚做口径校准（美分／同单位／quota 三候选）；只有完全无法换算的单位才作废，并给出确切原因。**精度门槛**同样与币种无关：本次应缴或 Δ扣费低于余额读数最小刻度的 3 倍时视为舍入噪声并作废——刻度随读数自身单位而定（1 美分，或 1 quota 单位 = 1/`quota_per_unit`），换算后门槛自动同比缩放。>10 倍的差值无法归因到本次窗口（账户级并发、充值/退款或单位错配），报告为不可验证并保留原始倍率，不判 fail。
- **勿有并发流量。** guard 余额对账窗口内，被测 key 不要跑其他请求——并发消费会抬高实际扣费、使倍率偏高估（guard 自身周期指纹探针直连主端点的扣费已自动令覆盖窗口 `skipped`，无需人工规避）；`test` 默认不读余额，不受此窗口影响。
- **充值干扰。** 两次余额查询之间发生充值会使测量作废（Δ<0 直接判无效）；充值与消费叠加的情况难以识别，存疑时请人工核对该站账单流水。
- **同源假设。** 两次余额读数假定中转站路由到同一后端且返回非缓存值；多后端网关或余额缓存可能使 Δ失真。
- **计费维度核验的是端点自报 usage。** 判据：自报 `prompt_tokens` 与输入长度线性（英文+中文双轨回归）、内部一致（`total = prompt + completion`、无负值）、输出侧无矛盾（`completion_tokens` 与正文/请求 `max_tokens`）、输出侧合计比对（可见 completion ≈ 正文本地估算：>1.35 warn 封顶 70、<0.6 仅提示）、回归非零常量偏移（截距超 120 tokens 且 r²≥0.9 warn）、usage 恒定检测。全部通过且无绝对对账（无 `--token-reference`，默认也无余额对账）时，计费维度判**通过（85 分）**：未发现 usage 造假证据，但全量等比缩放（如 ×1.3）、常量偏移与虚高扣费无法被形状证据排除——headline 与 findings 如实披露（`evidence_level: shape-only`）。绝对对账成立升为 100 分；有矛盾证据（非线性、恒定 usage、参考漂移；余额模式下实扣倍率 >1.5）仍判 fail。
- **阈值为启发式初值。** 漂移阈值（质量 15%/30% 且需 Fisher p≤0.10/0.01、计费斜率 0.05/20%、余额模式倍率 0.8–1.1–1.5）随题集版本化管理，保证跨版本报告可比；质量降幅达到阈值但统计不显著时只披露、不封顶。
- **基线沿用 seed。** `--baseline` 会沿用基线 seed 固定题集——端点理论上可对固定 seed 特判，该权衡在此明示。
- **基线格式。** 基线文件仅支持 `version: 1`；版本/模型/题集版本不符时跳过对比并给出提示。基线只含聚合指纹字段（模型族、正确率、能力布尔、计费斜率、seed）——不含 API key、提示词原文或余额数值。质量口径带 `metricVersion`：与旧口径（非 pass@1）基线混比时跳过质量对比并提示重建基线，其余维度照常对比。
- **端点 URL 不带凭证。** `--base-url` / `--reference-base-url` 必须是 http(s)，且不得带 query、fragment 或 userinfo——`test`、`guard`、Web 控制台同口径直接拒绝（exit 2 / HTTP 400，零请求）：带 query 的 base 拼上 `/chat/completions` 既拼坏路径，又会把 query 里的 key 带进日志与报告；userinfo 凭据会随 baseUrl 进入请求链与回显（fetch 对带凭据 URL 直接报错）；空 `?`/`#` 解析后 search/hash 为空串，故按原串判断。key 只走 `--key` / 环境变量，所有回显一律脱敏（userinfo、query、hash、path 里的 `sk-…` 片段）。上游在错误文本、原始响应体、上游可控元数据（`model`/`id`/`system_fingerprint`/`finish_reason`）与响应头里回显的凭证（`sk-…`、`Bearer …`、JSON 凭据字段 `api_key`/`authorization`/`access_token`/`refresh_token`/`client_secret`/`secret`/`password`，以及运行期实际使用的 key——任何长度都抹，短 key 在独立词边界处替换）在进入 finding / 证据 / 报告前由 client 边界统一抹掉；HTTP 200 畸形 JSON 保留 HTTP 状态、`invalid JSON response` 错误与最多 16KB 原始响应体供复核；超限 `logprobs` 证据（序列化 >8192 字符或不可序列化）降级为 `{__truncated:true,…}` 占位，流式 logprobs 分片合并有 64 条上限（不对上游数组做全量展开）。`guard` 下入站凭证头（`authorization`/`cookie`/各类 API-key 与 auth-token 变体）在注入 guard 自身上游凭证前剥离，拒绝目标的回显先脱敏；上游可控的 `model` / `finish_reason` 先脱敏再截断到 200 字符（不切断代理对），之后才进入状态、异常文案与 journal。

### 原则

- **对所有平台一视同仁。** 工具自身没有"自营站点"立场。若你是接入点运营方，请发布自己的检测报告并接受任何人复测——公信力来自第三方跑同一条命令，而不是自带榜单。
- **不做排行榜。** 官方只发布报告不排名次，避免黑稿嫌疑。
- **证据优先。** 每条结论都附证据 id 链接原始请求/响应记录（单请求结论链接该请求证据；聚合结论链接全部相关样本证据）。
- **题集版本化。** 题库与 needle 均带版本号，报告可复现可追溯。

### Guard：本地常驻监控（P2）

`guard` 启动一个本地透明转发代理，盯**真实流量**而不是一次性探测（启动命令见上文「命令行运行（可选）」）。逐请求盯什么：

- **模型一致性** —— 请求的 `model` 与端点实际应答的模型不一致，立即告警（`model_mismatch`）。比较前先归一（小写、去掉 `. _ - /` 分隔符），因为中转站常把同一 id 改写（`glm-5.3-flash` → `glm-5-3-flash`）；族名或版本号不同仍然照报。
- **Token 记账** —— 解析 SSE/JSON 响应里的 `usage`（字节原样透传）；token 为负或分项对不上报 `usage_invalid`。响应里带 `cached_tokens` / `reasoning_tokens` 明细时会一并捕获入账。
- **滚动对账** —— 提供录入价格后，窗口首尾各查一次余额：实际扣费 ÷ 应缴金额 = 实扣倍率。倍率 > 1.5 按 fail 告警；超出漂移带宽（|ratio−1| > 0.05 且 > 0.2）按 warn 告警；窗口内充值（Δ<0）作废该窗口（`skipped_recharge`），不出假倍率；缺 usage 分母不完整或窗口被周期指纹探针直连主端点扣费覆盖时判 `skipped` 不出倍率（探针扣费不会虚高误报），GET/HEAD/OPTIONS 等非按 token 计费请求不计入对账。
- **JSONL 审计日志** —— 每请求一行，外加 reconcile/anomaly/fingerprint（身份族复核，`kind: 'identity_family'`）/stat_fingerprint（专业统计指纹审计）/score 事件，写入 `--out`（默认 `reports/guard`）并按日轮转。**只记元数据**：无对话内容、无凭证、无上游错误体、无 query——有专门的脱敏测试钉死这条红线。
- **截断与断连** —— `finish_reason=length` 记录在案；客户端流中断开标记 `aborted`（不进可用性分母）；上游响应中途断流记 `errors` 内 `upstream_interrupted`、`aborted=false`，在可用性维度计入分母并判失败。
- **实时评分卡** —— 每 20 个已转发请求输出一次多维单行评分（可用性/计量/身份/时延/成本），退出时无论计数再输出一张终卡；滚动窗口为最近 100 个已转发请求（本地 401/403 拒绝的请求不转发、不入窗）；「观测」项（截断率/缺用量/中止）仅记录不计总评；小样本（窗口内请求很少时）单笔异常即可拉红总评，属正常抖动。

可选：`--fingerprint-minutes 60` 周期性复跑**身份族复核**（模型自述家族集合；与上次完全不相交才告警；探针发真实请求、产生真实计费——默认关闭），它不是统计分布指纹。需要周期**专业统计指纹审计**时显式加 `--stat-fingerprint-minutes 60`，并配置同模型 `--reference-base-url` 与服务端环境变量 `MODEL_XRAY_REFERENCE_KEY`（可选 `--reference-model`；`--stat-fingerprint-samples` 范围 20–400，默认 64）：每周期运行 `probeFingerprint`，逻辑请求至多 `2*N + 12`（默认 64 → ≤140 次；单侧硬失败/持续失败触发提前停止时更少，两侧真实计费）。HTTP 重试已关闭：端点接受 `temperature` 时物理请求同此上界；若 400 拒绝 `temperature` 触发去参重发（保留以识别参数剥除污染），物理请求上界为 `4*N + 24`（默认 ≤280）。结果只写 `stat_fingerprint` journal 事件与 stderr/摘要告警（失败/早停计数追加在 `message`），不进评分卡、不自动拒绝或切换；未开启 `--stat-fingerprint-minutes` 时提供参考参数或样本参数会 exit 2。

边界：只有 `chat/completions`、`completions`、`embeddings` 做深检，其余路径原样转发并记基础行；仅支持 HTTP/1.1；深检端点会强制 `Accept-Encoding: identity`（除凭证替换外唯一的字节级改写）。余额探针按 one-api 风格 usage 接口读取 `total_usage`，单位口径不预设币种：整数读数保留「分位」刻度作为可核验候选，非整数读数按应缴金额为锚做口径校准（分位／同单位／quota），quota 读数在上下文已有站点公示换算率时按其折算；完全无法解析单位的窗口带原因跳过，站点没有可用接口时对账降级为纯 token 统计并出 `skipped` 提示。本地鉴权用常量时间比较；`Ctrl+C`（或关闭 stdin）停止时先结算最后一个对账窗口再落盘。

### 价格账本与倍率看门狗（零模型消耗）

每次 `test` 都会把站点公示倍率快照追加进本地**价格账本**（`reports/pricing/<主机>-<hash>.jsonl`，只追加，每行一个 JSON 对象）。下一轮审计会自动与最新一份快照对照——**不需要 `--baseline`**：显著上调或口径断裂按漂移告警并把计费维度封顶 85；明确下调视为更划算，只披露不降档。账本按**主机 + 端口**归档，换路径别名（`/v1` → `/relay/v1`）也共享同一份漂移历史。

`model-xray pricing-watch` 是零成本的常驻搭档：只读站点公开倍率接口（`/api/pricing`、`/api/ratio_config`、OpenRouter、LiteLLM、公开价表）——**不发模型请求、不计费、不需要 API key**——把每份快照写进同一本账本，并标记任何变化：

```bash
model-xray pricing-watch --base-url https://relay.example.com/v1            # 每小时盯一次
model-xray pricing-watch --base-url https://relay.example.com/v1 --once     # 只查一次
model-xray pricing-watch --base-url https://relay.example.com/v1 --model gpt-4o --interval 600
```

退出码：`0` 无漂移 · `1` 检测到显著漂移 · `2` 抓取失败／账本不可信／参数错误。两侧来源不可互换：站点若在 API 价目表与公开价表之间切换，看门狗会拒绝给出「无变化」结论（不报假平安）；账本尾部损坏同样不会被读成「无变化」，也不会继续追加。

**先比口径，再比数字。** 倍率只有配上「站点怎么收费」才有意义：按 token 计价的模型公示 `model_ratio` / `completion_ratio`，按次计价的模型公示 `model_price`，两者不是同一种量纲——所以模型从按 token 改成按次时，报的是**计费基准变更**（显著，且完全不做数值比较），而不是一堆「倍率被偷改」的假漂移。quota 换算系数同理：站点自己公示的 `quota_per_unit` 变了属漂移证据（倍率没动、实收变了），而只来自 `--quota-per-usd` 覆盖或旧账本条目的变化只披露不计分。任一侧没有显式 `quota_type` 时（旧账本条目，或站点不公示），看门狗会披露口径未知并按已知一侧比价，绝不据此断言一个证不出来的换基准。

### 中转站常见坑：掺假与偷调倍率（推荐用 Web 控制台实测）

市面上的中转站，两类问题最常见，而且都刻意做得「看不出来」：

- **掺假（换壳 / 轻量版冒充）**：用同家族的轻量版顶替旗舰模型——例如拿 `glm-5.3-flash` 冒充 `glm-5.3`。文档、模型自述、日常问答看起来都正常，常规使用极难察觉；只有对照「请求的模型名 vs 端点自述身份 / 应答指纹」的探针才抓得住。
- **偷调倍率**：标价看着正常，后台却悄悄设一个不太夸张的倍率（如 1.5×）——单笔账单金额不大、倍率「不离谱」，靠肉眼对账单几乎发现不了；绝对对账（实测扣费 ÷（录入价格 × 自报 usage））才能定论实收；录入价 ÷ 当前公示价则能把「用户报价与官方价不一致」直接显示出来（列表价折扣是站内促销口径，另列）。

推荐用 Web 控制台实测（见「Web 控制台」）：展开「高级设置」**可视化勾选**站方确实宣称的能力、录入标称价格——声明得越全，探针跑得越深，且页面勾选能避免手写 CLI 参数的格式错误（漏项、拼错、分隔符不对）：勾错或漏勾宣称能力会让对应探针直接按「未宣称」放行或误报（Web 默认三项全不勾即 `--expect none`），从源头造成检测不准。「录入价/当前公示价」核对在录入输入与输出单价后启用；列表价折扣还需站点公开列表价，否则如实标注不可得，不伪造数字。实扣倍率须再勾「余额对账」。

真实案例（见下图，取自 `reports/report-glm-5.3-2026-10-20_03-25-22`）：某中转站拿 `glm-5.3-flash` 冒充 `glm-5.3`，并把倍率设到 1.5×。一次「一键检测」即被抓：identity 6 次身份探针全部回显不符（请求 `glm-5.3`，上游回显 `glm-5.3-flash`，疑似换壳/换通道），billing 实扣倍率 1.5 > 1.5 → fail（封顶 30），另有 32/62 笔非流式空正文佐证——最终可信度总分 45 · 不通过（计费硬红线触发总分封顶）。页面上录入的标价完全正常；不录价格、不实测，这些问题根本不会浮出水面。（该案例使用余额对账模式；当前 `test` 默认给出「你填的单价÷站点现价」，不读余额。）

![案例：`glm-5.3-flash` 冒充 `glm-5.3` 且倍率 1.5×——总分 45/100，不通过（端点已打码）](audit-case-glm-5.3.png)

同一案例在 Web 控制台实测（表单已录入价格、评分卡原位渲染）：![Web 控制台：glm-5.3-flash 冒充 glm-5.3，已录入价格，总分 45/100 不通过（端点已打码）](audit-case-glm-5.3-webui.png)

两张图中的端点主机名仅保留首字母 x 与末位 1，其余已打码。

### Web 控制台（本地、可执行）

`npm run ui` 在 <http://127.0.0.1:8620>（默认端口，仅回环；自动打开浏览器）启动本地服务，把网页变成可执行的检测入口，两个标签页（「API 聚合」标签本版临时隐藏 · 后需迭代上线，见下）：

1. **模型检测** —— 首屏只放接口地址、API Key（密码框）、模型 ID 三项和大按钮「一键检测」，外加四个默认折叠框：「一键导入：粘贴 cURL 或配置文本」（仅解析填入本表单三项，不自动发请求、非渠道导入）、「高级设置」（标称上下文 / 宣称能力——默认全不勾即 `--expect none` / 价格与阶梯价、余额对账、公示倍率与 `quota_per_unit` / 参考端点与 `--fingerprint` 及样本数 / seed / 超时 / 质量轮数 / 基线 / 仅预演）、「任务实时输出与完整日志」（运行时自动展开、正常出评分卡后自动收起并滚到结果；异常或报告不可读时保持展开）、「查看可复制的 CLI 命令」（不含 `--key`，走环境变量）。Key 随检测请求提交并只存本地服务进程内存（绝不回显、不落日志、不进命令预览；重启控制台需重录），点「一键检测」在本机真实运行 CLI。默认实测身份、质量、token 计费形状与 TTFT；填标称上下文才跑上下文 needle、勾能力才测对应能力（未测项不进覆盖率分母）；录入输入+输出单价启用「录入价÷站点现价」核对（支持缓存读与二档阶梯价），勾「余额对账」才读余额算实扣倍率。评分卡展示大字「可信度总分：X」、一句话诚实结论（仅 `fail` 挂「不通过」、`unknown` 挂「未判定」，无「通过」徽标）、置顶异常要点（证据编号内联最多 12 条）、探针分项表、折叠「计费指标摘要（点击展开）」（含「计费与倍率」，`N/A` 附原因）、各探针折叠完整指标、折叠 findings/notes 与 md/html/json/基线链接；结论横幅优先读 JSON `overall`（`warn` 黄但 CLI 退出码仍可能是 0），读不到才按退出码兜底。
2. **API 聚合与实时监控 —— 本版暂未上线（后需迭代）** —— 该标签已隐藏，控制台 `/api/gateway/*` 端点一律回 503；实现保留在功能开关之后。以下为上线后的设计行为：页面内按四步启动本地多渠道网关：① 配置渠道（名称 / 协议 —— 统一中转站、OpenAI 兼容或 Anthropic Messages —— / Base URL / API Key）并建立模型清单（「一键获取」由本机服务端请求上游 `/models` 列表 —— Key 不出本机 —— 或手动逐行添加：上游模型名 + 可选对外别名），可选为每个模型配置价格（输入/输出单价，$/百万 tokens；可选缓存读单价；可选超过阈值的长上下文二档价）以统计各模型费用；② 点「启动本地 API」生成接入地址与页面下发的虚拟客户端 Key；③ 实时监控每个渠道的用量（请求数、prompt/completion/缓存 token、费用）与异常告警；④ 让客户端指向该地址并使用虚拟 Key。渠道配置挂在控制台进程上：跨网关启停保留、启动前即可配置（控制台进程退出仍会丢失）。数据面：OpenAI 兼容渠道提供 `chat/completions`、`responses` 与 `models`；Anthropic 兼容渠道提供 `messages` 与 `messages/count_tokens`（认证走 `x-api-key` 或 Bearer）；统一中转站渠道接受以上全部请求，按客户端实际使用的格式原样转发 —— 适合同时支持 OpenAI 与 Anthropic 两种格式的中转站，无需区分。一个别名固定路由到一个渠道，不重试/不回退/不熔断；上游 3xx 一律拒绝；渠道 key 绝不落盘、绝不进日志。每个已转发请求记入本地账本（`reports/gateway-ledger.db`，仅元数据），控制台实时展示用量与异常告警（模型自述不符/错误率/截断/usage 异常/TTFT 偏高）——详见下文「API 网关：观测与数据保证」。
3. **检测报告** —— 列出 `reports/` 下全部报告：`baseline-*.json` 等基线在元信息里带「基线 · 」前缀、只给「打开 ↗」链接；只有 `report-*.json` 可点击文件名在页内渲染同一口径评分卡，md/html 新标签打开。

注意：

- 主题：默认浅色；右上角「切换深色 / 切换浅色」切换 `data-theme` 并把 `light`/`dark` 存入 `localStorage`（键 `mx-theme`），`<head>` 内联脚本在首绘前恢复，避免闪回浅色；动画遵循 `prefers-reduced-motion`。
- `guard` 透明代理仅命令行可用（启动方式见上文「命令行运行（可选）」）：它要求客户端 key 与 `MODEL_XRAY_KEY` 完全一致，适合长期盯真实流量，也是当前唯一的长期监控路径（控制台内的实时用量/告警面板随「API 聚合」一并暂未上线，后需迭代）；控制台不托管 guard 进程。
- 服务只绑定 127.0.0.1；所有写操作 API 都要求携带注入页面的会话 token（持久化在 `tmp/console-token`，已被 gitignore，重启后已打开的标签页仍可用）。报告文件仅从 `reports/` 提供，带扩展名白名单、路径穿越防护、32 MB 大小上限与沙箱 CSP（报告与控制台同源，绝不能让它执行脚本或读到控制台 token）。
- 控制台的 `baseline` 只接受本仓库内的 `.json`（相对路径或仓库内绝对路径；UNC/网络路径一律拒绝）——该路径会交给本机子进程，绝不能让它指向机器上的任意文件。报告输出目录 `out` 必须在仓库内且不能等于仓库根目录本身（越界或 `.`/`..` 回 `400` 且不发出请求，密码框里刚输入的 Key 保留）。
- key 只存于本地服务进程内存（或环境变量 `MODEL_XRAY_KEY`）；页面录入的 key 仅驻内存，重启 8620 服务后 `/api/status` 返回 `keyConfigured:false`，须在页面重录。key 栏与一键导入解析器仅位于「模型检测」页；key 绝不写日志（敏感串脱敏）、绝不出现在命令预览里。
- 若页面脱离本地服务直接打开，会显示离线提示横幅（仍可预览可复制命令），检测与报告列表不可用；请用 `npm run ui` 打开的页面。

### API 网关：观测与数据保证

本地 API 网关（Web 控制台第 2 页）把每个已转发请求记入本地 SQLite 账本，并实时监控渠道异常。**本版暂未上线**——该标签已隐藏、控制台 `/api/gateway/*` 端点回 503（未携带有效会话 token 的请求仍先回 403）；下文为该功能上线后的已实现行为（验收脚本直接跑网关模块，仍可执行）：

- **账本** —— `reports/gateway-ledger.db`：只含结构元数据（origin/渠道/别名/状态/token/费用/TTFT，无任何正文；渠道 key 绝不写入）。属运行时数据、已 gitignore。
- **保留策略** —— 本版不自动清理：需要时整库归档或删除——不要手删单行（会按设计触发断链报告）；归档即整体移动/改名数据库文件。
- **hash 链** —— 每行带 `row_hash = sha256(上一行 row_hash + 规范化行 JSON)`，两表（`requests`/`settlements`）各自成链；`verifyChain()` 报告首个断点，上链前的旧行按 legacy 计数。可检出局部篡改（误改、单行重写）；链未加钥，无法阻止整体重写文件的人。
- **崩溃恢复** —— 网关启动时为无结算的请求补记 `interrupted` / `error_source=gateway`（是网关重启，绝不冤枉中转站）；重复恢复幂等。
- **降级不阻断** —— 账本写失败时转发照常；观测缺口显式披露（控制台横幅 + `status().degraded`），绝不静默吞掉。
- **异常告警** —— 按渠道滚动窗口（最近 100 条观测）：模型名不一致 ≥2；错误率 >50%（n≥5）；出现截断（n≥3）；usage 畸形 >30%（n≥10）；TTFT 偏高（未污染样本 n≥20 且 p95≥300ms——绝对下限，不与历史比较）。  同一 (渠道, 类别) 30 分钟内至多告警一次（重复触发的压制次数经 `status().alertSuppressed` 如实披露）；网关启动后前 5 分钟全体静默（`status().alertSilenceRemainingMs`；`alertSilenceWasActive` 粘性披露静默期曾生效）。每条事件附最多 10 条证据请求 id，可到账本下钻核对。
- **TTFT 双口径 + 污染防护** —— 每笔结算两个独立时钟：ttft_upstream_ms（请求发出 → 上游首个内容帧）与 ttft_client_ms（请求进网关 → 向客户端写出首个字节；错误体转发同样打点，全程无写入才为 NULL——绝不写 0 冒充）。  样本窗口内事件循环延迟 ≥ 50ms 时该上游样本标记污染：照实入账（`ttft_contaminated=1`，原始值保留）但不进 p50/p95，机器卡顿不会污染时延统计。
- **控制台端点（须 token）** —— `GET /api/gateway/status`、`GET /api/gateway/usage`、`GET /api/gateway/events`、`/api/gateway/channels` 下的渠道 CRUD、`POST /api/gateway/probe-models`（一键探测上游模型列表）仅存在于控制台端口（8620）；数据面跑在独立的回环端口上（缺省随机分配，可指定），不暴露任何管理端点。
- **验收脚本** —— 上文每条保证都对应一条可运行检查（`npm run <脚本>`）：
  verify:sse（逐字节切割 SSE 回放 + UTF-8 边界 + usage 拒收）· verify:usage（usage 校验矩阵：四类拒收口径）· verify:ledger（hash 链 + 篡改检出 + 幂等结算/恢复）·
  verify:crash（真实 SIGKILL 崩溃恢复）· verify:leak（金丝雀 key 绝不入账本/日志）· verify:ttft（仅角色假首帧剔除）· verify:tz（时间戳 epoch 毫秒口径）·
  verify:looplag（污染剔除守恒不变式）· verify:alerts（告警阈值含 ttft_high 边界）· verify:degraded（账本故障 → fail-open + 披露）。
  以上覆盖已实现切片；verify:sched / verify:delta / verify:ports / verify:retry 属尚未实施的 M4–M6 切片，故意不设。

### 状态

v0.3.0 —— `test` 与 `guard`（P2，仅命令行）均已可用；仓库内还提供可执行 Web 控制台（`npm run ui`，两个可见标签页：模型检测 / 检测报告；浅色默认、右上角切深色并记忆 `mx-theme`，首屏三项 + 「一键检测」，一键导入仅解析填表，高级设置/日志/CLI 命令默认折叠，大字总分 + 红黄绿结论 + 异常要点置顶）。本地 API 聚合网关（多渠道模型别名路由，暂不重试/不回退；支持 OpenAI 兼容、Anthropic Messages 与统一中转站三种协议，含 OpenAI Responses 格式；已含本地账本、实时用量、可选模型价格与费用统计、异常告警）**已实现但本版临时停用**（「API 聚合」标签隐藏、`/api/gateway/*` 端点回 503）——后需迭代上线。尚未发布到 npm：请按「快速开始」从源码运行（发布后 `npx model-xray` 开箱即用）。本仓库承载 CLI 与版本化测试资产；检测报告生成在本机 `reports/`（已 gitignore，属运行数据，不入库）。

## License

MIT
