import type { CapabilityNetwork } from "../lib/capabilities";

const mirrors: Record<CapabilityNetwork, string> = {
  "hedera:testnet": "https://testnet.mirrornode.hedera.com",
  "hedera:mainnet": "https://mainnet-public.mirrornode.hedera.com",
};

export function isNetworkExchangeRateTask(task: string) {
  return /\b(?:hedera|hbar)\b/i.test(task) && /\b(?:network exchange rate|fee conversion)\b/i.test(task);
}

export async function networkExchangeRate(network: CapabilityNetwork) {
  const source = mirrors[network] + "/api/v1/network/exchangerate";
  const response = await fetch(source, {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3500),
  });
  if (!response.ok) throw Error("Hedera Mirror Node unavailable");
  const rate = (await response.json())?.current_rate;
  if (!Number.isSafeInteger(rate?.cent_equivalent) || rate.cent_equivalent <= 0 ||
      !Number.isSafeInteger(rate?.hbar_equivalent) || rate.hbar_equivalent <= 0 ||
      !Number.isSafeInteger(rate?.expiration_time) || rate.expiration_time <= Date.now() / 1000 ||
      rate.expiration_time > 8_640_000_000_000) throw Error("Invalid Hedera exchange rate");
  return {
    usdPerHbar: (rate.cent_equivalent / rate.hbar_equivalent / 100).toFixed(8),
    expiresAt: new Date(rate.expiration_time * 1000).toISOString(),
    source,
  };
}
