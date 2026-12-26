// shared/deepseek-schedule.ts
//
// Single source of truth for DeepSeek's peak/off-peak billing schedule, its
// per-tier rate card, and the model id of every provider the peak router swaps
// between. Imported by deepseek.ts, which both prices a landed turn at its
// tier and chooses the provider, so the price shown and the provider actually
// used can never disagree.
//
// DeepSeek bills two rate tiers by wall clock (peak = 2x off-peak), from
// https://api-docs.deepseek.com/quick_start/pricing (re-verified 2026-11-01):
//
//   "Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday,
//    excluding Chinese public holidays. All other hours are off-peak, including
//    weekends and Chinese public holidays in full."
//
//   MODEL VERSION      deepseek-flash = DeepSeek-V4.1-Flash-1214
//   1M INPUT (CACHE HIT)   off-peak $0.003   peak $0.006
//   1M INPUT (CACHE MISS)  off-peak $0.15    peak $0.30
//   1M OUTPUT              off-peak $0.60    peak $1.20
//   (deepseek-v4-pro is 2x-4x these; disabled by policy in model-roles.json)
//
// Comparing providers needs a third input the rate card does not carry: how
// this machine spends tokens. `TOKEN_MIX` below is that measurement, and
// `blendedPrice` is the one number to compare two cards by. Never compare
// providers axis-by-axis — a dominance test on three prices of very different
// weight is what made the router 8 points of discount too conservative.

export interface RateSet {
  input: number;
  output: number;
  cacheRead: number;
}

/** DeepSeek has no cache-write pricing. */
export const CACHE_WRITE_RATE = 0;

const FLASH_RATES: { offPeak: RateSet; peak: RateSet } = {
  offPeak: { input: 0.15, output: 0.6, cacheRead: 0.003 },
  peak: { input: 0.3, output: 1.2, cacheRead: 0.006 },
};

/**
 * Per-model rate card, keyed by DeepSeek's bare model id (USD per 1M tokens).
 *
 * The FALLBACK, for an id pi's catalog does not price (the retired ones) or a
 * registry that cannot be read. The catalog's own price is used otherwise; see
 * `deepseekCost`.
 */
export const RATES: Record<string, { offPeak: RateSet; peak: RateSet }> = {
  // DeepSeek V4.1 Flash, current id. The id is checkpoint-agnostic: DeepSeek
  // rotates the checkpoint under it, and has rotated 1017 -> 1214 (2026-12-14,
  // same card, no notice in the id). So the id never needs to move for a
  // checkpoint upgrade on the direct side — only the prose that names one.
  "deepseek-flash": FLASH_RATES,
  // Retired ids, still accepted and billed at the Flash price.
  "deepseek-v4-flash": FLASH_RATES,
  "deepseek-v4-flash-vision-exp": FLASH_RATES,
  "deepseek-v4-pro": {
    offPeak: { input: 0.66, output: 1.98, cacheRead: 0.022 },
    peak: { input: 1.32, output: 3.96, cacheRead: 0.044 },
  },
};

/**
 * Chinese public holidays are off-peak all day ("in full"). Add UTC dates
 * ("YYYY-MM-DD") here when the State Council publishes them; an unlisted
 * holiday is treated as a weekday, so the day is priced against DeepSeek's peak
 * card and the router may pick the other side on that basis.
 */
export const DEEPSEEK_HOLIDAYS: readonly string[] = [];

export type Tier = "peak" | "off-peak";

/** Peak if `timestamp` falls in 01:00-04:00 or 06:00-10:00 UTC, Mon-Fri. */
export function isPeak(timestamp: number): boolean {
  const d = new Date(timestamp);
  const day = d.getUTCDay(); // 0 = Sunday
  if (day === 0 || day === 6) return false;
  if (DEEPSEEK_HOLIDAYS.includes(d.toISOString().slice(0, 10))) return false;
  const hour = d.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

/** The tier `timestamp` bills at. */
export function tierAt(timestamp: number): Tier {
  return isPeak(timestamp) ? "peak" : "off-peak";
}

/**
 * The tier to act on right now: the live schedule, unless PI_DEEPSEEK_TIER
 * forces one ("peak" or "off-peak"). The override exists so routing and the
 * footer can be exercised outside the UTC windows without editing code.
 */
export function currentTier(timestamp: number = Date.now()): Tier {
  const forced = process.env.PI_DEEPSEEK_TIER?.trim().toLowerCase();
  if (forced === "peak") return "peak";
  if (forced === "off-peak" || forced === "offpeak") return "off-peak";
  return tierAt(timestamp);
}

/** A physical or virtual model reference, as `provider` + bare `id`. */
export interface ModelRef {
  provider: string;
  id: string;
}

/**
 * The providers that serve this one checkpoint. Every price comparison and
 * cache measurement below is keyed by these names, and `SIDES` is the complete
 * list — the router ranks all of them, so adding a fourth means adding it here
 * and nowhere else.
 */
export type Side = "deepseek" | "deepinfra" | "isoquant";

/** DeepSeek direct — half price off-peak, and the billing baseline. */
export const DEEPSEEK_FLASH: ModelRef = { provider: "deepseek", id: "deepseek-flash" };

/**
 * The same checkpoint (DeepSeek-V4.1-Flash-1214) resold by DeepInfra at a flat
 * rate. Which tier it wins is not declared anywhere — `cheapestSideAt` decides
 * it per request. On the 2026-11-01 cards its list price is 25% cheaper than
 * DeepSeek's peak card on a short prompt and 49% dearer than the off-peak one;
 * the 51% promo is 64% cheaper than peak and 27% cheaper than off-peak. Those
 * figures are for a short prompt — see `CACHE_BANDS` for why the off-peak margin
 * shrinks as the context grows and reverses past 524K.
 */
export const DEEPINFRA_FLASH: ModelRef = {
  provider: "deepinfra",
  // DeepInfra pins one id per checkpoint, unlike DeepSeek direct, so a
  // checkpoint upgrade IS an id change here. -1214 published 2026-12-14 at an
  // identical card (list 0.2 / 0.6 / 0.006, 51% promo) to -1017, which stays
  // listed beside it; this side follows the upgrade rather than the old pin.
  id: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
};

/**
 * DeepInfra list price for that model, USD per 1M tokens (verified 2026-12-14
 * against https://api.deepinfra.com/v1/openai/models, which is public; the 1214
 * card is unchanged from 1017's).
 * DeepInfra bills `list * (1 - discount)`; see `effectiveCost`.
 */
export const DEEPINFRA_LIST: RateSet = { input: 0.2, output: 0.6, cacheRead: 0.006 };

/**
 * The same model (DeepSeek-V4.1-Flash-1214) a third time, resold by IsoQuant as
 * `deepseek-v4.1-flash`. Its 1017 pin (`deepseek-v4.1-flash-1017-fast`) was
 * replaced when IsoQuant moved to 1214, so this side is routable again after the
 * pause in `PAUSED_SIDES` below.
 *
 * That provider is registered by a MACHINE-LOCAL extension
 * (`~/.pi/agent/extensions/isoquant-provider.ts`), not from this repo — the
 * machines sharing this one have no IsoQuant account. So this side exists only
 * where that extension and an IsoQuant credential both do; the router drops it
 * silently everywhere else, the same way it drops DeepInfra on a machine with
 * no DeepInfra key.
 */
export const ISOQUANT_FLASH: ModelRef = {
  provider: "isoquant",
  id: "deepseek-v4.1-flash",
};

/**
 * IsoQuant's card for it, USD per 1M tokens — flat, 24/7, with no cache-write
 * charge. Verified 2026-12-17 against https://api.isoquant.ai/v1/models
 * (public, no key needed), which publishes nano-USD per token: input 60,
 * cached input 5, output 390. (Input and output rose from the 1017 card's
 * 35 / 370 when the 1214 checkpoint arrived; cache reads are unchanged.)
 *
 * The FALLBACK only. The isoquant-provider extension fetches the published card
 * and registers it, and the router ranks on that registered price, so what pi
 * bills and what the router compares are the same figure.
 */
export const ISOQUANT_RATES: RateSet = { input: 0.06, output: 0.39, cacheRead: 0.005 };

/** DeepInfra's discount is a fraction off list: 0.51 -> pay 49%. */
export function effectiveCost(list: RateSet, discount: number): RateSet {
  const factor = 1 - discount;
  return {
    input: list.input * factor,
    output: list.output * factor,
    cacheRead: list.cacheRead * factor,
  };
}

/** Off-peak as a fraction of peak. No catalog field carries the tier. */
export const OFF_PEAK_FACTOR = 0.5;

/**
 * The price pi's catalog lists for `model`, or undefined when it lists none. A
 * zero or missing field is "not priced", never "free": reading it as free would
 * make that side win every ranking.
 */
export function listedRates(model: unknown): RateSet | undefined {
  const cost = (model as { cost?: Partial<RateSet> } | undefined)?.cost;
  if (!cost) return undefined;
  const { input, output, cacheRead } = cost;
  const priced = (rate: unknown): rate is number => typeof rate === "number" && Number.isFinite(rate) && rate > 0;
  return priced(input) && priced(output) && priced(cacheRead) ? { input, output, cacheRead } : undefined;
}

/**
 * DeepSeek's rate card for `tier`, from its `listed` price. The catalog lists the
 * PEAK card, so off-peak is derived from it. That makes a `cost` override in
 * models.json wrong as well as redundant: an off-peak figure there is halved again.
 */
export function deepseekCost(tier: Tier, listed: RateSet = RATES[DEEPSEEK_FLASH.id].peak): RateSet {
  return tier === "peak" ? listed : effectiveCost(listed, 1 - OFF_PEAK_FACTOR);
}

/**
 * How this machine actually spends tokens, as shares of one turn's total token
 * count — the weighting every provider comparison below uses.
 *
 * Measured over 40,374 assistant messages on deepseek-flash across this
 * machine's whole history, with every turn that followed a provider switch
 * dropped — that miss belongs to the router, not to the provider. Reproduce with
 *   measure-token-mix.mjs --provider deepseek
 * which prints 33,303,992 input misses, 9,153,055,326 cache reads and 25,870,415
 * output. Cache reads are 99.4% of every prompt, because a long agent session
 * replays its whole history each turn.
 *
 * This is deliberately the DEEPSEEK baseline, not the mix of the routed
 * workload. DeepInfra re-reads more of the prompt than DeepSeek does, and that
 * difference is priced by `CACHE_BANDS` scaling DeepInfra's input
 * axis. Measuring the mix on DeepInfra traffic instead would put its extra
 * misses in the weighting AND in the multiplier, counting the same penalty
 * twice; the DeepInfra-only figure is 0.0080/0.9890/0.0030, a 2.2x larger input
 * share for exactly that reason.
 *
 * Token shares and SPEND shares are wildly different, and only the token
 * shares belong in a price comparison. On DeepSeek's off-peak card these
 * tokens spend 10.4% on input, 57.2% on cache reads, 32.4% on output — and
 * cache reads are both the heaviest axis and the one the two cards differ most
 * on (DeepInfra list is 2x DeepSeek off-peak there, 1.33x on input and 1.0x on
 * output), so the decision is essentially a cache-read comparison.
 *
 * The old `cheaperOnEveryAxis` rule tested dominance instead: DeepInfra had to
 * be at least as cheap on all three axes. That test is never *wrong*, it is
 * just far too conservative — it demanded a 50% DeepInfra discount where a
 * short prompt's break-even is 37.8%.
 *
 * IsoQuant was measured the same way and deliberately does NOT get a baseline
 * of its own: `--provider isoquant` (13 sessions, measured 2026-11-16) gives
 * 0.33% input, 99.49% cache reads and 0.17% output, against DeepSeek's
 * 0.36 / 99.36 / 0.28. Its output share is ~40% lower, which is the workload
 * (the fast tier gets the long tool-heavy sessions) rather than the provider,
 * and a per-provider mix would make the three cards incomparable. One baseline;
 * the only thing measured per side is CACHE_BANDS below.
 */
export const TOKEN_MIX: RateSet = {
  input: 0.003615,
  cacheRead: 0.993578,
  output: 0.002808,
};

/**
 * One band of `CACHE_BANDS`.
 */
export interface CacheBand {
  /** Largest prompt this band covers, in tokens. */
  upTo: number;
  /**
   * DeepSeek's cache-miss share of the prompt, measured in this band. This has
   * to be band-local: it falls 55x from 3.3% at short prompts to 0.06% past
   * 524K, because a long prompt is mostly one fixed prefix being replayed.
   * Substituting the aggregate `TOKEN_MIX.input` here is what makes an earlier
   * version of this table price both sides wrongly at the top.
   */
  deepseekMiss: number;
  /**
   * Every other side's miss share ÷ DeepSeek's, measured in this band. A side
   * at 1.0 caches exactly as well as DeepSeek direct; above 1.0 re-reads more
   * of the prompt than DeepSeek would have.
   */
  ratios: Record<Exclude<Side, "deepseek">, number>;
}

/**
 * Every side's cache behaviour as a function of CONTEXT SIZE — the measurement
 * the router's provider choice rests on.
 *
 * DeepSeek caches KV state on disk, which is what makes a huge prefix cheap to
 * keep resident; DeepInfra's cache is best-effort and memory-resident, so a long
 * context is what it evicts first. Measured over every same-provider turn pair
 * whose previous turn was under 60 seconds away, so elapsed time cannot explain
 * the difference:
 *
 *   prompt size    DeepSeek      DeepInfra     IsoQuant     ratio DI   ratio IQ
 *   0-65K          1 per 29      1 per 30      1 per 24      0.99x      1.23x
 *   65K-131K       1 per 115     1 per 107     1 per 154     1.08x      0.75x
 *   131K-262K      1 per 385     1 per 185     1 per 471     2.07x      0.82x
 *   262K-524K      1 per 840     1 per 256     1 per 1090    3.29x      0.77x
 *   524K-1M        1 per 1675    1 per 85      1 per 1981   19.82x      0.85x
 *
 * Read the direction, not just the size: DeepSeek's cache gets *better* as the
 * prompt grows, DeepInfra's gets worse, and IsoQuant tracks DeepSeek closely —
 * a touch worse at short prompts (1.23x, on the thinnest sample in the table), a
 * little better from 65K up. That is what a router forwarding to the same
 * upstream checkpoint should look like, and it is why IsoQuant's card wins or
 * loses on PRICE at every size: its cache never becomes the argument. The old
 * single 1.87 scalar was a fair average over a workload that lives around 160K
 * tokens, and wrong by 2x at short prompts and by 9x at the top.
 *
 * Reproduce with `measure-token-mix.mjs --penalty`, which prints the turn counts
 * so a thin band is visible. Re-measured 2026-11-16, which moved the DeepInfra
 * columns off a smaller sample (1.02/1.18/2.23/2.66/19.8) — most of all
 * 2.66x -> 3.29x at 262K-524K, now on 3,952 turns. The 524K-1M DeepInfra row
 * still rests on far fewer turns than the rest (91) against DeepSeek's 820, so
 * its ratio is indicative; that band lands near parity either way, which is why
 * the router stops preferring DeepInfra there. IsoQuant's columns rest on
 * 144 / 400 / 384 / 469 / 255 warm turns — thin at the bottom, solid through
 * the middle, and no claim beyond what those counts support.
 */
export const CACHE_BANDS: readonly CacheBand[] = [
  { upTo: 65_000, deepseekMiss: 0.032821, ratios: { deepinfra: 0.99, isoquant: 1.23 } },
  { upTo: 131_000, deepseekMiss: 0.008614, ratios: { deepinfra: 1.08, isoquant: 0.75 } },
  { upTo: 262_000, deepseekMiss: 0.002592, ratios: { deepinfra: 2.07, isoquant: 0.82 } },
  { upTo: 524_000, deepseekMiss: 0.001189, ratios: { deepinfra: 3.29, isoquant: 0.77 } },
  { upTo: Number.POSITIVE_INFINITY, deepseekMiss: 0.000597, ratios: { deepinfra: 19.82, isoquant: 0.85 } },
];

/**
 * The band that covers a prompt of `promptTokens`, or the smallest one when the
 * size is unknown. Unknown means "the first request of a session", which really
 * is short, so this never invents a penalty for a context that does not exist.
 */
export function cacheBandAt(promptTokens?: number): CacheBand {
  const first = CACHE_BANDS[0];
  // Only a missing or unreadable size is "unknown". Infinity is a real answer —
  // the last band covers it — and falls through the loop below.
  if (promptTokens === undefined || Number.isNaN(promptTokens)) return first;
  for (const band of CACHE_BANDS) {
    if (promptTokens <= band.upTo) return band;
  }
  return CACHE_BANDS[CACHE_BANDS.length - 1];
}

/**
 * The share of a prompt of `promptTokens` that `side` bills as a cache MISS —
 * the share its card is actually charged on. DeepSeek is the baseline the
 * other sides are measured against; each of them is that share times its ratio.
 *
 * Miss share and cache-read share are complements here too, so a side that
 * re-reads more of the prompt also collects less cache-read revenue on the same
 * turn. That is the whole of the cache comparison.
 */
export function missShareAt(side: Side, promptTokens?: number): number {
  const band = cacheBandAt(promptTokens);
  if (side === "deepseek") return band.deepseekMiss;
  return band.deepseekMiss * band.ratios[side];
}

/** Share of a turn's tokens that is prompt rather than output. */
const PROMPT_SHARE = 1 - TOKEN_MIX.output;

/**
 * Price of 1M tokens of this usage at `rates`, given the share of the prompt
 * that is a cache MISS, in USD. Miss share and cache-read share are
 * complements, so a provider that re-reads more of the prompt also collects
 * less cache-read revenue on the same turn.
 */
export function priceAtMissShare(rates: RateSet, missShare: number): number {
  return (
    PROMPT_SHARE * missShare * rates.input +
    PROMPT_SHARE * (1 - missShare) * rates.cacheRead +
    TOKEN_MIX.output * rates.output
  );
}

/**
 * Price of 1M tokens of this usage at `rates`, at this machine's AGGREGATE mix —
 * the number to quote when no prompt size is in play. `inputMultiplier` scales
 * the aggregate miss share, which is how a side whose cache differs is priced
 * when the size is unknown. Per *billion* tokens (x1e3):
 *
 *   DeepSeek off-peak   $5.21     DeepInfra list  (aggregate)  $8.37
 *   DeepSeek peak      $10.41    DeepInfra @51%  (aggregate)  $4.10
 *   IsoQuant           $6.28
 *
 * A summary, not a substitute for `priceSide`: it holds DeepSeek's miss share at
 * 0.36% when a 524K prompt's is 0.06% and a 30K prompt's is 3.3%.
 */
export function blendedPrice(rates: RateSet, inputMultiplier = 1): number {
  return priceAtMissShare(rates, TOKEN_MIX.input * inputMultiplier);
}

/**
 * Whether `candidate` costs less than `baseline` at this machine's aggregate
 * mix. Replaces the old every-axis test, which demanded a 50% discount against
 * a 37.8% break-even for a short prompt.
 */
export function cheaperOnMyMix(
  candidate: RateSet,
  baseline: RateSet,
  candidateInputMultiplier = 1,
): boolean {
  return blendedPrice(candidate, candidateInputMultiplier) < blendedPrice(baseline);
}

/**
 * What one side would charge for 1M tokens of this usage at `promptTokens`, in
 * USD: `rates` priced at the cache behaviour measured for that side in that
 * band. This is what a request costs, and the number a comparison uses.
 *
 * The side has to be named, because the miss share is a property of the
 * provider — pricing a card at DeepSeek's miss share is exactly the mistake the
 * bands exist to avoid. `priceAtMissShare` stays available for arithmetic that
 * really is about one card in isolation.
 */
export function priceSide(side: Side, rates: RateSet, promptTokens?: number): number {
  return priceAtMissShare(rates, missShareAt(side, promptTokens));
}

/**
 * One band of `LATENCY_BANDS`: each side's wall-clock milliseconds per output
 * token for prompts up to `upTo` tokens.
 */
export interface LatencyBand {
  upTo: number;
  msPerOutputToken: Record<Side, number>;
}

/**
 * How long each side keeps a turn waiting, as a function of CONTEXT SIZE — the
 * second input the router ranks by, beside price.
 *
 * Median `durationMs / output` over completed turns with 200+ output tokens,
 * 2026-11-13 to 2026-11-27 (two weeks, 20,552 turns). A whole-request rate, so
 * queueing, prefill and reasoning are in it — it is what a person waits, not
 * the decoder's speed:
 *
 *   prompt size    DeepSeek      DeepInfra      IsoQuant
 *   0-65K          5.5 (15)      9.7 (2906)     4.6 (999)
 *   65K-131K       7.8 (14)     10.0 (4911)     4.4 (2720)
 *   131K-262K      8.3 (142)    10.1 (2302)     5.2 (3650)
 *   262K-524K      8.8 (272)    11.4 (632)      7.5 (1675)
 *   524K-1M        9.5 (42)     12.4 (12)      13.3 (260)
 *
 * IsoQuant answers in about half DeepInfra's time below 524K, and DeepSeek
 * direct is the fastest side past it. DeepSeek's two short bands and
 * DeepInfra's top band rest on very few turns, so read them as indicative.
 * Reproduce with `measure-token-mix.mjs --latency --since <date>`; unlike
 * `CACHE_BANDS`, re-measure on a recent window, because a provider's speed
 * moves with its load far faster than its cache design does.
 *
 * Same `upTo` boundaries as `CACHE_BANDS`, so one prompt size picks the same
 * band in both tables.
 */
export const LATENCY_BANDS: readonly LatencyBand[] = [
  { upTo: 65_000, msPerOutputToken: { deepseek: 5.5, deepinfra: 9.7, isoquant: 4.6 } },
  { upTo: 131_000, msPerOutputToken: { deepseek: 7.8, deepinfra: 10.0, isoquant: 4.4 } },
  { upTo: 262_000, msPerOutputToken: { deepseek: 8.3, deepinfra: 10.1, isoquant: 5.2 } },
  { upTo: 524_000, msPerOutputToken: { deepseek: 8.8, deepinfra: 11.4, isoquant: 7.5 } },
  { upTo: Number.POSITIVE_INFINITY, msPerOutputToken: { deepseek: 9.5, deepinfra: 12.4, isoquant: 13.3 } },
];

/** The latency band covering `promptTokens`; the smallest when unknown, as for cache. */
export function latencyBandAt(promptTokens?: number): LatencyBand {
  if (promptTokens === undefined || Number.isNaN(promptTokens)) return LATENCY_BANDS[0];
  return LATENCY_BANDS.find((band) => promptTokens <= band.upTo) ?? LATENCY_BANDS[LATENCY_BANDS.length - 1];
}

/**
 * What an hour of waiting on the model is worth, in USD — the exchange rate that
 * puts latency and price in one number.
 *
 * The price gaps between these three cards are fractions of a cent per million
 * tokens, while the speed gap is seconds per million: at 131K-262K, choosing
 * IsoQuant over DeepInfra's 51% promo costs $0.0019 per 1M tokens and saves
 * 13.8 s. The break-even is ~$0.51/hour, so any rate above that hands the
 * measured faster side the request, and price still decides between sides of
 * similar speed. $5/hour is deliberately modest next to what a person's hour
 * costs; it is a knob, not a measurement.
 *
 * `PI_ROUTER_VALUE_OF_TIME` overrides it (USD per hour). `0` restores the
 * price-only ranking.
 */
export const DEFAULT_VALUE_OF_TIME_USD_PER_HOUR = 5;

export function valueOfTimeUsdPerHour(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PI_ROUTER_VALUE_OF_TIME?.trim();
  if (!raw) return DEFAULT_VALUE_OF_TIME_USD_PER_HOUR;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_VALUE_OF_TIME_USD_PER_HOUR;
}

/**
 * Seconds of waiting per 1M tokens of this machine's usage on `side`: the
 * `TOKEN_MIX.output` share of those tokens, times the side's measured rate.
 */
export function waitSecondsPerMillion(side: Side, promptTokens?: number): number {
  return (TOKEN_MIX.output * 1_000_000 * latencyBandAt(promptTokens).msPerOutputToken[side]) / 1000;
}

/**
 * What one side costs for 1M tokens of this usage once its wait is priced in, in
 * USD: `priceSide` plus `waitSecondsPerMillion` at `valuePerHour`. This is the
 * number the router ranks by; `priceSide` stays the number a bill is checked
 * against.
 */
export function scoreSide(
  side: Side,
  rates: RateSet,
  promptTokens?: number,
  valuePerHour: number = valueOfTimeUsdPerHour(),
): number {
  return priceSide(side, rates, promptTokens) + (waitSecondsPerMillion(side, promptTokens) * valuePerHour) / 3600;
}

/** One candidate: a side and the card it is currently billing at. */
export interface Quote {
  side: Side;
  rates: RateSet;
}

/**
 * The cheapest side at a prompt of `promptTokens` among `quotes`, or undefined
 * for an empty list. This is the comparison that decides a request — three
 * cards priced at their own measured cache behaviour, not two.
 *
 * The router needs more than the winner: a fallback order to walk when the
 * cheapest side has no credential this session. It therefore ranks the same
 * quotes with `priceSide` and takes them in order; this function answers the
 * single question — which card would win here — that a test or a reader asks.
 * Ties keep the earlier entry, so a caller that lists DeepSeek first keeps the
 * baseline on an exact draw.
 */
export function cheapestSideAt(quotes: readonly Quote[], promptTokens?: number): Side | undefined {
  let cheapest: { side: Side; price: number } | undefined;
  for (const quote of quotes) {
    const price = priceSide(quote.side, quote.rates, promptTokens);
    if (cheapest === undefined || price < cheapest.price) cheapest = { side: quote.side, price };
  }
  return cheapest?.side;
}

/**
 * The side the router would pick at `promptTokens` among `quotes`: the lowest
 * `scoreSide`, price and wait together. `cheapestSideAt` with time priced in;
 * at `valuePerHour` 0 the two agree. Ties keep the earlier entry.
 */
export function bestSideAt(
  quotes: readonly Quote[],
  promptTokens?: number,
  valuePerHour: number = valueOfTimeUsdPerHour(),
): Side | undefined {
  let best: { side: Side; score: number } | undefined;
  for (const quote of quotes) {
    const score = scoreSide(quote.side, quote.rates, promptTokens, valuePerHour);
    if (best === undefined || score < best.score) best = { side: quote.side, score };
  }
  return best?.side;
}

/** The virtual model that routes between them. */
export const ROUTER: ModelRef = { provider: "deepseek", id: "deepseek-flash-auto" };

/** Every side, in fallback order. */
export const SIDES: readonly Side[] = ["deepseek", "deepinfra", "isoquant"];

/**
 * Sides declared above but not routed to, with the reason.
 *
 * A paused side is not deleted: its `ModelRef` and rate card still resolve, so a
 * session resumed from before the pause still prices each landed turn on the
 * side that actually answered it. What changes is candidacy — `quotesAt` leaves
 * it out of the ranking and `orderFrom` will not re-promote it as sticky, so no
 * new request is sent there.
 *
 * Empty today: IsoQuant came back on DeepSeek-V4.1-Flash-1214 with
 * `ISOQUANT_FLASH.id` bumped to `deepseek-v4.1-flash` on 2026-12-17. Pause a
 * side again by listing it here (and keep its `ModelRef` and rate card, so
 * landed turns on old sessions still price correctly).
 */
export const PAUSED_SIDES: readonly Side[] = [];

/** Display name of each side, for the footer label. */
export const PROVIDER_LABEL: Record<string, string> = {
  deepseek: "DeepSeek",
  deepinfra: "DeepInfra",
  isoquant: "IsoQuant",
};

/** The model reference for `side`. */
export function refFor(side: Side): ModelRef {
  if (side === "deepseek") return DEEPSEEK_FLASH;
  if (side === "deepinfra") return DEEPINFRA_FLASH;
  return ISOQUANT_FLASH;
}

/** Which side `ref` is, or undefined when it is neither (or no ref at all). */
export function sideOf(ref: ModelRef | undefined): Side | undefined {
  if (!ref) return undefined;
  return SIDES.find((side) => {
    const known = refFor(side);
    return known.provider === ref.provider && known.id === ref.id;
  });
}

/** Whether `ref` is one of the sides the router swaps between. */
export function isRouted(ref: ModelRef | undefined): boolean {
  return sideOf(ref) !== undefined;
}
