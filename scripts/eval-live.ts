/**
 * Live evaluation: run every fixture through the real typesafe/jev-1.13
 * Decisions API and report accuracy + token usage + latency + cost.
 *
 * Usage: npm run eval:live
 * Requires OPENROUTER_API_KEY in the environment or .env file.
 * Never part of `npm test`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processTranscript } from "../src/processor.js";
import { JEV_MODEL, CONFIDENCE_THRESHOLD, SPAN_CONFIDENCE_THRESHOLD, MAX_ITERATIONS, REQUEST_TIMEOUT_MS } from "../src/config.js";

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

async function main(): Promise<void> {
  const apiKey = loadKey();
  if (!apiKey) {
    console.error("OPENROUTER_API_KEY missing (env or .env). Aborting live eval.");
    process.exit(1);
  }
  const opts = {
    model: JEV_MODEL,
    apiKey,
    confidenceThreshold: CONFIDENCE_THRESHOLD,
    spanConfidenceThreshold: SPAN_CONFIDENCE_THRESHOLD,
    maxIterations: MAX_ITERATIONS,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
  };

  let exact = 0;
  let falseChanges = 0;
  let missed = 0;
  let successfulCorrections = 0;
  let totalCalls = 0;
  let totalIn = 0;
  let totalOut = 0;
  const latencies: number[] = [];
  const failures: Array<{ name: string; expected: string; actual: string }> = [];
  let corrections = 0;

  for (const f of fixtures) {
    const start = Date.now();
    let text = f.input;
    let iterations = 0;
    let jevIn = 0;
    let jevOut = 0;
    try {
      const r = await processTranscript(f.input, opts);
      text = r.text;
      iterations = r.iterations;
      jevIn = r.jevInputTokens;
      jevOut = r.jevOutputTokens;
    } catch (e) {
      failures.push({ name: f.name, expected: f.expected, actual: `ERROR: ${(e as Error).message}` });
      continue;
    }
    const ms = Date.now() - start;
    latencies.push(ms);
    totalCalls += iterations;
    totalIn += jevIn;
    totalOut += jevOut;

    const ok = text === f.expected;
    if (ok) exact++;
    else failures.push({ name: f.name, expected: f.expected, actual: text });
    if (f.kind === "unchanged") {
      if (text !== f.input) falseChanges++;
    } else {
      corrections++;
      if (text === f.input) missed++;
      else if (ok) successfulCorrections++;
    }
    console.log(
      `${ok ? "PASS" : "FAIL"} ${f.name} iter=${iterations} jevIn=${jevIn} ms=${ms}`,
    );
  }

  const total = fixtures.length;
  latencies.sort((x, y) => x - y);
  const avgLatency = latencies.length
    ? latencies.reduce((s, v) => s + v, 0) / latencies.length
    : 0;
  const report = {
    model: JEV_MODEL,
    total,
    exact,
    accuracy: total ? exact / total : 0,
    falseChanges,
    missedCorrections: missed,
    successfulCorrections,
    correctionsTotal: corrections,
    totalJevCalls: totalCalls,
    avgJevCallsPerFixture: total ? totalCalls / total : 0,
    totalInputTokens: totalIn,
    totalOutputTokens: totalOut,
    avgInputTokensPerCall: totalCalls ? totalIn / totalCalls : 0,
    avgInputTokensPerFixture: total ? totalIn / total : 0,
    avgLatencyMs: Math.round(avgLatency),
    p95LatencyMs: percentile(latencies, 95),
    estimatedCostUsd: Number(((totalIn * INPUT_COST_PER_M) / 1_000_000).toFixed(6)),
  };
  console.log("\n=== live eval report ===");
  console.log(JSON.stringify(report, null, 2));
  if (failures.length > 0) {
    console.log("\n=== failures ===");
    for (const f of failures) {
      console.log(`${f.name}\nexpected: ${f.expected}\nactual:   ${f.actual}\n`);
    }
  }
  if (falseChanges > 0) process.exitCode = 2;
}

main().catch((e) => {
  console.error("live eval crashed:", e);
  process.exit(1);
});
