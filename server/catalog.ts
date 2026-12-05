import { paymentNetwork, type CapabilityNetwork } from "../lib/capabilities";

const catalogs: Record<CapabilityNetwork, string> = {
  "hedera:testnet": "https://api.testnet.blocky402.com/discovery/resources",
  "hedera:mainnet": "https://api.blocky402.com/discovery/resources",
};
const columns = ["endpoint", "method", "network", "asset", "amount_atomic", "description"] as const;
const limit = 100;

export function isCatalogTask(task: string) {
  return /\bx\s*402\b|\bx\s*four\s*zero\s*two\b/i.test(task) &&
    /\bcsv\b/i.test(task) && /\b(list|export|find|catalog|directory)\b/i.test(task);
}

function cell(value: string) {
  // Descriptions come from third parties. Keep spreadsheet software from evaluating formulas.
  const clean = value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 500);
  const safe = /^[=+@-]/.test(clean) ? "'" + clean : clean;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export async function catalogCsv(network: CapabilityNetwork = paymentNetwork) {
  const rows = new Map<string, string>();
  let total = 0;
  for (let offset = 0; offset === 0 || offset < total; offset += limit) {
    const response = await fetch(catalogs[network] + "?limit=" + limit + "&offset=" + offset, {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3500),
    });
    if (!response.ok) throw Error("Blocky402 catalog unavailable");
    const page = await response.json();
    total = page?.pagination?.total;
    if (!Array.isArray(page?.items) || !Number.isSafeInteger(total) || total < 0 || total > 500 ||
        (offset < total && !page.items.length)) throw Error("Unexpected Blocky402 catalog metadata");
    for (const item of page.items) {
      if (typeof item?.resource !== "string" || !/^https:\/\//i.test(item.resource) || !Array.isArray(item.accepts)) continue;
      const method = item.extensions?.bazaar?.info?.input?.method;
      const description = typeof item.description === "string" ? item.description : "";
      for (const terms of item.accepts) {
        if (terms?.network !== network || typeof terms.asset !== "string" ||
            typeof terms.amount !== "string" || !/^\d+$/.test(terms.amount)) continue;
        const fields = [item.resource, typeof method === "string" ? method : "",
          terms.network, terms.asset, terms.amount, description];
        const key = fields.slice(0, 5).join("|");
        if (!rows.has(key)) rows.set(key, fields.map(cell).join(","));
      }
    }
  }
  return { csv: [columns.join(","), ...rows.values()].join("\r\n") + "\r\n", offers: rows.size };
}
