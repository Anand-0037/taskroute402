import { setTimeout as delay } from "node:timers/promises";
import { capabilityNetworks } from "../lib/capabilities";
import { refreshCatalog } from "../server/catalog";

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args[0] && args[0] !== "--watch")) throw Error("Usage: npm run catalog:refresh -- [--watch]");
  let running = true;
  const controller = new AbortController();
  const stop = () => { running = false; controller.abort(); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  do {
    const reports = await Promise.all(capabilityNetworks.map(async (network) => {
      const result = await refreshCatalog(network);
      return { network, observedAt: result.observedAt, offers: result.listings.length, partial: result.partial, sources: result.sources };
    }));
    console.log(JSON.stringify(reports, null, 2));
    if (!args.length || !running) break;
    await delay(60_000, undefined, { signal: controller.signal }).catch(() => undefined);
  } while (running);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Supplier discovery failed.");
  process.exitCode = 1;
});
