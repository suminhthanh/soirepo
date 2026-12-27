export interface AiRates {
  input_microusd_per_1k: number;
  cached_input_microusd_per_1k: number;
  cache_write_microusd_per_1k: number;
  output_microusd_per_1k: number;
  daily_budget_usd: number;
}

function nonNegativeNumber(value: string | undefined, name: string): number {
  if (value === undefined || value.trim() === "" || !/^\d+(?:\.\d+)?$/.test(value)) throw new Error(`MISSING_OR_INVALID_${name}`);
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`MISSING_OR_INVALID_${name}`);
  return number;
}

export function readRates(env: Record<string, string | undefined>): AiRates {
  return {
    input_microusd_per_1k: nonNegativeNumber(env.AI_INPUT_MICROUSD_PER_1K, "AI_INPUT_MICROUSD_PER_1K"),
    cached_input_microusd_per_1k: nonNegativeNumber(env.AI_CACHED_INPUT_MICROUSD_PER_1K, "AI_CACHED_INPUT_MICROUSD_PER_1K"),
    cache_write_microusd_per_1k: nonNegativeNumber(env.AI_CACHE_WRITE_MICROUSD_PER_1K, "AI_CACHE_WRITE_MICROUSD_PER_1K"),
    output_microusd_per_1k: nonNegativeNumber(env.AI_OUTPUT_MICROUSD_PER_1K, "AI_OUTPUT_MICROUSD_PER_1K"),
    daily_budget_usd: nonNegativeNumber(env.DAILY_AI_BUDGET_USD, "DAILY_AI_BUDGET_USD")
  };
}

export function priceUsage(rates: AiRates, usage: { input_tokens: number; output_tokens: number; input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } }): number | null {
  const cached = usage.input_tokens_details?.cached_tokens ?? 0;
  const cacheWrite = usage.input_tokens_details?.cache_write_tokens ?? 0;
  if (![usage.input_tokens, usage.output_tokens, cached, cacheWrite].every((value) => Number.isSafeInteger(value) && value >= 0) || cached + cacheWrite > usage.input_tokens) return null;
  const regular = usage.input_tokens - cached - cacheWrite;
  return Math.ceil(regular / 1000 * rates.input_microusd_per_1k) + Math.ceil(cached / 1000 * rates.cached_input_microusd_per_1k) + Math.ceil(cacheWrite / 1000 * rates.cache_write_microusd_per_1k) + Math.ceil(usage.output_tokens / 1000 * rates.output_microusd_per_1k);
}
