// Pricing one inference request, or honestly declining to. PURE.
//
// TWO OUTCOMES, AND THE SECOND ONE IS THE WHOLE DESIGN:
//
//   metered     we know what the request consumed. Price it and charge the period.
//   unmetered   the model answered but did NOT report usable token counts. Record the request with a
//               reason, charge NOTHING, and do not advance the period counter.
//
// A THIRD CASE ARRIVED WITH ISSUE #99, AND IT IS KEPT SEPARATE FROM BOTH:
//
//   estimated   we could not measure the request, but we hold enough of it to bound what it cost.
//               Price it DOWNWARD from what was received and mark the row as an estimate.
//
// The estimate is NOT a flavour of "metered" and NOT a flavour of "unmetered". It charges, so it
// cannot be unmetered; nothing measured it, so calling it metered would let an invented number sum
// into the same column as a measured one with no way to tell them apart afterwards. It gets its own
// outcome here and its own stored `price_basis` on the ledger row. Conrad ruled the case on
// 2026-10-08 (issue #99, Option C).
//
// "Nothing was owed" and "we could not tell what was owed" must not share a representation. A zero
// charge is a complete, correct answer; an unpriceable request is a GAP. If both wrote the same row,
// every hole in the meter would look exactly like a cheap request, the totals would be quietly low,
// and nobody would ever find out. So an unmetered request is a first-class outcome that is counted
// separately and published to the client in GET /v1/usage.
//
// This is the same posture vivijure-control-plane's overage settlement takes (`unbillable`), applied
// one layer down: there it is a billing window we could not fully observe, here it is a single request
// whose usage the model would not tell us.
//
// The injected price is deliberate: a money decision that reads its own config can only be tested
// against the values the environment happens to hold, not against the values that matter.

import { isUsableUnitPrice, type CatalogEntry, type TokenPrice, type UnitPrice } from "./catalog";
import type { ModelPriceRow } from "./store";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export type MeterOutcome =
  | {
      outcome: "metered";
      /** Integer micro-USD for this request. ALWAYS >= 1 when the model produced any tokens. */
      microUsd: number;
      usage: TokenUsage;
    }
  | { outcome: "unmetered"; reason: string };

/**
 * Read token counts out of whatever the upstream returned.
 *
 * DEFENSIVE BY DESIGN, and not because the shapes are unknown -- because there are genuinely SEVERAL,
 * verified on 2026-08-04: older `@cf/meta` Llama models answered the legacy Workers AI shape
 * (`{ response, usage }`), while `@cf/zai-org/glm-4.7-flash` and `@cf/google/gemma-4-26b-a4b-it`
 * answer the OpenAI shape (`{ choices, usage }`). Both spell usage the same way
 * (`prompt_tokens` / `completion_tokens`), so ONE reader covers both.
 *
 * DETECTION RATHER THAN A PER-MODEL FLAG is the deliberate choice. A pinned per-entry shape field
 * would be a fact about someone else's API that goes stale silently the next time a model's serving
 * path changes; a reader that looks at what actually arrived cannot go stale, and when it finds
 * nothing it says so instead of guessing.
 *
 * Returns null when there is nothing usable, which the caller turns into `unmetered`. A missing count
 * is NEVER read as zero: zero tokens is a claim about the request, absent is a claim about our
 * knowledge of it.
 */
export function extractUsage(body: unknown): TokenUsage | null {
  if (typeof body !== "object" || body === null) return null;
  const asRec = body as Record<string, unknown>;

  // Gemini-native: usageMetadata.promptTokenCount / candidatesTokenCount
  const um = asRec.usageMetadata;
  if (typeof um === "object" && um !== null) {
    const g = um as Record<string, unknown>;
    const input = g.promptTokenCount ?? g.prompt_token_count;
    const output = g.candidatesTokenCount ?? g.candidates_token_count;
    if (Number.isInteger(input) && Number.isInteger(output)) {
      const inputTokens = input as number;
      const outputTokens = output as number;
      if (inputTokens >= 0 && outputTokens >= 0) {
        return { inputTokens, outputTokens };
      }
    }
  }

  const usage = asRec.usage;
  if (typeof usage !== "object" || usage === null) return null;
  const raw = usage as Record<string, unknown>;
  const input = raw.prompt_tokens ?? raw.input_tokens;
  const output = raw.completion_tokens ?? raw.output_tokens;
  if (!Number.isInteger(input) || !Number.isInteger(output)) return null;
  const inputTokens = input as number;
  let outputTokens = output as number;
  if (inputTokens < 0 || outputTokens < 0) return null;

  // REASONING TOKENS ARE BILLED AND OFTEN OMITTED FROM completion_tokens (issue #10, measured on
  // grok-4.x and the OpenAI reasoning family). When the response surfaces them, fold them into the
  // output count so the local estimate is not systematically low. Reconcile still trues up against
  // the gateway's cost; this only shrinks the drift.
  const reasoning =
    raw.reasoning_tokens ??
    (typeof raw.completion_tokens_details === "object" &&
    raw.completion_tokens_details !== null
      ? (raw.completion_tokens_details as { reasoning_tokens?: unknown }).reasoning_tokens
      : undefined);
  if (Number.isInteger(reasoning) && (reasoning as number) > 0) {
    // Only add when completion_tokens did not already include them. If the provider reported
    // completion_tokens >= reasoning, treat completion as the full billed output and leave it.
    // The under-report case is completion_tokens small and reasoning_tokens large and separate.
    const r = reasoning as number;
    if (outputTokens < r) outputTokens = outputTokens + r;
  }

  return { inputTokens, outputTokens };
}

/**
 * Price a request.
 *
 * ROUNDING IS UP, ON THE TOTAL, AND THAT IS A DECISION WITH A REASON.
 *
 * Rounding up on the total (rather than per component, or to nearest) guarantees that any request
 * which consumed tokens records at least 1 micro-USD. A request that reached a model and cost us GPU
 * time must never appear in the ledger as free, because a zero-cost metered row is indistinguishable
 * from an unmetered one when you sum the column, which would defeat the separation this whole file
 * exists to maintain.
 *
 * The cost of that choice, stated rather than buried: an account is over-charged by at most 1
 * micro-USD (0.000001 USD) per request. At any plausible request volume that is far below the
 * rounding error in the vendor's own per-token rates, and it errs in the direction that keeps a
 * cost-recovery product solvent rather than the direction that silently subsidises it.
 */
export function priceUsage(usage: TokenUsage, price: TokenPrice): MeterOutcome {
  const problem = rateProblem(price);
  if (problem) return { outcome: "unmetered", reason: problem };
  return { outcome: "metered", microUsd: Math.ceil(exactMicroUsd(usage, price)), usage };
}

/**
 * Why this rate card cannot price anything, or null when it can.
 *
 * Shared by the measured and the estimated path so the two can never disagree about what a usable
 * rate is. An estimate priced against a rate the measured path would have refused would be an
 * invented charge resting on an invalid number, which is the worst of both.
 */
function rateProblem(price: TokenPrice): string | null {
  if (!Number.isInteger(price.inputMicroUsdPerMTok) || price.inputMicroUsdPerMTok < 0) {
    return `input rate ${String(price.inputMicroUsdPerMTok)} is not a non-negative integer micro-USD per Mtok`;
  }
  if (!Number.isInteger(price.outputMicroUsdPerMTok) || price.outputMicroUsdPerMTok < 0) {
    return `output rate ${String(price.outputMicroUsdPerMTok)} is not a non-negative integer micro-USD per Mtok`;
  }
  return null;
}

/** Unrounded micro-USD for a usage at a rate. Rounding is the CALLER's decision, in both directions. */
function exactMicroUsd(usage: TokenUsage, price: TokenPrice): number {
  return (
    (usage.inputTokens * price.inputMicroUsdPerMTok +
      usage.outputTokens * price.outputMicroUsdPerMTok) /
    1_000_000
  );
}

/**
 * The whole metering decision for one upstream answer: read the usage, then price it.
 *
 * Kept as one entry point so a caller cannot accidentally price a usage it did not validate, and so
 * the "no usable usage" path has exactly one wording of its reason.
 */
export function meterResponse(body: unknown, price: TokenPrice): MeterOutcome {
  const usage = extractUsage(body);
  if (!usage) {
    return {
      outcome: "unmetered",
      reason:
        "the upstream response carried no usable token counts (no integer prompt_tokens / " +
        "completion_tokens), so this request cannot be priced. Recorded as unmetered rather than " +
        "as a zero-cost request",
    };
  }
  return priceUsage(usage, price);
}

/**
 * The rate this request will be priced at, or null when there is none.
 *
 * AN OPERATOR OVERRIDE WINS over the compiled-in Cloudflare rate. That direction is deliberate: the
 * compiled rate is what Cloudflare published on a stated day, and the day a vendor moves a price an
 * operator must be able to follow it without shipping a deploy. It is also the ONLY way the 25 chat
 * models Cloudflare publishes no rate for ever become spendable.
 *
 * A malformed override is REFUSED rather than ignored. Falling back to the catalog price would mean an
 * operator who fat-fingered a rate silently gets the old one and believes the new one is live -- an
 * invisible pricing error, which is worse than a model that stops serving until the row is fixed.
 */
export function resolvePrice(entry: CatalogEntry, override: ModelPriceRow | null): TokenPrice | null {
  if (!override) return entry.price;
  const input = override.input_micro_usd_per_mtok;
  const output = override.output_micro_usd_per_mtok;
  if (!Number.isInteger(input) || input < 0 || !Number.isInteger(output) || output < 0) return null;
  return {
    inputMicroUsdPerMTok: input,
    outputMicroUsdPerMTok: output,
    // An override carries no cached-input rate. Null rather than inheriting the catalog's: mixing an
    // operator's two numbers with Cloudflare's third would produce a rate card nobody actually chose.
    cachedInputMicroUsdPerMTok: null,
    pricedAt: override.priced_at,
  };
}

/**
 * Resolve the unit rate for a non-chat door. Operator unit_micro_usd wins when present and valid.
 * A zero rate requires an explicit catalog exemption.
 */
export function resolveUnitPrice(
  entry: CatalogEntry,
  override: ModelPriceRow | null,
): import("./catalog").UnitPrice | null {
  const catalogPrice = entry.unitPrice;
  const overrideRate = override?.unit_micro_usd;
  // A legacy override can use the current price only when its unit matches the catalog.
  if (
    catalogPrice?.providerFloorMicroUsd !== undefined &&
    override?.unit_micro_usd_unit === catalogPrice.unit &&
    typeof overrideRate === "number" && Number.isSafeInteger(overrideRate) &&
    overrideRate >= 0 && overrideRate < catalogPrice.providerFloorMicroUsd
  ) {
    return overrideRate === 0 ? null : catalogPrice;
  }
  if (override && override.unit_micro_usd !== null && override.unit_micro_usd !== undefined) {
    const micro = override.unit_micro_usd;
    // THE OVERRIDE CARRIES ITS OWN UNIT, AND A MISMATCH IS REFUSED (prism-control-plane#150, S1-10).
    // The old code took the unit from the catalog, so when video moved from "request" to "second" an
    // old per-request override would have been read as per second: 5 to 15 times the charge. A null
    // unit (a legacy row) is refused the same way. Refusing returns null, which the door answers as
    // model_unpriced; falling back to the catalog rate instead would hide a stale override.
    const catalogUnit =
      entry.unitPrice?.unit ?? (entry.modality === "video" ? "second" : override.unit_micro_usd_unit);
    if (!override.unit_micro_usd_unit || override.unit_micro_usd_unit !== catalogUnit) return null;
    const price: UnitPrice = {
      microUsdPerUnit: micro,
      unit: override.unit_micro_usd_unit,
      pricedAt: override.priced_at,
    };
    return isUsableUnitPrice(entry, price) ? price : null;
  }
  return isUsableUnitPrice(entry, entry.unitPrice) ? entry.unitPrice : null;
}

/**
 * Price N units at a unit rate. Zero rate with any units is a real free charge (metered, 0).
 * At least one unit is always charged for a successful request (callers pass units >= 1).
 */
export function priceUnits(
  units: number,
  unitPrice: import("./catalog").UnitPrice,
): { microUsd: number; units: number } {
  const n = Math.max(0, Math.floor(units));
  if (n <= 0) return { microUsd: 0, units: 0 };
  const microUsd = n * unitPrice.microUsdPerUnit;
  return { microUsd, units: n };
}

/**
 * Price a usage object that arrived on its own, without a response body around it.
 *
 * This is the streaming path: the trailing SSE frame yields a bare `usage` object, and re-wrapping it so
 * that `extractUsage` can find it keeps ONE reader for both paths. A second parallel usage reader for
 * streams is exactly how a streamed request ends up priced by different rules than a buffered one.
 */
export function meterUsageObject(usage: unknown, price: TokenPrice): MeterOutcome {
  return meterResponse({ usage }, price);
}

// ============================================================================================
// THE ESTIMATE PATH (issue #99). Everything below prices a request nothing measured.
// ============================================================================================

/**
 * Bytes of received text we count as one output token.
 *
 * FOUR IS A CHOICE, NOT A MEASUREMENT, and it is written here once so it is never a literal in the
 * middle of a money expression. It is the long-standing rule of thumb for English text on
 * byte-pair-encoded vocabularies: roughly four characters per token. We do not ship a tokenizer, and
 * we will not: a tokenizer is per-model, it would have to be kept in step with vendors who change
 * them without notice, and a wrong tokenizer produces a confidently exact number, which is worse
 * than an honest approximation.
 *
 * THE DIRECTION OF THE ERROR IS WHAT MAKES THIS SAFE. Dividing by four UNDER-counts dense text
 * (code, CJK, JSON), which lowers the charge. Combined with flooring everywhere, every rounding in
 * this file's estimate path moves money toward the customer. That is deliberate: an estimated charge
 * is the one line item we cannot defend with a measurement, so it must never overshoot.
 */
export const ESTIMATE_BYTES_PER_TOKEN = 4;

/**
 * Tokens from bytes, FLOORED.
 *
 * Floored rather than rounded or ceiled, for the reason above: on an estimate the rounding goes to
 * the customer. Nine received bytes bill as two tokens, not three.
 */
export function estimateTokensFromBytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.floor(bytes / ESTIMATE_BYTES_PER_TOKEN);
}

/**
 * The usage we attribute to a stream that was cut off before it reported any.
 *
 * THE TWO SIDES ARE NOT EQUALLY UNCERTAIN, and the row says which one is the guess.
 *
 * The INPUT side is derived from the request we sent, and we hold that text in full. Its only error
 * is the bytes-per-token rule above; nothing about it is truncated.
 *
 * The OUTPUT side is derived from the bytes that actually reached the relay before the client hung
 * up. Everything the model generated after that point is invisible to us, so the output figure is
 * both approximate AND a lower bound. It is the reason the stored basis is `estimated_output`.
 */
export function estimateStreamUsage(args: {
  promptTextBytes: number;
  receivedOutputTextBytes: number;
}): TokenUsage {
  return {
    inputTokens: estimateTokensFromBytes(args.promptTextBytes),
    outputTokens: estimateTokensFromBytes(args.receivedOutputTextBytes),
  };
}

export type EstimateOutcome =
  | {
      outcome: "estimated";
      /** Integer micro-USD, FLOORED. May be 0; see priceEstimatedUsage. */
      microUsd: number;
      usage: TokenUsage;
    }
  | { outcome: "unmetered"; reason: string };

/**
 * Price an estimated usage.
 *
 * ROUNDING IS DOWN, WHICH IS THE OPPOSITE OF priceUsage, AND THE DIFFERENCE IS THE WHOLE POINT.
 * `priceUsage` rounds UP so that a measured request which consumed tokens can never record as free.
 * That argument does not transfer: it rests on knowing the request consumed something. Here we do
 * not know, so the guarantee we want is the other one, that we never charge more than the evidence
 * supports. Conrad accepted the risk of charging an estimate at all; the condition was that it
 * cannot overshoot.
 *
 * SO AN ESTIMATED ROW CAN CARRY 0 MICRO-USD, and that is handled rather than prevented. A cancel that
 * arrived before any output, with a short prompt, floors to zero at current rates. It is still
 * recorded as a metered row with basis `estimated_output`, NOT as unmetered: we did price it, the
 * price was simply below one micro-USD. Nothing is hidden by that, because `price_basis` already
 * tells a reader not to read this number as a measurement, and reconcile replaces it with the
 * biller's own cost when a gateway log for the request shows up.
 */
export function priceEstimatedUsage(usage: TokenUsage, price: TokenPrice): EstimateOutcome {
  const problem = rateProblem(price);
  if (problem) return { outcome: "unmetered", reason: problem };
  return { outcome: "estimated", microUsd: Math.floor(exactMicroUsd(usage, price)), usage };
}
