// Tests for `@chdf/chdf/packs/genai` (§3.2, §5.6; #424, decision 0140).
// Verifies every export end-to-end against embedded ClickHouse (`chdb`) under default and JIT settings.

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import { canonicalize, ChdfError, connect, lit, loadPlan, planHash, rollup, t, tableRef, toLocal, type ColType, type CountCol, type Frame, type LocalFrame, type Table, type TFloat, type TInt, type TStr, type TTime } from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import {
  agentTraceTree,
  conversationSummary,
  costAttribution,
  evalSummary,
  genai,
  genaiRoles,
  latencyMetrics,
  retrievalMetrics,
  tokenUsage,
  withGenAiAttrs,
} from "../src/packs/genai.ts";
import { abTest, sessionize } from "../src/packs/analytics.ts";

const DB = "genai_pack_test";
let db: Engine;

const RUN_SESSIONS: readonly Record<string, string | number>[] = [{}, { min_count_to_compile_expression: 0 }];

function num(v: string | null | undefined, label = ""): number {
  const n = Number(v);
  assert.ok(v !== null && v !== undefined && Number.isFinite(n), `${label}: expected finite number, got ${String(v)}`);
  return n;
}

function closeTo(actual: string | null | undefined, expected: number, tol = 1e-6, label = ""): void {
  const n = num(actual, label);
  const err = Math.abs(n - expected);
  assert.ok(err <= tol * Math.max(1, Math.abs(expected)), `${label}: expected ${expected} ± ${tol}, got ${n} (|err| = ${err})`);
}

function boolVal(v: string | null | undefined): boolean {
  return v === "true" || v === "1";
}

function verifySafePlan(frame: { toIR(): unknown }): void {
  const plan = frame.toIR();
  const safe = loadPlan(canonicalize(plan as never), { mode: "safe" });
  assert.equal(planHash(safe), planHash(plan as never), "plan must round-trip cleanly in safe mode (L11)");
}

function measureOf(frame: { roles(): { roles: { measures?: readonly (readonly [string, { kind: string; unit?: string; currency?: string }])[] } } }, col: string) {
  return frame.roles().roles.measures?.find(([name]) => name === col)?.[1];
}

function dimNames(frame: { roles(): { roles: { dimensions?: readonly (readonly [string, unknown])[] } } }): readonly string[] {
  return (frame.roles().roles.dimensions ?? []).map(([name]) => name);
}

before(() => {
  db = new Engine();
  db.create(DB);

  // 1. OTel spans with Map(String, String) SpanAttributes
  db.exec(`CREATE TABLE ${DB}.otel_genai (
    Timestamp DateTime('UTC'),
    TraceId String,
    SpanId String,
    ParentSpanId String,
    Duration Int64,
    StatusCode String,
    SpanAttributes Map(String, String)
  ) ENGINE = Memory`);

  db.exec(`INSERT INTO ${DB}.otel_genai VALUES
    ('2026-10-01 10:00:00', 't1', 's1', '',   1200000000, 'STATUS_CODE_OK', {
      'gen_ai.request.model': 'claude-sonnet',
      'gen_ai.system': 'anthropic',
      'gen_ai.operation.name': 'chat',
      'gen_ai.usage.input_tokens': '1000',
      'gen_ai.usage.output_tokens': '200',
      'gen_ai.usage.cache_read_input_tokens': '600',
      'gen_ai.response.finish_reasons': 'end_turn',
      'gen_ai.server.time_to_first_token': '200',
      'gen_ai.prompt.version': 'v1',
      'gen_ai.request.temperature': '0.25'
    }),
    ('2026-10-01 10:01:00', 't1', 's2', 's1', 500000000, 'STATUS_CODE_ERROR', {
      'gen_ai.request.model': 'claude-sonnet',
      'gen_ai.system': 'anthropic',
      'gen_ai.operation.name': 'chat',
      'gen_ai.usage.input_tokens': '400',
      'gen_ai.usage.output_tokens': '',
      'gen_ai.response.finish_reasons': 'error'
    }),
    ('2026-10-01 10:02:00', 't2', 's3', '',   800000000, 'STATUS_CODE_OK', {
      'gen_ai.request.model': 'gpt-4o',
      'gen_ai.system': 'openai',
      'gen_ai.operation.name': 'chat',
      'gen_ai.usage.input_tokens': '2000',
      'gen_ai.usage.output_tokens': '400',
      'gen_ai.usage.cache_read_input_tokens': '500',
      'gen_ai.server.time_to_first_token': '300',
      'gen_ai.prompt.version': 'v2',
      'gen_ai.request.temperature': '0.7'
    })`);

  // 2. Flat typed LLM spans for tokenUsage, costAttribution, latencyMetrics
  db.exec(`CREATE TABLE ${DB}.llm_spans (
    Timestamp DateTime('UTC'),
    TraceId String,
    SpanId String,
    ParentSpanId String,
    Duration Int64,
    StatusCode String,
    model String,
    system String,
    operation String,
    prompt_version String,
    input_tokens Int64,
    output_tokens Int64,
    cached_tokens Int64,
    ttft_ms Nullable(Float64)
  ) ENGINE = Memory`);

  // Pricing schedule changes on 2026-10-10 for claude-sonnet
  db.exec(`INSERT INTO ${DB}.llm_spans VALUES
    ('2026-10-01 10:00:00', 'tr1', 'sp1', '',    1000000000, 'STATUS_CODE_OK',    'claude-sonnet', 'anthropic', 'chat',         'v1', 10000, 2000, 6000, 200.0),
    ('2026-10-01 10:05:00', 'tr1', 'sp2', 'sp1', 2000000000, 'STATUS_CODE_ERROR', 'claude-sonnet', 'anthropic', 'chat',         'v1', 5000,  0,    0,    400.0),
    ('2026-10-15 10:00:00', 'tr2', 'sp3', '',    1500000000, 'STATUS_CODE_OK',    'claude-sonnet', 'anthropic', 'chat',         'v2', 10000, 2000, 6000, 300.0),
    ('2026-10-15 10:01:00', 'tr3', 'sp4', '',    1000000000, 'STATUS_CODE_OK',    'gpt-4o',        'openai',    'chat',         'v1', 8000,  1000, 4000, NULL),
    ('2026-10-15 10:02:00', 'tr3', 'sp5', 'sp4', 500000000,  'STATUS_CODE_OK',    'unknown-model', 'other',     'chat',         'v1', 1000,  500,  0,    100.0)`);

  // 3. Versioned model pricing table
  db.exec(`CREATE TABLE ${DB}.model_pricing (
    model String,
    effective_at DateTime('UTC'),
    input_per_1m Float64,
    output_per_1m Float64,
    cache_read_per_1m Float64
  ) ENGINE = Memory`);

  db.exec(`INSERT INTO ${DB}.model_pricing VALUES
    ('claude-sonnet', '2026-09-01 00:00:00', 3.0, 15.0, 0.3),
    ('claude-sonnet', '2026-10-10 00:00:00', 2.0, 10.0, 0.2),
    ('claude-sonnet', '2026-11-01 00:00:00', 1.0,  5.0, 0.1),
    ('gpt-4o',        '2026-09-01 00:00:00', 2.5, 10.0, 1.25)`);

  // 4. LLM judge / eval scores
  db.exec(`CREATE TABLE ${DB}.eval_scores (
    model String,
    prompt_version String,
    score Nullable(Float64)
  ) ENGINE = Memory`);

  db.exec(`INSERT INTO ${DB}.eval_scores VALUES
    ('claude-sonnet', 'v1', 0.2),
    ('claude-sonnet', 'v1', 0.6),
    ('claude-sonnet', 'v1', 0.8),
    ('claude-sonnet', 'v1', 1.0),
    ('claude-sonnet', 'v1', NULL),
    ('gpt-4o',        'v2', 0.4),
    ('gpt-4o',        'v2', 0.4),
    ('gpt-4o',        'v2', 0.9)`);

  // 5. Multi-step agent/tool traces (depths 0, 1, 2, 3)
  db.exec(`CREATE TABLE ${DB}.agent_spans (
    Timestamp DateTime('UTC'),
    TraceId String,
    SpanId String,
    ParentSpanId String,
    Duration Int64,
    StatusCode String,
    operation String,
    input_tokens Int64,
    output_tokens Int64
  ) ENGINE = Memory`);

  // Trace a1: root invoke_agent(s0) -> chat(s1) -> execute_tool(s2) -> chat(s3) [max_depth=3, 4 spans, 2 llm, 1 tool, no errors]
  // Trace a2: root chat(r0) -> execute_tool(r1, ERROR) [max_depth=1, 2 spans, 1 llm, 1 tool, has_error=true]
  db.exec(`INSERT INTO ${DB}.agent_spans VALUES
    ('2026-10-01 10:00:00', 'a1', 's0', '',   100000000, 'STATUS_CODE_OK',    'invoke_agent', 0,    0),
    ('2026-10-01 10:00:01', 'a1', 's1', 's0', 400000000, 'STATUS_CODE_OK',    'chat',         1000, 200),
    ('2026-10-01 10:00:02', 'a1', 's2', 's1', 250000000, 'STATUS_CODE_OK',    'execute_tool', 0,    0),
    ('2026-10-01 10:00:03', 'a1', 's3', 's2', 500000000, 'STATUS_CODE_OK',    'chat',         1500, 300),
    ('2026-10-01 11:00:00', 'a2', 'r0', '',   300000000, 'STATUS_CODE_OK',    'chat',         500,  100),
    ('2026-10-01 11:00:01', 'a2', 'r1', 'r0', 150000000, 'STATUS_CODE_ERROR', 'execute_tool', 0,    0)`);
});

const otelFrame = () =>
  tableRef(DB, "otel_genai", {
    Timestamp: t.DateTime("UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    Duration: t.Int64,
    StatusCode: t.String,
    SpanAttributes: t.Map(t.String, t.String),
  });

const llmFrame = () =>
  tableRef(DB, "llm_spans", {
    Timestamp: t.DateTime("UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    Duration: t.Int64,
    StatusCode: t.String,
    model: t.String,
    system: t.String,
    operation: t.String,
    prompt_version: t.String,
    input_tokens: t.Int64,
    output_tokens: t.Int64,
    cached_tokens: t.Int64,
    ttft_ms: t.Nullable(t.Float64),
  });

const pricingFrame = () =>
  tableRef(DB, "model_pricing", {
    model: t.String,
    effective_at: t.DateTime("UTC"),
    input_per_1m: t.Float64,
    output_per_1m: t.Float64,
    cache_read_per_1m: t.Float64,
  });

const evalFrame = () =>
  tableRef(DB, "eval_scores", {
    model: t.String,
    prompt_version: t.String,
    score: t.Nullable(t.Float64),
  });

const agentFrame = () =>
  tableRef(DB, "agent_spans", {
    Timestamp: t.DateTime("UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    Duration: t.Int64,
    StatusCode: t.String,
    operation: t.String,
    input_tokens: t.Int64,
    output_tokens: t.Int64,
  });

test("L12 [fixture]: genai.genaiRoles declares eventTime, entityKeys, dimensions, additive tokens/cost with currency, and nonAdditive guards", () => {
  const f = llmFrame().withRoles(
    genaiRoles({
      model: "model",
      system: "system",
      operation: "operation",
      promptVersion: "prompt_version",
      inputTokens: "input_tokens",
      outputTokens: "output_tokens",
      cachedTokens: "cached_tokens",
      ttft: "ttft_ms",
    }),
  );
  const roles = f.roles().roles;
  assert.equal(roles.eventTime, "Timestamp");
  assert.deepEqual(roles.entityKeys, ["TraceId", "SpanId"]);
  assert.equal(roles.uniqueKeys, true);
  assert.ok(dimNames(f).includes("model") && dimNames(f).includes("prompt_version"));
  assert.equal(measureOf(f, "input_tokens")?.kind, "additive");
  assert.equal(measureOf(f, "input_tokens")?.unit, "tokens");
  assert.equal(measureOf(f, "ttft_ms")?.kind, "nonAdditive");

  // Summing nonAdditive ttft_ms must fail with E-ROLE
  assert.throws(
    () => f.groupBy("model").agg((r) => ({ bad: r.ttft_ms.sum() })).sql(),
    (err: unknown) => err instanceof ChdfError && err.code === "E-ROLE",
  );

  // Cost currency metadata preserved
  const withCost = tableRef(DB, "c", {
    ts: t.DateTime("UTC"),
    tid: t.String,
    total_cost: t.Float64,
    tps: t.Float64,
    score: t.Float64,
  }).withRoles(
    genaiRoles({
      time: "ts",
      entity: "tid",
      cost: "total_cost",
      currency: "USD",
      tps: "tps",
      evalScore: "score",
    }),
  );
  assert.equal(measureOf(withCost, "total_cost")?.currency, "USD");
  assert.equal(measureOf(withCost, "tps")?.kind, "nonAdditive");
  assert.equal(measureOf(withCost, "score")?.kind, "nonAdditive");
  assert.equal(genai.genaiRoles, genaiRoles);
});

test("§5.6, L8, L9, L11 [fixture]: genai.withGenAiAttrs extracts typed OTel SpanAttributes with NULL safety and passes through flat tables", () => {
  const extracted = otelFrame()
    .pipe(
      withGenAiAttrs({
        custom: {
          prompt_version: "gen_ai.prompt.version",
          temperature: { key: "gen_ai.request.temperature", type: "float" },
        },
      }),
    )
    .sortBy("SpanId");
  verifySafePlan(extracted);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(extracted, session);
    assert.equal(rows.length, 3);

    assert.equal(rows[0]!["SpanId"], "s1");
    assert.equal(rows[0]!["model"], "claude-sonnet");
    assert.equal(rows[0]!["system"], "anthropic");
    assert.equal(rows[0]!["operation"], "chat");
    assert.equal(rows[0]!["input_tokens"], "1000");
    assert.equal(rows[0]!["output_tokens"], "200");
    assert.equal(rows[0]!["cached_tokens"], "600");
    assert.equal(rows[0]!["finish_reasons"], "end_turn");
    closeTo(rows[0]!["ttft_ms"], 200, 1e-6);
    assert.equal(rows[0]!["prompt_version"], "v1");
    closeTo(rows[0]!["temperature"], 0.25, 1e-6);

    // s2 has empty string output_tokens and absent cached_tokens / ttft / custom -> safe NULLs, zero cast failure!
    assert.equal(rows[1]!["SpanId"], "s2");
    assert.equal(rows[1]!["input_tokens"], "400");
    assert.equal(rows[1]!["output_tokens"], null);
    assert.equal(rows[1]!["cached_tokens"], null);
    assert.equal(rows[1]!["ttft_ms"], null);
    assert.equal(rows[1]!["prompt_version"], null);
    assert.equal(rows[1]!["temperature"], null);

    // s3 has no finish_reasons -> NULL
    assert.equal(rows[2]!["SpanId"], "s3");
    assert.equal(rows[2]!["model"], "gpt-4o");
    assert.equal(rows[2]!["finish_reasons"], null);
    closeTo(rows[2]!["temperature"], 0.7, 1e-6);
  }

  // Partial flat table materializes missing default columns as typed NULLs; complete 8-col flat table passes through with zero extra SQL (#810)
  const partialFlat = llmFrame().pipe(withGenAiAttrs());
  assert.ok(partialFlat.sql().sql.includes("finish_reasons"), "partial flat table materializes missing finish_reasons");
  const fullFlatBase = llmFrame().assign(() => ({ finish_reasons: lit(null, t.Nullable(t.String)) }));
  const fullFlat = fullFlatBase.pipe(withGenAiAttrs());
  assert.equal(planHash(fullFlat.toIR()), planHash(fullFlatBase.toIR()), "complete flat LLM table should pass through with zero extra SQL");
  assert.equal(genai.withGenAiAttrs, withGenAiAttrs);
});

test("§5.6, L9, L11, L12 [fixture]: genai.tokenUsage computes calls, token totals, cache_hit_rate, averages, error_rate, and role-safe rollup", () => {
  const usage = llmFrame().pipe(tokenUsage());
  verifySafePlan(usage);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(usage, session);
    assert.equal(rows.length, 3);
    const byModel = new Map(rows.map((r) => [r["model"]!, r]));

    // claude-sonnet: 3 calls (1 error), in=25000, out=4000, cached=12000, total=29000
    const cs = byModel.get("claude-sonnet")!;
    assert.equal(cs["calls"], "3");
    closeTo(cs["input_tokens"], 25000);
    closeTo(cs["output_tokens"], 4000);
    closeTo(cs["cached_tokens"], 12000);
    closeTo(cs["total_tokens"], 29000);
    closeTo(cs["cache_hit_rate"], 12000 / 25000);
    closeTo(cs["avg_input_tokens"], 25000 / 3);
    closeTo(cs["avg_output_tokens"], 4000 / 3);
    closeTo(cs["error_rate"], 1 / 3);

    // gpt-4o: 1 call, in=8000, out=1000, cached=4000, cache_hit_rate=0.5, error_rate=0
    const gpt = byModel.get("gpt-4o")!;
    assert.equal(gpt["calls"], "1");
    closeTo(gpt["cache_hit_rate"], 0.5);
    closeTo(gpt["error_rate"], 0);
  }

  // Composes directly after withGenAiAttrs on raw OTel table + time bucketing
  const fromOtel = otelFrame().pipe(withGenAiAttrs()).pipe(tokenUsage({ every: "1h", by: "system" }));
  verifySafePlan(fromOtel);
  const otelRows = db.run(fromOtel);
  assert.equal(otelRows.length, 2);

  // Roles: cache_hit_rate is ratio (rollup recomputes sum(cached)/sum(input)), error_rate is nonAdditive
  assert.equal(measureOf(usage, "cache_hit_rate")?.kind, "ratio");
  assert.equal(measureOf(usage, "error_rate")?.kind, "nonAdditive");
  const rolled = usage.pipe(rollup({ by: [], columns: ["calls", "input_tokens", "cached_tokens", "cache_hit_rate"] }));
  const rollRows = db.run(rolled);
  closeTo(rollRows[0]!["cache_hit_rate"], 16000 / 34000);
  assert.throws(
    () => usage.pipe(rollup({ by: [], columns: ["error_rate"] })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-ROLE",
  );
});

test("§5.6, L9, L11, L12 [fixture]: genai.costAttribution uses causal backward asofJoin (checkCausal().ok === true) with exact versioned pricing", () => {
  const perSpan = costAttribution(llmFrame(), pricingFrame(), { currency: "USD" }).sortBy("SpanId");
  verifySafePlan(perSpan);
  const cert = perSpan.checkCausal();
  assert.equal(cert.ok, true, `costAttribution must be causal: ${JSON.stringify(cert.violations)}`);
  assert.equal(measureOf(perSpan, "total_cost")?.currency, "USD");
  assert.equal(measureOf(perSpan, "cache_savings")?.currency, "USD");

  for (const session of RUN_SESSIONS) {
    const rows = db.run(perSpan, session);
    assert.equal(rows.length, 5);
    const bySpan = new Map(rows.map((r) => [r["SpanId"]!, r]));

    // sp1 (2026-10-01 -> Sep 1 price: in=3, out=15, cache=0.3):
    // uncached=4000 -> 4000*3/1e6 = 0.012; out=2000*15/1e6 = 0.030; cache=6000*0.3/1e6 = 0.0018; total=0.0438; savings=6000*(3-0.3)/1e6=0.0162
    const sp1 = bySpan.get("sp1")!;
    closeTo(sp1["input_cost"], 0.012, 1e-9);
    closeTo(sp1["output_cost"], 0.03, 1e-9);
    closeTo(sp1["cache_cost"], 0.0018, 1e-9);
    closeTo(sp1["total_cost"], 0.0438, 1e-9);
    closeTo(sp1["cache_savings"], 0.0162, 1e-9);

    // sp3 (2026-10-15 -> Oct 10 price: in=2, out=10, cache=0.2; NEVER leaks Nov 1 price!):
    // uncached=4000*2/1e6=0.008; out=2000*10/1e6=0.020; cache=6000*0.2/1e6=0.0012; total=0.0292; savings=6000*(2-0.2)/1e6=0.0108
    const sp3 = bySpan.get("sp3")!;
    closeTo(sp3["input_cost"], 0.008, 1e-9);
    closeTo(sp3["output_cost"], 0.02, 1e-9);
    closeTo(sp3["cache_cost"], 0.0012, 1e-9);
    closeTo(sp3["total_cost"], 0.0292, 1e-9);
    closeTo(sp3["cache_savings"], 0.0108, 1e-9);

    // sp5 (unknown-model -> unmatched in left join -> NULL costs)
    const sp5 = bySpan.get("sp5")!;
    assert.equal(sp5["total_cost"], null);
    assert.equal(sp5["cache_savings"], null);
  }

  // Summarized mode (how: "inner")
  const summarized = costAttribution(llmFrame(), pricingFrame(), {
    how: "inner",
    currency: "USD",
    summarize: true,
    by: ["model"],
  });
  verifySafePlan(summarized);
  assert.equal(summarized.checkCausal().ok, true);
  assert.equal(measureOf(summarized, "cost_per_call")?.kind, "nonAdditive");
  assert.equal(measureOf(summarized, "total_cost")?.currency, "USD");
  const sumRows = db.run(summarized);
  assert.equal(sumRows.length, 2);
  // claude-sonnet total_cost = 0.0438 + (5000*3/1e6=0.015) + 0.0292 = 0.088
  assert.equal(sumRows[0]!["model"], "claude-sonnet");
  closeTo(sumRows[0]!["total_cost"], 0.088, 1e-9);
  closeTo(sumRows[0]!["cost_per_call"], 0.088 / 3, 1e-9);
  assert.equal(genai.costAttribution, costAttribution);
});

test("§5.6, L9, L11, L12 [fixture]: genai.latencyMetrics computes duration/TTFT quantiles and zero-guarded tokens_per_sec with nonAdditive roles", () => {
  const lat = llmFrame().pipe(latencyMetrics({ by: ["model"] }));
  verifySafePlan(lat);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(lat, session);
    const byModel = new Map(rows.map((r) => [r["model"]!, r]));

    // claude-sonnet: durations [1000, 1500, 2000] ms; ttft [200, 300, 400] ms
    // decode_sec = (1000-200)/1000 + (2000-400)/1000 + (1500-300)/1000 = 0.8 + 1.6 + 1.2 = 3.6 s
    // output_tokens = 2000 + 0 + 2000 = 4000 -> tokens_per_sec = 4000 / 3.6
    const cs = byModel.get("claude-sonnet")!;
    assert.equal(cs["calls"], "3");
    closeTo(cs["duration_p50_ms"], 1500, 1e-6);
    closeTo(cs["ttft_p50_ms"], 300, 1e-6);
    closeTo(cs["tokens_per_sec"], 4000 / 3.6, 1e-6);

    // gpt-4o: duration=1000ms, ttft=NULL -> fallback decode_sec=1.0s, out=1000 -> tps=1000
    const gpt = byModel.get("gpt-4o")!;
    closeTo(gpt["duration_p50_ms"], 1000, 1e-6);
    closeTo(gpt["tokens_per_sec"], 1000, 1e-6);
  }

  for (const m of ["duration_p50_ms", "duration_p95_ms", "duration_p99_ms", "ttft_p50_ms", "ttft_p95_ms", "tokens_per_sec"]) {
    assert.equal(measureOf(lat, m)?.kind, "nonAdditive", `${m} must be nonAdditive`);
  }
  assert.throws(
    () => lat.pipe(rollup({ by: [], columns: ["tokens_per_sec"] })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-ROLE",
  );
  assert.equal(genai.latencyMetrics, latencyMetrics);
});

test("§5.6, L9, L11, L12 [fixture]: genai.evalSummary computes exact score statistics and blocks unsafe rollup re-averaging", () => {
  const ev = evalFrame().pipe(evalSummary({ passThreshold: 0.6, by: ["model", "prompt_version"] }));
  verifySafePlan(ev);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(ev, session);
    assert.equal(rows.length, 2);

    // claude-sonnet v1: non-null scores [0.2, 0.6, 0.8, 1.0] -> count=4, pass(>=0.6)=3/4=0.75, mean=0.65, p50=0.7
    assert.equal(rows[0]!["model"], "claude-sonnet");
    assert.equal(rows[0]!["eval_count"], "4");
    closeTo(rows[0]!["mean_score"], 0.65, 1e-6);
    closeTo(rows[0]!["pass_rate"], 0.75, 1e-6);
    closeTo(rows[0]!["p50_score"], 0.7, 1e-6);
    assert.ok(num(rows[0]!["std_score"]) > 0.3 && num(rows[0]!["std_score"]) < 0.4);

    // gpt-4o v2: [0.4, 0.4, 0.9] -> count=3, pass(>=0.6)=1/3
    assert.equal(rows[1]!["model"], "gpt-4o");
    assert.equal(rows[1]!["eval_count"], "3");
    closeTo(rows[1]!["pass_rate"], 1 / 3, 1e-6);
  }

  for (const m of ["mean_score", "pass_rate", "p10_score", "p50_score", "p90_score", "std_score"] as const) {
    assert.equal(measureOf(ev, m)?.kind, "nonAdditive", `${m} must be nonAdditive`);
    assert.throws(
      () => ev.pipe(rollup({ by: ["model"], columns: [m] })),
      (err: unknown) => err instanceof ChdfError && err.code === "E-ROLE",
      `rollup() must refuse re-averaging ${m}`,
    );
  }
  assert.equal(genai.evalSummary, evalSummary);
});

test("§5.6, L9, L11, L12 [fixture]: genai.agentTraceTree aggregates multi-step agent/tool traces with exact max_depth and root_operation", () => {
  const tree = agentFrame().pipe(agentTraceTree());
  verifySafePlan(tree);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(tree, session);
    assert.equal(rows.length, 2);

    // a1: 4 spans, 2 llm, 1 tool, max_depth=3, root_operation='invoke_agent', tokens=3000, duration=1250ms, has_error=false
    assert.equal(rows[0]!["TraceId"], "a1");
    assert.equal(rows[0]!["span_count"], "4");
    assert.equal(rows[0]!["llm_calls"], "2");
    assert.equal(rows[0]!["tool_calls"], "1");
    assert.equal(rows[0]!["max_depth"], "3");
    assert.equal(rows[0]!["root_operation"], "invoke_agent");
    closeTo(rows[0]!["total_tokens"], 3000);
    closeTo(rows[0]!["total_duration_ms"], 1250);
    assert.equal(boolVal(rows[0]!["has_error"]), false);

    // a2: 2 spans, 1 llm, 1 tool, max_depth=1, root_operation='chat', tokens=600, duration=450ms, has_error=true
    assert.equal(rows[1]!["TraceId"], "a2");
    assert.equal(rows[1]!["span_count"], "2");
    assert.equal(rows[1]!["llm_calls"], "1");
    assert.equal(rows[1]!["tool_calls"], "1");
    assert.equal(rows[1]!["max_depth"], "1");
    assert.equal(rows[1]!["root_operation"], "chat");
    closeTo(rows[1]!["total_tokens"], 600);
    closeTo(rows[1]!["total_duration_ms"], 450);
    assert.equal(boolVal(rows[1]!["has_error"]), true);
  }
  assert.equal(genai.agentTraceTree, agentTraceTree);
});

test("§5.6, L1 [fixture]: packs/genai enforces strict takes() allowlists, frame/column validation, LocalFrame guards, and zero raw TypeErrors on fuzz inputs", () => {
  const local = toLocal(fromRows([{ model: "m", input_tokens: 1, output_tokens: 1, score: 0.8 }]));
  const badValues: readonly unknown[] = [null, undefined, 42, "str", true, [], {}];

  // Unknown option keys rejected with E-TYPE
  const unknownKeyCalls: readonly (() => unknown)[] = [
    () => genaiRoles({ bogus: 1 } as never),
    () => withGenAiAttrs({ bogus: 1 } as never),
    () => tokenUsage({ bogus: 1 } as never),
    () => costAttribution(llmFrame(), pricingFrame(), { bogus: 1 } as never),
    () => latencyMetrics({ bogus: 1 } as never),
    () => evalSummary({ bogus: 1 } as never),
    () => agentTraceTree({ bogus: 1 } as never),
  ];
  for (const fn of unknownKeyCalls) {
    assert.throws(fn, (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE");
  }

  // Non-Frame inputs rejected with E-TYPE (zero raw TypeErrors, decision 0190)
  const frameFns = [
    withGenAiAttrs(),
    tokenUsage(),
    costAttribution(pricingFrame()),
    costAttribution(pricingFrame(), {}),
    latencyMetrics(),
    evalSummary(),
    agentTraceTree(),
  ];
  for (const fn of frameFns) {
    for (const bad of badValues) {
      assert.throws(
        () => (fn as (f: unknown) => unknown)(bad),
        (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
      );
    }
  }
  for (const bad of badValues) {
    assert.throws(
      () => costAttribution(bad as never, pricingFrame()),
      (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
    );
    if (bad !== undefined && !(typeof bad === "object" && bad !== null && !Array.isArray(bad))) {
      assert.throws(
        () => costAttribution(llmFrame(), bad as never),
        (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
      );
    }
    assert.throws(
      () => costAttribution(llmFrame(), bad as never, {}),
      (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
    );
  }

  // LocalFrame is supported across tokenUsage / costAttribution / latencyMetrics / evalSummary / agentTraceTree
  const evalLocal = (evalSummary() as unknown as (f: unknown) => { collect(): { readonly numRows: number } })(local);
  assert.equal(evalLocal.collect().numRows, 1);

  // Missing / non-numeric columns rejected cleanly with E-NAME / E-TYPE
  assert.throws(
    () => llmFrame().pipe(tokenUsage({ inputTokens: "missing_col" })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-NAME",
  );
  assert.throws(
    () => llmFrame().pipe(tokenUsage({ inputTokens: "model" })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
  assert.throws(
    () => llmFrame().pipe(withGenAiAttrs({ attrs: "model" })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
  assert.throws(
    () => evalSummary({ passThreshold: Number.NaN }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
  assert.throws(
    () => withGenAiAttrs({ prefix: 123 as never }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
});

test("§5.6, L8, L9, L11 [fixture]: H3 P0-8 genai.withGenAiAttrs safely parses malformed, spaced, float-int, and overflowing SpanAttributes without crashing ClickHouse", () => {
  db.exec(`CREATE TABLE ${DB}.otel_dirty (
    SpanId String,
    SpanAttributes Map(String, String)
  ) ENGINE = Memory`);

  db.exec(`INSERT INTO ${DB}.otel_dirty VALUES
    ('01_missing', {}),
    ('02_empty',   {'gen_ai.usage.input_tokens': '',       'gen_ai.server.time_to_first_token': ''}),
    ('03_int',     {'gen_ai.usage.input_tokens': '42',     'gen_ai.server.time_to_first_token': '42'}),
    ('04_spaced',  {'gen_ai.usage.input_tokens': ' 42 ',   'gen_ai.server.time_to_first_token': ' 42 '}),
    ('05_fltint',  {'gen_ai.usage.input_tokens': '100.0',  'gen_ai.server.time_to_first_token': '100.0'}),
    ('06_fltfrac', {'gen_ai.usage.input_tokens': '100.5',  'gen_ai.server.time_to_first_token': '100.5'}),
    ('07_na',      {'gen_ai.usage.input_tokens': 'N/A',    'gen_ai.server.time_to_first_token': 'N/A'}),
    ('08_nan',     {'gen_ai.usage.input_tokens': 'NaN',    'gen_ai.server.time_to_first_token': 'NaN'}),
    ('09_inf',     {'gen_ai.usage.input_tokens': 'Inf',    'gen_ai.server.time_to_first_token': 'Inf'}),
    ('10_huge',    {'gen_ai.usage.input_tokens': '1e30',   'gen_ai.server.time_to_first_token': '1e30'}),
    ('11_neg',     {'gen_ai.usage.input_tokens': '-5',     'gen_ai.server.time_to_first_token': '-5'}),
    ('12_bool',    {'gen_ai.usage.input_tokens': 'true',   'gen_ai.server.time_to_first_token': 'false'}),
    ('13_inject',  {'gen_ai.usage.input_tokens': '1,"v":9','gen_ai.server.time_to_first_token': '"42"'})`);

  const dirty = tableRef(DB, "otel_dirty", {
    SpanId: t.String,
    SpanAttributes: t.Map(t.String, t.String),
  })
    .pipe(withGenAiAttrs())
    .sortBy("SpanId");

  verifySafePlan(dirty);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(dirty, session);
    const byId = new Map(rows.map((r) => [r["SpanId"]!, r]));
    assert.equal(byId.get("01_missing")!["input_tokens"], null);
    assert.equal(byId.get("01_missing")!["ttft_ms"], null);
    assert.equal(byId.get("02_empty")!["input_tokens"], null);
    assert.equal(byId.get("02_empty")!["ttft_ms"], null);
    assert.equal(byId.get("03_int")!["input_tokens"], "42");
    closeTo(byId.get("03_int")!["ttft_ms"], 42);
    assert.equal(byId.get("04_spaced")!["input_tokens"], "42");
    closeTo(byId.get("04_spaced")!["ttft_ms"], 42);
    assert.equal(byId.get("05_fltint")!["input_tokens"], "100");
    closeTo(byId.get("05_fltint")!["ttft_ms"], 100);
    assert.equal(byId.get("06_fltfrac")!["input_tokens"], "100");
    closeTo(byId.get("06_fltfrac")!["ttft_ms"], 100.5);
    assert.equal(byId.get("07_na")!["input_tokens"], null);
    assert.equal(byId.get("07_na")!["ttft_ms"], null);
    assert.equal(byId.get("08_nan")!["input_tokens"], null);
    assert.equal(byId.get("08_nan")!["ttft_ms"], null);
    assert.equal(byId.get("09_inf")!["input_tokens"], null);
    assert.equal(byId.get("09_inf")!["ttft_ms"], null);
    assert.equal(byId.get("10_huge")!["input_tokens"], null);
    closeTo(byId.get("10_huge")!["ttft_ms"], 1e30, 1e-6);
    assert.equal(byId.get("11_neg")!["input_tokens"], "-5");
    closeTo(byId.get("11_neg")!["ttft_ms"], -5);
    assert.equal(byId.get("12_bool")!["input_tokens"], null);
    assert.equal(byId.get("12_bool")!["ttft_ms"], null);
    assert.equal(byId.get("13_inject")!["input_tokens"], null);
    assert.equal(byId.get("13_inject")!["ttft_ms"], null);
  }
});

test("§5.6, L9, L11, L12 [fixture]: H3 P1 genai.costAttribution emits NULL costs for unmatched models, auto-includes currencyColumn in summarize, and defaults NULL/missing cache rate to input rate", () => {
  // 1. summarize: true with how: "left" -> unknown-model has priced_calls == 0 -> NULL costs (NOT 0.00!)
  const leftSum = costAttribution(llmFrame(), pricingFrame(), {
    how: "left",
    summarize: true,
    by: ["model"],
  });
  verifySafePlan(leftSum);
  assert.equal(leftSum.checkCausal().ok, true);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(leftSum, session);
    const byModel = new Map(rows.map((r) => [r["model"]!, r]));
    const unk = byModel.get("unknown-model")!;
    assert.equal(unk["calls"], "1");
    assert.equal(unk["input_cost"], null);
    assert.equal(unk["output_cost"], null);
    assert.equal(unk["cache_cost"], null);
    assert.equal(unk["total_cost"], null);
    assert.equal(unk["cache_savings"], null);
    assert.equal(unk["cost_per_call"], null);
  }

  // 2. currencyColumn + summarize: true (auto-included in byCols) + partially priced model + NULL cache_read_per_1m
  db.exec(`CREATE TABLE ${DB}.llm_curr_spans (
    Timestamp DateTime('UTC'),
    model String,
    currency String,
    input_tokens Int64,
    output_tokens Int64,
    cached_tokens Int64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.llm_curr_spans VALUES
    ('2026-08-01 00:00:00', 'm1', 'USD', 1000000, 0, 500000),
    ('2026-10-01 00:00:00', 'm1', 'USD', 1000000, 0, 500000),
    ('2026-10-01 00:00:00', 'm2', 'EUR', 1000000, 0, 500000)`);

  db.exec(`CREATE TABLE ${DB}.pricing_null_cache (
    model String,
    effective_at DateTime('UTC'),
    input_per_1m Float64,
    output_per_1m Float64,
    cache_read_per_1m Nullable(Float64)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.pricing_null_cache VALUES
    ('m1', '2026-09-01 00:00:00', 4.0, 12.0, NULL)`);

  const currSpans = tableRef(DB, "llm_curr_spans", {
    Timestamp: t.DateTime("UTC"),
    model: t.String,
    currency: t.String,
    input_tokens: t.Int64,
    output_tokens: t.Int64,
    cached_tokens: t.Int64,
  });
  const nullCachePricing = tableRef(DB, "pricing_null_cache", {
    model: t.String,
    effective_at: t.DateTime("UTC"),
    input_per_1m: t.Float64,
    output_per_1m: t.Float64,
    cache_read_per_1m: t.Nullable(t.Float64),
  });

  // Note: by: ["model"] omits "currency", yet currencyColumn: "currency" auto-includes it!
  const withCurr = costAttribution(currSpans, nullCachePricing, {
    summarize: true,
    by: ["model"],
    currencyColumn: "currency",
  });
  verifySafePlan(withCurr);
  assert.equal(measureOf(withCurr, "total_cost")?.kind, "additive");

  for (const session of RUN_SESSIONS) {
    const rows = db.run(withCurr, session);
    const byModel = new Map(rows.map((r) => [r["model"]!, r]));
    // m1 has 2 calls: Aug 1 is before Sep 1 pricing (unpriced), Oct 1 is priced at in=4.0 with NULL cache rate -> cache rate = 4.0!
    // Uncached 500k * 4/1e6 = 2.0; cached 500k * 4/1e6 = 2.0; total = 4.0; savings = 0.0; cost_per_call = 4.0 / 1 priced call = 4.0!
    const m1 = byModel.get("m1")!;
    assert.equal(m1["currency"], "USD");
    assert.equal(m1["calls"], "2");
    closeTo(m1["input_cost"], 2.0, 1e-9);
    closeTo(m1["cache_cost"], 2.0, 1e-9);
    closeTo(m1["total_cost"], 4.0, 1e-9);
    closeTo(m1["cache_savings"], 0.0, 1e-9);
    closeTo(m1["cost_per_call"], 4.0, 1e-9);

    // m2 has 0 priced calls -> NULL costs!
    const m2 = byModel.get("m2")!;
    assert.equal(m2["currency"], "EUR");
    assert.equal(m2["total_cost"], null);
    assert.equal(m2["cost_per_call"], null);
  }

  // 3. Pricing table with NO cache_read_per_1m column at all -> defaults to inRate (0% discount, NOT free tokens!)
  const noCachePricing = nullCachePricing.drop("cache_read_per_1m");
  const perSpanNoCache = costAttribution(currSpans, noCachePricing).filter((r) => r["model"]!.eq("m1")).sortBy("Timestamp");
  const ncRows = db.run(perSpanNoCache);
  assert.equal(ncRows[0]!["total_cost"], null);
  closeTo(ncRows[1]!["cache_cost"], 2.0, 1e-9);
  closeTo(ncRows[1]!["total_cost"], 4.0, 1e-9);
  closeTo(ncRows[1]!["cache_savings"], 0.0, 1e-9);
});

test("§5.6, L9, L11 [fixture]: H3 P1 genai.latencyMetrics guards negative TTFT and excludes ttft >= duration spans from output_tokens throughput", () => {
  db.exec(`CREATE TABLE ${DB}.lat_edge (
    model String,
    Duration Int64,
    output_tokens Int64,
    ttft_ms Nullable(Float64)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.lat_edge VALUES
    ('m1', 1000000000, 800,   200.0),
    ('m1',  500000000, 5000,  600.0),
    ('m1', 1000000000, 3000, -500.0),
    ('m2',  500000000, 1000,  500.0)`);

  const latEdge = tableRef(DB, "lat_edge", {
    model: t.String,
    Duration: t.Int64,
    output_tokens: t.Int64,
    ttft_ms: t.Nullable(t.Float64),
  }).pipe(latencyMetrics({ by: ["model"] }));
  verifySafePlan(latEdge);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(latEdge, session);
    const byModel = new Map(rows.map((r) => [r["model"]!, r]));
    // m1: only the first span has valid 0 <= ttft < duration (decode = 0.8s, out = 800) -> tps = 1000!
    // Spans with ttft=600ms >= duration=500ms (out=5000) and ttft=-500ms < 0 (out=3000) MUST NOT inflate tps!
    closeTo(byModel.get("m1")!["tokens_per_sec"], 1000.0, 1e-6);
    // m2: only span has ttft == duration -> decode = 0 -> zero-guarded tps = 0
    closeTo(byModel.get("m2")!["tokens_per_sec"], 0.0, 1e-6);
  }
});

test("§5.6, L8, L9, L11, L12 [fixture]: genai supports Anthropic disjoint cacheSemantics, cacheWriteTokens/cacheWritePer1m, Error status, and latency quantiles/approx", () => {
  db.exec(`CREATE TABLE ${DB}.anth_spans (
    ts DateTime64(3, 'UTC'),
    trace_id String,
    span_id String,
    parent_id String,
    model String,
    operation String,
    Duration Int64,
    ttft_ms Float64,
    input_tokens Int64,
    output_tokens Int64,
    cached_tokens Int64,
    cache_write_tokens Int64,
    StatusCode String
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.anth_spans VALUES
    ('2026-10-05 12:00:00.000', 'at1', 'as1', '',    'claude-sonnet-4', 'chat', 1000000000, 100.0, 1000, 500, 2000, 1000, 'STATUS_CODE_OK'),
    ('2026-10-05 12:01:00.000', 'at2', 'as2', '',    'claude-sonnet-4', 'chat', 2000000000, 250.0,  500, 200,    0,    0, 'Error'),
    ('2026-10-05 12:01:05.000', 'at2', 'as3', 'as2', 'claude-sonnet-4', 'tool',  300000000,   0.0,    0,   0,    0,    0, 'STATUS_CODE_ERROR')`);

  db.exec(`CREATE TABLE ${DB}.anth_pricing (
    model String,
    effective_at DateTime64(3, 'UTC'),
    input_per_1m Float64,
    output_per_1m Float64,
    cache_read_per_1m Float64,
    cache_write_per_1m Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.anth_pricing VALUES
    ('claude-sonnet-4', '2026-10-01 00:00:00.000', 3.0, 15.0, 0.30, 3.75)`);

  const anthSpans = tableRef(DB, "anth_spans", {
    ts: t.DateTime64(3, "UTC"),
    trace_id: t.String,
    span_id: t.String,
    parent_id: t.String,
    model: t.String,
    operation: t.String,
    Duration: t.Int64,
    ttft_ms: t.Float64,
    input_tokens: t.Int64,
    output_tokens: t.Int64,
    cached_tokens: t.Int64,
    cache_write_tokens: t.Int64,
    StatusCode: t.String,
  }).withRoles(genaiRoles({ time: "ts", traceId: "trace_id", spanId: "span_id" }));

  const anthPricing = tableRef(DB, "anth_pricing", {
    model: t.String,
    effective_at: t.DateTime64(3, "UTC"),
    input_per_1m: t.Float64,
    output_per_1m: t.Float64,
    cache_read_per_1m: t.Float64,
    cache_write_per_1m: t.Float64,
  });

  // 1. Disjoint cacheSemantics: uncached input = 1000 (NOT clamped to 0!), write = 1000 * 3.75/1e6, read = 2000 * 0.30/1e6
  const qDisjoint = costAttribution(anthSpans, anthPricing, { cacheSemantics: "disjoint", how: "inner" })
    .filter((r) => r["span_id"]!.eq("as1"));
  assert.equal(qDisjoint.checkCausal().ok, true);
  verifySafePlan(qDisjoint);
  const dRows = db.run(qDisjoint);
  closeTo(dRows[0]!["input_cost"], 0.003, 1e-9);
  closeTo(dRows[0]!["output_cost"], 0.0075, 1e-9);
  closeTo(dRows[0]!["cache_cost"], 0.0006 + 0.00375, 1e-9);
  closeTo(dRows[0]!["total_cost"], 0.003 + 0.0075 + 0.00435, 1e-9);

  // Also test literal numeric cacheWritePer1m when pricing lacks cache_write_per_1m
  const noWritePricing = anthPricing.drop("cache_write_per_1m");
  const litWriteRows = db.run(
    costAttribution(anthSpans, noWritePricing, { cacheSemantics: "disjoint", cacheWritePer1m: 3.75, summarize: true }),
  );
  // Sum across spans: in=(1000+500)*3/1e6=0.0045, out=(500+200)*15/1e6=0.0105, cache=0.00435
  closeTo(litWriteRows[0]!["input_cost"], 0.0045, 1e-9);
  closeTo(litWriteRows[0]!["cache_cost"], 0.00435, 1e-9);
  assert.equal(litWriteRows[0]!["cache_write_tokens"], "1000");

  // 2. tokenUsage & agentTraceTree match both "Error" and "STATUS_CODE_ERROR" + role-defaulted traceId/spanId/ts
  const tokRows = db.run(anthSpans.pipe(tokenUsage()));
  // 3 spans, 2 errors ('Error' and 'STATUS_CODE_ERROR') -> error_rate = 2/3
  closeTo(tokRows[0]!["error_rate"], 2 / 3, 1e-9);

  const treeRows = db.run(anthSpans.pipe(agentTraceTree({ parentSpanId: "parent_id" })).sortBy("trace_id"));
  assert.equal(treeRows.length, 2);
  assert.equal(boolVal(treeRows[0]!["has_error"]), false);
  assert.equal(boolVal(treeRows[1]!["has_error"]), true);

  // 3. latencyMetrics custom quantiles + approx
  const qLat = anthSpans.pipe(latencyMetrics({ quantiles: [0.5, 0.99], approx: true }));
  const compiledLat = qLat.sql().sql;
  assert.match(compiledLat, /quantileOrNull\(/);
  assert.doesNotMatch(compiledLat, /quantileExactOrNull\(/);
  verifySafePlan(qLat);
  const latRows = db.run(qLat);
  assert.ok("duration_p50_ms" in latRows[0]! && "duration_p99_ms" in latRows[0]!);
  assert.ok("ttft_p50_ms" in latRows[0]! && "ttft_p99_ms" in latRows[0]!);
});

test("§5.6, L9, L11, L12 [fixture]: genai spans with genaiRoles compose into analytics.sessionize and analytics.abTest without restating timestamp or entity columns", () => {
  db.exec(`CREATE TABLE ${DB}.genai_eval_conv (
    created_at DateTime('UTC'),
    end_user String,
    prompt_arm String,
    eval_score Float64
  ) ENGINE = Memory`);
  // Two sessions per user (gap=30m), comparing control vs treatment eval_score
  db.exec(`INSERT INTO ${DB}.genai_eval_conv VALUES
    ('2026-10-05 10:00:00', 'u1', 'baseline', 0.40),
    ('2026-10-05 10:05:00', 'u1', 'baseline', 0.42),
    ('2026-10-05 12:00:00', 'u2', 'baseline', 0.38),
    ('2026-10-05 12:05:00', 'u2', 'baseline', 0.40),
    ('2026-10-05 10:00:00', 'u3', 'prompt_v2', 0.88),
    ('2026-10-05 10:05:00', 'u3', 'prompt_v2', 0.90),
    ('2026-10-05 12:00:00', 'u4', 'prompt_v2', 0.86),
    ('2026-10-05 12:05:00', 'u4', 'prompt_v2', 0.92)`);

  const convTbl = tableRef(DB, "genai_eval_conv", {
    created_at: t.DateTime("UTC"),
    end_user: t.String,
    prompt_arm: t.String,
    eval_score: t.Float64,
  }).withRoles(genaiRoles({ time: "created_at", entity: "end_user", evalScore: "eval_score" }));

  // Omit time and entity in analytics.sessionize -> resolved automatically from genaiRoles!
  const qCross = convTbl
    .pipe(sessionize({ gap: "30m" }))
    .pipe(abTest({ variant: "prompt_arm", control: "baseline", metric: "eval_score" }));
  verifySafePlan(qCross);

  for (const session of RUN_SESSIONS) {
    const abRows = db.run(qCross, session);
    const v2 = abRows.find((r) => r["prompt_arm"] === "prompt_v2")!;
    closeTo(v2["control_mean"], 0.40, 1e-9);
    closeTo(v2["mean"], 0.89, 1e-9);
    closeTo(v2["lift"], 0.49, 1e-9);
    assert.equal(boolVal(v2["significant"]), true);
  }

  // Also check summarized sessionize uses created_at + end_user automatically
  const sessSum = db.run(convTbl.pipe(sessionize({ gap: "30m", summarize: true })));
  assert.equal(sessSum.length, 4);
  assert.equal(sessSum[0]!["end_user"], "u1");
  assert.equal(sessSum[0]!["event_count"], "2");

  // And evalSummary works cleanly on a frame tagged with genaiRoles({ evalScore })
  const evRows = db.run(convTbl.pipe(evalSummary({ score: "eval_score", by: ["prompt_arm"] })));
  assert.equal(evRows.length, 2);
  closeTo(evRows.find((r) => r["prompt_arm"] === "prompt_v2")!["mean_score"], 0.89, 1e-9);
});

test("§5.6 [fixture]: packs/genai static output schemas preserve custom attrs, quantiles, cache_write_tokens, and enforce compile-time E-NAME (#459)", () => {
  type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
  type SchemaOf<F> = F extends Frame<infer S> ? S : never;
  const assertType = <_T extends true>(): void => {};

  const rawSpans = tableRef(DB, "genai_static_raw", {
    Timestamp: t.DateTime64(9, "UTC"),
    SpanAttributes: t.Map(t.String, t.String),
  });
  const flatSpans = tableRef(DB, "genai_static_flat", {
    Timestamp: t.DateTime64(9, "UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    Duration: t.Int64,
    model: t.String,
    operation: t.String,
    user: t.String,
    input_tokens: t.UInt64,
    output_tokens: t.UInt64,
    cached_tokens: t.UInt64,
    cache_write_tokens: t.UInt64,
    ttft_ms: t.Float64,
    StatusCode: t.String,
    curr: t.String,
  });
  const pricingTbl = tableRef(DB, "genai_static_pricing", {
    model: t.String,
    effective_at: t.DateTime("UTC"),
    input_per_1m: t.Float64,
    output_per_1m: t.Float64,
  });
  const evalTbl = tableRef(DB, "genai_static_eval", {
    model: t.String,
    score: t.Float64,
  });

  const attrF = rawSpans.pipe(
    withGenAiAttrs({
      custom: { prompt_ver: "gen_ai.prompt.version", temp: { key: "gen_ai.request.temperature", type: "float" } },
    }),
  );
  type AttrS = SchemaOf<typeof attrF>;
  assertType<Exact<AttrS["Timestamp"], ColType<TTime, false>>>();
  assertType<Exact<AttrS["model"], ColType<TStr, true>>>();
  assertType<Exact<AttrS["prompt_ver"], ColType<TStr, true>>>();
  assertType<Exact<AttrS["temp"], ColType<TFloat, true>>>();
  // @ts-expect-error unrequested custom attr does not exist
  const _badAttr = (): unknown => attrF.c.missing_attr;
  assert.equal(typeof _badAttr, "function");

  const tokF = flatSpans.pipe(tokenUsage({ every: "1h", bucketAs: "hr", by: "user" }));
  type TokS = SchemaOf<typeof tokF>;
  assertType<Exact<TokS["hr"], ColType<TTime, false>>>();
  assertType<Exact<TokS["model"], ColType<TStr, false>>>();
  assertType<Exact<TokS["user"], ColType<TStr, false>>>();
  assertType<Exact<TokS["cache_hit_rate"], ColType<TFloat, false>>>();

  const costF = costAttribution(flatSpans, pricingTbl, { summarize: true, by: ["model"], currencyColumn: "curr" });
  type CostS = SchemaOf<typeof costF>;
  assertType<Exact<CostS["model"], ColType<TStr, false>>>();
  assertType<Exact<CostS["curr"], ColType<TStr, false>>>();
  assertType<Exact<CostS["cache_write_tokens"], ColType<TFloat, false>>>();
  assertType<Exact<CostS["cost_per_call"], ColType<TFloat, true>>>();

  const latF = flatSpans.pipe(latencyMetrics({ every: "5m", quantiles: [0.5, 0.99] }));
  type LatS = SchemaOf<typeof latF>;
  assertType<Exact<LatS["bucket"], ColType<TTime, false>>>();
  assertType<Exact<LatS["duration_p50_ms"], ColType<TFloat, true>>>();
  assertType<Exact<LatS["duration_p99_ms"], ColType<TFloat, true>>>();
  assertType<Exact<LatS["ttft_p99_ms"], ColType<TFloat, true>>>();
  assertType<Exact<LatS["tokens_per_sec"], ColType<TFloat, false>>>();
  // @ts-expect-error duration_p95_ms was excluded by quantiles: [0.5, 0.99]
  const _badLat = (): unknown => latF.c.duration_p95_ms;
  assert.equal(typeof _badLat, "function");

  const evalF = evalTbl.pipe(evalSummary({ by: ["model"] }));
  type EvalS = SchemaOf<typeof evalF>;
  assertType<Exact<EvalS["eval_count"], CountCol>>();
  assertType<Exact<EvalS["mean_score"], ColType<TFloat, true>>>();
  assertType<Exact<EvalS["pass_rate"], ColType<TFloat, false>>>();
  // @ts-expect-error raw score column is aggregated out by evalSummary
  const _badEval = (): unknown => evalF.c.score;
  assert.equal(typeof _badEval, "function");

  const treeF = flatSpans.pipe(agentTraceTree());
  type TreeS = SchemaOf<typeof treeF>;
  assertType<Exact<TreeS["TraceId"], ColType<TStr, false>>>();
  assertType<Exact<TreeS["span_count"], CountCol>>();
  assertType<Exact<TreeS["max_depth"], ColType<TInt<64, true>, true>>>();
  assertType<Exact<TreeS["root_operation"], ColType<TStr, true>>>();
  // @ts-expect-error SpanId is grouped away in agentTraceTree
  const _badTree = (): unknown => treeF.c.SpanId;
  assert.equal(typeof _badTree, "function");
});

function assertGenaiParity(remoteTbl: Table, localTbl: Table, label: string): void {
  assert.deepEqual(
    localTbl.columns.map((c) => c.name),
    remoteTbl.columns.map((c) => c.name),
    `${label}: column names mismatch`,
  );
  assert.equal(localTbl.numRows, remoteTbl.numRows, `${label}: row count mismatch`);
  for (let r = 0; r < remoteTbl.numRows; r++) {
    for (const col of remoteTbl.columns) {
      const rv = remoteTbl.col(col.name).get(r);
      const lv = localTbl.col(col.name).get(r);
      if (rv === null || lv === null) {
        assert.equal(lv, rv, `${label} row ${r} col ${col.name}`);
      } else if (typeof rv === "number" && typeof lv === "number") {
        assert.ok(Math.abs(lv - rv) <= 1e-6 * Math.max(1, Math.abs(rv)), `${label} row ${r} col ${col.name}: ${lv} vs ${rv}`);
      } else if (typeof (rv as { toISOString?: () => string }).toISOString === "function") {
        assert.equal(
          (lv as { toISOString?: () => string }).toISOString?.(),
          (rv as { toISOString: () => string }).toISOString(),
          `${label} row ${r} col ${col.name}`,
        );
      } else {
        assert.equal(lv, rv, `${label} row ${r} col ${col.name}`);
      }
    }
  }
}

test("§5.6, §5.7, L9 [fixture]: genai.tokenUsage, costAttribution, latencyMetrics, evalSummary, and agentTraceTree produce identical results on toLocal() and ClickHouse", async () => {
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const [llmData, pricingData, evalData, agentData] = await Promise.all([
      conn.attach(llmFrame()).collect(),
      conn.attach(pricingFrame()).collect(),
      conn.attach(evalFrame()).collect(),
      conn.attach(agentFrame()).collect(),
    ]);
    const llmLoc = toLocal(llmData) as never as ReturnType<typeof llmFrame>;
    const pricingLoc = toLocal(pricingData) as never as ReturnType<typeof pricingFrame>;
    const evalLoc = toLocal(evalData) as never as ReturnType<typeof evalFrame>;
    const agentLoc = toLocal(agentData) as never as ReturnType<typeof agentFrame>;

    assertGenaiParity(
      await conn.attach(llmFrame().pipe(tokenUsage({ every: "1h", by: "model" }))).collect(),
      llmLoc.pipe(tokenUsage({ every: "1h", by: "model" })).collect() as unknown as Table,
      "genai.tokenUsage",
    );
    assertGenaiParity(
      await conn.attach(costAttribution(llmFrame(), pricingFrame(), { summarize: true, by: ["model"] })).collect(),
      costAttribution(llmLoc, pricingLoc, { summarize: true, by: ["model"] }).collect() as unknown as Table,
      "genai.costAttribution",
    );
    assertGenaiParity(
      await conn.attach(llmFrame().pipe(latencyMetrics({ every: "1h", quantiles: [0.5, 0.95] }))).collect(),
      llmLoc.pipe(latencyMetrics({ every: "1h", quantiles: [0.5, 0.95] })).collect() as unknown as Table,
      "genai.latencyMetrics",
    );
    assertGenaiParity(
      await conn.attach(evalFrame().pipe(evalSummary({ by: ["model"] }))).collect(),
      evalLoc.pipe(evalSummary({ by: ["model"] })).collect() as unknown as Table,
      "genai.evalSummary",
    );
    assertGenaiParity(
      await conn.attach(agentFrame().pipe(agentTraceTree())).collect(),
      agentLoc.pipe(agentTraceTree()).collect() as unknown as Table,
      "genai.agentTraceTree",
    );
  } finally {
    await conn.disconnect();
  }
});

test("§5.6, L9, L11, L12 [fixture]: #537 agentTraceTree picks earliest root span deterministically via argMin and evalSummary retracts arbitrary nonAdditive reasons", async () => {
  db.exec(`DROP TABLE IF EXISTS ${DB}.genai_multi_root`);
  db.exec(`CREATE TABLE ${DB}.genai_multi_root (
    Timestamp DateTime64(9, 'UTC'),
    TraceId String,
    SpanId String,
    ParentSpanId String,
    Duration Int64,
    operation String,
    input_tokens Int64,
    output_tokens Int64,
    StatusCode String
  ) ENGINE = Memory`);
  // Trace t_multi has TWO roots: earlier root has lexicographically LARGER op ("zzz_first_root"), later root has "aaa_later_root".
  // Trace t_orphan has NO root span: earliest child has "zzz_earliest_child", later child has "aaa_later_child".
  db.exec(`INSERT INTO ${DB}.genai_multi_root VALUES
    ('2026-10-05 10:00:01.000000000', 't_multi',  's1', '',   100000000, 'zzz_first_root',    10, 5, 'STATUS_CODE_OK'),
    ('2026-10-05 10:00:05.000000000', 't_multi',  's2', '',   100000000, 'aaa_later_root',    10, 5, 'STATUS_CODE_OK'),
    ('2026-10-05 10:00:00.500000000', 't_multi',  's3', 's1', 100000000, 'aaa_child_earlier', 10, 5, 'STATUS_CODE_OK'),
    ('2026-10-05 10:00:01.000000000', 't_orphan', 'o1', 'x0', 100000000, 'zzz_earliest_child', 10, 5, 'STATUS_CODE_OK'),
    ('2026-10-05 10:00:02.000000000', 't_orphan', 'o2', 'x0', 100000000, 'aaa_later_child',    10, 5, 'STATUS_CODE_OK')`);
  const multiTbl = tableRef(DB, "genai_multi_root", {
    Timestamp: t.DateTime64(9, "UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    Duration: t.Int64,
    operation: t.String,
    input_tokens: t.Int64,
    output_tokens: t.Int64,
    StatusCode: t.String,
  });

  const qTree = multiTbl.pipe(agentTraceTree());
  assert.match(qTree.sql().sql, /argMinOrNull\(/, "agentTraceTree must select root_operation via argMinOrNull");
  verifySafePlan(qTree);
  const rows = db.run(qTree);
  const byId = Object.fromEntries(rows.map((r) => [String(r.TraceId), r]));
  assert.equal(byId["t_multi"]!.root_operation, "zzz_first_root", "earliest root wins over later root and earlier child");
  assert.equal(byId["t_orphan"]!.root_operation, "zzz_earliest_child", "earliest span wins when trace has no root span");

  // evalSummary retracts ANY nonAdditive score role (regardless of English reason string)
  const customEval = evalFrame().withRoles({
    measures: [["score", { kind: "nonAdditive", reason: "Custom rubric judge score cannot be summed." }]],
  });
  const qCustomEval = customEval.pipe(evalSummary({ by: ["model"] }));
  verifySafePlan(qCustomEval);
  const evRows = db.run(qCustomEval);
  assert.ok(evRows.length > 0);

  // Local parity for multi-root agentTraceTree
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const data = await conn.attach(multiTbl).collect();
    const loc = toLocal(data) as never as typeof multiTbl;
    assertGenaiParity(
      await conn.attach(qTree).collect(),
      loc.pipe(agentTraceTree()).collect() as unknown as Table,
      "genai.agentTraceTree(multi_root)",
    );
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS ${DB}.genai_multi_root`);
  }
});

test("§5.6, L9, L11, L12 [fixture]: (decision 0190, #573) genai curried costAttribution and uniform on alias across ClickHouse and LocalFrame", async () => {
  // 1. Curried costAttribution(pricing, opts?) matches direct costAttribution(spans, pricing, opts?)
  const spans = llmFrame();
  const pricing = pricingFrame();
  const opts = { currency: "USD", summarize: true, by: ["model"] } as const;
  const direct = costAttribution(spans, pricing, opts);
  const piped = spans.pipe(costAttribution(pricing, opts));
  const savedFn = costAttribution(pricing, opts);
  assert.equal(planHash(piped.toIR()), planHash(direct.toIR()));
  assert.equal(planHash(spans.pipe(savedFn).toIR()), planHash(direct.toIR()));
  assert.deepEqual(db.run(piped), db.run(direct));
  assert.equal(planHash(spans.pipe(costAttribution(pricing)).toIR()), planHash(costAttribution(spans, pricing).toIR()));

  // Eager option validation on curried costAttribution
  assert.throws(
    () => costAttribution(pricing, { bogusOpt: true } as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  // LocalFrame parity for curried and direct costAttribution without casts (H-37, decision 0223)
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const [sData, pData] = await Promise.all([conn.attach(spans).collect(), conn.attach(pricing).collect()]);
    const locSpans = toLocal(sData);
    const locPricing = toLocal(pData);
    const locPipedFrame = locSpans.pipe(costAttribution(locPricing, opts));
    const locDirectFrame = costAttribution(locSpans, locPricing, opts);
    const _checkLocPiped: LocalFrame<any> = locPipedFrame;
    const _checkLocDirect: LocalFrame<any> = locDirectFrame;
    void _checkLocPiped;
    void _checkLocDirect;
    // @ts-expect-error cannot mix server Frame spans with LocalFrame pricing
    const _badCostMix1 = (): unknown => costAttribution(spans, locPricing, opts);
    // @ts-expect-error cannot mix LocalFrame spans with server Frame pricing
    const _badCostMix2 = (): unknown => costAttribution(locSpans, pricing, opts);
    // @ts-expect-error cannot pipe server Frame into LocalFrame curried costAttribution
    const _badCostMix3 = (): unknown => spans.pipe(costAttribution(locPricing, opts));
    assert.equal(typeof _badCostMix1, "function");
    assert.equal(typeof _badCostMix2, "function");
    assert.equal(typeof _badCostMix3, "function");
    const locPiped = locPipedFrame.collect();
    assertGenaiParity(await conn.attach(direct).collect(), locPiped as unknown as Table, "genai.costAttribution(curried)");
    assertGenaiParity(await conn.attach(direct).collect(), locDirectFrame.collect() as unknown as Table, "genai.costAttribution(direct)");
  } finally {
    await conn.disconnect();
  }

  // 2. Uniform `on` alias matches `time` and rejects simultaneous `on` + `time`
  assert.deepEqual(genaiRoles({ on: "ts" }), genaiRoles({ time: "ts" }));
  assert.equal(
    planHash(spans.pipe(tokenUsage({ on: "Timestamp", every: "1h" })).toIR()),
    planHash(spans.pipe(tokenUsage({ time: "Timestamp", every: "1h" })).toIR()),
  );
  assert.equal(
    planHash(spans.pipe(costAttribution(pricing, { on: "Timestamp" })).toIR()),
    planHash(spans.pipe(costAttribution(pricing, { time: "Timestamp" })).toIR()),
  );
  assert.equal(
    planHash(spans.pipe(latencyMetrics({ on: "Timestamp", every: "1h" })).toIR()),
    planHash(spans.pipe(latencyMetrics({ time: "Timestamp", every: "1h" })).toIR()),
  );
  assert.equal(
    planHash(spans.pipe(agentTraceTree({ on: "Timestamp" })).toIR()),
    planHash(spans.pipe(agentTraceTree({ time: "Timestamp" })).toIR()),
  );
  for (const call of [
    () => genaiRoles({ on: "Timestamp", time: "Timestamp" } as never),
    () => tokenUsage({ on: "Timestamp", time: "Timestamp" } as never),
    () => costAttribution(pricing, { on: "Timestamp", time: "Timestamp" } as never),
    () => latencyMetrics({ on: "Timestamp", time: "Timestamp" } as never),
    () => agentTraceTree({ on: "Timestamp", time: "Timestamp" } as never),
  ]) {
    assert.throws(call, (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  }
});

test("§5.6, L9, L11 [fixture]: genai.latencyMetrics and genai.evalSummary accept optional model column option with static schema, reject conflicting { model, by } (L-12), and preserve LocalFrame parity (#626, #669, decisions 0217, 0223)", async () => {
  const renamedSpans = llmFrame().rename({ model: "llm_model" });
  const renamedEvals = evalFrame().rename({ model: "llm_model" });

  // 1. Custom model column becomes the default grouping key (statically typed!)
  const lat = renamedSpans.pipe(latencyMetrics({ model: "llm_model" })).sortBy("llm_model");
  type LatSchema = typeof lat extends Frame<infer S> ? S : never;
  const checkLatKey: keyof LatSchema = "llm_model";
  void checkLatKey;
  verifySafePlan(lat);
  const latRows = db.run(lat);
  assert.deepEqual(
    latRows.map((r) => r["llm_model"]),
    ["claude-sonnet", "gpt-4o", "unknown-model"],
  );

  const ev = renamedEvals.pipe(evalSummary({ model: "llm_model", passThreshold: 0.7 })).sortBy("llm_model");
  type EvSchema = typeof ev extends Frame<infer S> ? S : never;
  const checkEvKey: keyof EvSchema = "llm_model";
  void checkEvKey;
  verifySafePlan(ev);
  const evRows = db.run(ev);
  assert.deepEqual(
    evRows.map((r) => r["llm_model"]),
    ["claude-sonnet", "gpt-4o"],
  );

  // 2. Explicit `by` works cleanly alone, while conflicting simultaneous `{ model, by }` throws E-TYPE (L-12, decision 0223)
  const latBySys = renamedSpans.pipe(latencyMetrics({ by: ["system"] })).sortBy("system");
  assert.deepEqual(
    db.run(latBySys).map((r) => r["system"]),
    ["anthropic", "openai", "other"],
  );
  const evGlobal = renamedEvals.pipe(evalSummary({ by: [] }));
  assert.equal(db.run(evGlobal).length, 1);

  for (const badCall of [
    () => latencyMetrics({ model: "llm_model", by: ["system"] }),
    () => latencyMetrics({ model: "llm_model", by: [] }),
    () => latencyMetrics({ model: "llm_model", by: "llm_model" }),
    () => latencyMetrics(renamedSpans, { model: "llm_model", by: ["system"] }),
    () => evalSummary({ model: "llm_model", by: ["system"] }),
    () => evalSummary({ model: "llm_model", by: [] }),
    () => evalSummary({ model: "llm_model", by: "llm_model" }),
    () => evalSummary(renamedEvals, { model: "llm_model", by: [] }),
  ]) {
    assert.throws(badCall, (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /model.*by/i.test(e.message));
  }

  // 3. Missing custom model column throws E-NAME mentioning the column
  assert.throws(
    () => renamedSpans.pipe(latencyMetrics({ model: "no_such_model" })),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME" && /no_such_model/.test(e.message),
  );
  assert.throws(
    () => renamedEvals.pipe(evalSummary({ model: "no_such_model" })),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME" && /no_such_model/.test(e.message),
  );

  // 4. LocalFrame parity for both latencyMetrics({ model }) and evalSummary({ model })
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const [spanTbl, evalTbl] = await Promise.all([
      conn.attach(renamedSpans).collect(),
      conn.attach(renamedEvals).collect(),
    ]);
    assertGenaiParity(
      await conn.attach(lat).collect(),
      toLocal(spanTbl).pipe(latencyMetrics({ model: "llm_model" })).sortBy("llm_model").collect() as unknown as Table,
      "genai.latencyMetrics(model)",
    );
    assertGenaiParity(
      await conn.attach(ev).collect(),
      toLocal(evalTbl).pipe(evalSummary({ model: "llm_model", passThreshold: 0.7 })).sortBy("llm_model").collect() as unknown as Table,
      "genai.evalSummary(model)",
    );
  } finally {
    await conn.disconnect();
  }
});

test("§5.6, L1, L10 [fixture]: dual-mode genai transforms match pipe SQL, preserve Frame/LocalFrame types, and reject invalid arguments (#628, decision 0220)", async () => {
  const o = otelFrame();
  const s = llmFrame();
  const e = evalFrame();
  const a = agentFrame();

  const pairs = [
    [withGenAiAttrs(o), o.pipe(withGenAiAttrs())],
    [withGenAiAttrs(o, { prefix: "ga_" }), o.pipe(withGenAiAttrs({ prefix: "ga_" }))],
    [tokenUsage(s), s.pipe(tokenUsage())],
    [tokenUsage(s, { every: "1h" }), s.pipe(tokenUsage({ every: "1h" }))],
    [latencyMetrics(s), s.pipe(latencyMetrics())],
    [latencyMetrics(s, { quantiles: [0.5, 0.9] }), s.pipe(latencyMetrics({ quantiles: [0.5, 0.9] }))],
    [evalSummary(e), e.pipe(evalSummary())],
    [evalSummary(e, { passThreshold: 0.8 }), e.pipe(evalSummary({ passThreshold: 0.8 }))],
    [agentTraceTree(a), a.pipe(agentTraceTree())],
    [agentTraceTree(a, { durationUnit: "ns" }), a.pipe(agentTraceTree({ durationUnit: "ns" }))],
  ] as const;

  for (const [direct, piped] of pairs) {
    assert.deepEqual(direct.sql(), piped.sql());
    assert.equal(planHash(direct.toIR()), planHash(piped.toIR()));
  }

  // LocalFrame preservation & execution parity across all 5 transforms
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const [oData, sData, eData, aData] = await Promise.all([
      conn.attach(o).collect(),
      conn.attach(s).collect(),
      conn.attach(e).collect(),
      conn.attach(a).collect(),
    ]);
    const locO = toLocal(oData);
    const locS = toLocal(sData);
    const locE = toLocal(eData);
    const locA = toLocal(aData);

    const lAttr: LocalFrame<any> = withGenAiAttrs(locO);
    const lTok: LocalFrame<any> = tokenUsage(locS);
    const lLat: LocalFrame<any> = latencyMetrics(locS);
    const lEval: LocalFrame<any> = evalSummary(locE);
    const lTree: LocalFrame<any> = agentTraceTree(locA);

    assert.deepEqual(lAttr.collect().toObjects(), locO.pipe(withGenAiAttrs()).collect().toObjects());
    assert.deepEqual(lTok.collect().toObjects(), locS.pipe(tokenUsage()).collect().toObjects());
    assert.deepEqual(lLat.collect().toObjects(), locS.pipe(latencyMetrics()).collect().toObjects());
    assert.deepEqual(lEval.collect().toObjects(), locE.pipe(evalSummary()).collect().toObjects());
    assert.deepEqual(lTree.collect().toObjects(), locA.pipe(agentTraceTree()).collect().toObjects());
  } finally {
    await conn.disconnect();
  }

  // Invalid arguments reject cleanly with E-TYPE
  for (const fn of [withGenAiAttrs, tokenUsage, latencyMetrics, evalSummary, agentTraceTree] as const) {
    assert.throws(() => (fn as (...args: unknown[]) => unknown)(42, {}), (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE");
    assert.throws(() => (fn as (...args: unknown[]) => unknown)(s, { bogus: 1 }), (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE");
    assert.throws(() => (fn as (...args: unknown[]) => unknown)(s, {}, "extra"), (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE");
  }
});






test("L10, L15 [fixture]: (#717) genai.retrievalMetrics and genai.conversationSummary work dual-mode, safe-mode, and on LocalFrame", () => {
  const rag = fromRows(
    [
      { index_name: "docs", retrieval_latency_ms: 10, chunks_retrieved: 4, context_tokens: 400, max_context_tokens: 1000, top_score: 0.9, hit: 1 },
      { index_name: "docs", retrieval_latency_ms: 30, chunks_retrieved: 6, context_tokens: 600, max_context_tokens: 1000, top_score: 0.7, hit: 0 },
    ],
    {
      columns: {
        index_name: t.String,
        retrieval_latency_ms: t.Float64,
        chunks_retrieved: t.UInt32,
        context_tokens: t.UInt32,
        max_context_tokens: t.UInt32,
        top_score: t.Float64,
        hit: t.UInt8,
      },
    },
  );
  const rRow = retrievalMetrics(toLocal(rag), { by: "index_name", quantiles: [0.5] }).collect().one();
  assert.equal(rRow["retrieval_count"], 2n);
  assert.equal(rRow["total_chunks"], 10);
  assert.equal(rRow["avg_chunks"], 5);
  assert.equal(rRow["avg_context_utilization"], 0.5);
  assert.equal(rRow["avg_top_score"], 0.8);
  assert.equal(rRow["hit_rate"], 0.5);
  assert.deepEqual(toLocal(rag).pipe(genai.retrievalMetrics({ by: "index_name", quantiles: [0.5] })).collect().toObjects(), [rRow]);

  const ragRef = tableRef("genai", "rag", {
    index_name: t.String,
    Timestamp: t.DateTime64(3, "UTC"),
    retrieval_latency_ms: t.Float64,
    chunks_retrieved: t.UInt32,
    context_tokens: t.UInt32,
    max_context_tokens: t.UInt32,
    top_score: t.Float64,
    hit: t.UInt8,
  });
  const ragPlan = ragRef.pipe(retrievalMetrics({ by: "index_name", every: "5m" }));
  assert.equal(planHash(loadPlan(ragPlan.toIR(), { mode: "safe", allowFunctions: [] })), planHash(ragPlan.toIR()));
  assert.equal(ragPlan.roles().roles.measures?.find(([k]) => k === "hit_rate")?.[1].kind, "nonAdditive");

  const turns = fromRows(
    [
      { session_id: "s1", timestamp: "2026-01-01T00:00:00.000Z", input_tokens: 100, output_tokens: 20, cost_usd: 0.01, status: "OK" },
      { session_id: "s1", timestamp: "2026-01-01T00:00:30.000Z", input_tokens: 200, output_tokens: 40, cost_usd: 0.02, status: "ERROR" },
      { session_id: "s2", timestamp: "2026-01-01T00:01:00.000Z", input_tokens: 50, output_tokens: 10, cost_usd: 0.005, status: "OK" },
    ],
    {
      columns: {
        session_id: t.String,
        timestamp: t.DateTime64(3, "UTC"),
        input_tokens: t.UInt32,
        output_tokens: t.UInt32,
        cost_usd: t.Float64,
        status: t.String,
      },
    },
  );
  const cRows = conversationSummary(toLocal(turns)).collect().toObjects();
  assert.equal(cRows.length, 2);
  assert.equal(cRows[0]!["session_id"], "s1");
  assert.equal(cRows[0]!["turn_count"], 2n);
  assert.equal(cRows[0]!["duration_s"], 30);
  assert.equal(cRows[0]!["total_tokens"], 360);
  assert.equal(cRows[0]!["first_turn_tokens"], 120);
  assert.equal(cRows[0]!["last_turn_tokens"], 240);
  assert.equal(cRows[0]!["token_growth"], 120);
  assert.equal(cRows[0]!["token_growth_ratio"], 2);
  assert.equal(cRows[0]!["is_single_turn"], false);
  assert.equal(cRows[0]!["ended_with_error"], true);
  assert.equal(cRows[1]!["is_single_turn"], true);
  assert.equal(cRows[1]!["ended_with_error"], false);

  const convRef = tableRef("genai", "turns", {
    session_id: t.String,
    timestamp: t.DateTime64(3, "UTC"),
    input_tokens: t.UInt32,
    output_tokens: t.UInt32,
    cost_usd: t.Float64,
    status: t.String,
  });
  const convPlan = convRef.pipe(genai.conversationSummary());
  assert.equal(planHash(loadPlan(convPlan.toIR(), { mode: "safe", allowFunctions: [] })), planHash(convPlan.toIR()));
  assert.throws(() => retrievalMetrics(ragRef, { bogus: 1 } as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => conversationSummary(convRef, { bogus: 1 } as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});

test("L12 [fixture]: (Wave E2, #735) genai agentTraceTree handles entityKeys safely and preserves TraceId on single/unannotated frames", () => {
  const baseCols = {
    Timestamp: t.DateTime64(3, "UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    tid: t.String,
    sid: t.String,
    model: t.String,
    Duration: t.Int64,
    operation: t.String,
  };
  const plain = tableRef(DB, "g735_spans", baseCols);

  // 1. Standard (TraceId, SpanId) entityKeys preserves TraceId statically
  const stdRoled = plain.withRoles({ entityKeys: ["TraceId", "SpanId"], eventTime: "Timestamp" });
  const stdTree = agentTraceTree(stdRoled).select("TraceId", "span_count").sortBy("TraceId");
  // @ts-expect-error SpanId is aggregated away, not in trace tree output
  assert.throws(() => agentTraceTree(stdRoled).sortBy("SpanId"), /E-NAME/);
  assert.ok(stdTree.sql().sql.includes("GROUP BY"));

  // 2. Single-column entityKeys falls back to TraceId at runtime and statically
  const singleRoled = plain.withRoles({ entityKeys: ["model"], eventTime: "Timestamp" });
  const singleTree = agentTraceTree(singleRoled).select("TraceId", "span_count").sortBy("TraceId");
  // @ts-expect-error single entityKey 'model' is ignored by agentTraceTree (requires 2+ keys)
  assert.throws(() => singleTree.sortBy("model"), /E-NAME/);
  assert.ok(singleTree.sql().sql.includes("TraceId"));

  // 3. Explicit traceId overrides statically
  const explicitTree = agentTraceTree(stdRoled, { traceId: "tid", spanId: "sid" }).select("tid", "span_count").sortBy("tid");
  // @ts-expect-error explicit traceId: 'tid' replaces TraceId
  assert.throws(() => explicitTree.sortBy("TraceId"), /E-NAME/);
  assert.ok(explicitTree.sql().sql.includes("tid"));

  // 4. Multi-column custom entityKeys without TraceId degrades safely (does not falsely pin TraceId)
  const customPair = plain.withRoles({ entityKeys: ["tid", "sid"], eventTime: "Timestamp" });
  const customTree = agentTraceTree(customPair).sortBy("tid");
  assert.equal(
    planHash(agentTraceTree(customPair).toIR()),
    planHash(agentTraceTree(customPair, { traceId: "tid", spanId: "sid" }).toIR()),
  );
  assert.ok(customTree.sql().sql.includes("tid"));
});
