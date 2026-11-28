import type { ProcessorConfig } from "./types.js";

export interface ServiceConfig extends ProcessorConfig {
  port: number;
  apiKey: string;
}

/**
 * Hardcoded service constants. Tuned once, baked in — deliberately not
 * env vars or flags, so every run behaves identically. The only secret,
 * OPENROUTER_API_KEY, stays in the environment (never in code).
 */
export const PORT = 11434;
export const JEV_MODEL = "typesafe/jev-1.13";
export const CONFIDENCE_THRESHOLD = 0.8;
/**
 * Span threshold, calibrated live (2026-09): with compact null-valued span
 * criteria Jev picks the right tokens but reports modest span confidences
 * (~0.45–0.6 on correct repairs), while op confidence stays sharp (≥0.9).
 * Safety still rests on the 0.8 op gate + structural validation + keep
 * fallback; negatives choose keep so spans are never consulted there.
 */
export const SPAN_CONFIDENCE_THRESHOLD = 0.4;
export const MAX_ITERATIONS = 3;
export const REQUEST_TIMEOUT_MS = 8000;

export function loadConfig(): ServiceConfig {
  return {
    port: PORT,
    apiKey: process.env.OPENROUTER_API_KEY ?? "",
    model: JEV_MODEL,
    confidenceThreshold: CONFIDENCE_THRESHOLD,
    spanConfidenceThreshold: SPAN_CONFIDENCE_THRESHOLD,
    maxIterations: MAX_ITERATIONS,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    referer: `http://127.0.0.1:${PORT}/`,
  };
}
