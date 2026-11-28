/**
 * Live comparison: span baseline vs candidate one-call vs token roles.
 *
 * Runs every fixture through all three systems against real
 * typesafe/jev-1.13 and compares accuracy, false changes, input tokens,
 * and latency. Never part of `npm test`.
 *
 * Usage: npm run eval:roles
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processTranscript } from "../src/processor.js";
import { resolveOneCall } from "../src/resolver.js";
import { resolveRoles } from "../src/roles.js";
import {
  CONFIDENCE_THRESHOLD,
  JEV_MODEL,
  MAX_ITERATIONS,
  REQUEST_TIMEOUT_MS,
  SPAN_CONFIDENCE_THRESHOLD,
} from "../src/config.js";
import type { ProcessorConfig } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function loadKey(): string {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
  try {
    const env = fs.readFileSync(path.join(root, ".env"), "utf8");
    for (const line of env.split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq < 0) continue;
      if (t.slice(0, eq).trim() === "OPENROUTER_API_KEY") {
        return t.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      }
    }
  } catch {
    // no .env — fall through
  }
  return "";
}

interface Fixture {
  name: string;
  kind: string;
  input: string;
  expected: string;
}

const fixtures = JSON.parse(
  fs.readFileSync(path.join(root, "test", "fixtures.json"), "utf8"),
) as Fixture[];

const INPUT_COST_PER_M = 0.042;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, i)];
}

interface Run {
  text: string;
  calls: number;
  inTok: number;
  outTok: number;
  ms: number;
}

interface SystemStats {
  exact: number;
  falseChanges: number;
  missed: number;
  calls: number;
  inTok: number;
  outTok: number;
  questions: number;
  lat: number[];
  failures: Array<{ name: string; expected: string; actual: string; stopped?: string }>;
}

function freshStats(): SystemStats {
  return { exact: 0, falseChanges: 0, missed: 0, calls: 0, inTok: 0, outTok: 0, questions: 0, lat: [], failures: [] };
}

function record(s: SystemStats, f: Fixture, r: Run, stopped?: string): void {
  const ok = r.text === f.expected;
  if (ok) s.exact++;
  else s.failures.push({ name: f.name, expected: f.expected, actual: r.text, stopped });
  if (f.kind === "unchanged") {
    if (r.text !== f.input) s.falseChanges++;
  } else if (r.text === f.input) {
    s.missed++;
  }
  s.calls += r.calls;
  s.inTok += r.inTok;
  s.outTok += r.outTok;
  s.lat.push(r.ms);
}

async function main(): Promise<void> {
  const apiKey = loadKey();
  if (!apiKey) {
    console.error("OPENROUTER_API_KEY missing (env or .env). Aborting.");
    process.exit(1);
  }
  const opts: ProcessorConfig = {
    model: JEV_MODEL,
    apiKey,
    confidenceThreshold: CONFIDENCE_THRESHOLD,
    spanConfidenceThreshold: SPAN_CONFIDENCE_THRESHOLD,
    maxIterations: MAX_ITERATIONS,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
  };

  const baseline = freshStats();
  const oneCall = freshStats();
  const roles = freshStats();
  const total = fixtures.length;

  for (const f of fixtures) {
    let start = Date.now();
    let bText = f.input;
    let bCalls = 0;
    let bIn = 0;
    let bOut = 0;
    try {
      const r = await processTranscript(f.input, opts);
      bText = r.text;
      bCalls = r.iterations;
      bIn = r.jevInputTokens;
      bOut = r.jevOutputTokens;
    } catch (e) {
      bText = `ERROR: ${(e as Error).message}`;
    }
    record(baseline, f, { text: bText, calls: bCalls, inTok: bIn, outTok: bOut, ms: Date.now() - start });

    start = Date.now();
    let oText = f.input;
    let oCalls = 0;
    let oIn = 0;
    let oOut = 0;
    try {
      const r = await resolveOneCall(f.input, opts);
      oText = r.text;
      oCalls = r.jevCalls;
      oIn = r.jevInputTokens;
      oOut = r.jevOutputTokens;
    } catch (e) {
      oText = `ERROR: ${(e as Error).message}`;
    }
    record(oneCall, f, { text: oText, calls: oCalls, inTok: oIn, outTok: oOut, ms: Date.now() - start });

    start = Date.now();
    let rText = f.input;
    let rCalls = 0;
    let rIn = 0;
    let rOut = 0;
    let rStopped: string | undefined;
    try {
      const r = await resolveRoles(f.input, opts);
      rText = r.text;
      rCalls = r.jevCalls;
      rIn = r.jevInputTokens;
      rOut = r.jevOutputTokens;
      rStopped = r.stoppedReason;
      roles.questions += rCalls;
    } catch (e) {
      rText = `ERROR: ${(e as Error).message}`;
    }
    record(roles, f, { text: rText, calls: rCalls, inTok: rIn, outTok: rOut, ms: Date.now() - start }, rStopped);

    const mark = (a: string, b: string) => (a === b ? "PASS" : "FAIL");
    console.log(
      `${f.name}: base=${mark(bText, f.expected)} 1call=${mark(oText, f.expected)} roles=${mark(rText, f.expected)} ` +
        `inTok=${bIn}/${oIn}/${rIn} rolesStopped=${rStopped}`,
    );
  }

  const report = (name: string, s: SystemStats) => {
    const lat = [...s.lat].sort((x, y) => x - y);
    const avg = lat.length ? lat.reduce((a, v) => a + v, 0) / lat.length : 0;
    return {
      system: name,
      total,
      exact: s.exact,
      accuracy: total ? s.exact / total : 0,
      falseChanges: s.falseChanges,
      missedCorrections: s.missed,
      totalJevCalls: s.calls,
      avgJevCallsPerFixture: total ? s.calls / total : 0,
      totalInputTokens: s.inTok,
      totalOutputTokens: s.outTok,
      avgInputTokensPerCall: s.calls ? s.inTok / s.calls : 0,
      avgInputTokensPerFixture: total ? s.inTok / total : 0,
      avgLatencyMs: Math.round(avg),
      p95LatencyMs: percentile(lat, 95),
      estimatedCostUsd: Number(((s.inTok * INPUT_COST_PER_M) / 1_000_000).toFixed(6)),
    };
  };

  console.log("\n=== roles comparison report ===");
  console.log(JSON.stringify([report("baseline", baseline), report("one-call", oneCall), report("roles", roles)], null, 2));
  for (const [name, s] of [["baseline", baseline], ["one-call", oneCall], ["roles", roles]] as const) {
    if (s.failures.length > 0) {
      console.log(`\n=== ${name} failures ===`);
      for (const f of s.failures) {
        console.log(`${f.name}${f.stopped ? ` [${f.stopped}]` : ""}\nexpected: ${f.expected}\nactual:   ${f.actual}\n`);
      }
    }
  }
  if (baseline.falseChanges + oneCall.falseChanges + roles.falseChanges > 0) process.exitCode = 2;
}

main().catch((e) => {
  console.error("eval crashed:", e);
  process.exit(1);
});
