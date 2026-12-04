import { setTimeout as delay } from "node:timers/promises";
import { runSupplierWorkerOnce, workerWallet } from "../server/worker";
import { recoverStaleFulfillment } from "../server/orders";
import { runRefundWorkerOnce } from "../server/refunds";

async function main() {
  const wallet = workerWallet();
  const once = process.argv.includes("--once");
  let stopping = false;
  process.once("SIGINT", () => { stopping = true; });
  process.once("SIGTERM", () => { stopping = true; });

  do {
    try {
      await recoverStaleFulfillment(wallet.account);
      if (await runSupplierWorkerOnce(wallet)) console.info("Processed one confirmed testnet order.");
      if (!stopping && await runRefundWorkerOnce(wallet)) console.info("Processed one testnet refund or reconciliation.");
    } catch {
      if (once) throw new Error("Could not process the testnet order. Check local order storage.");
      console.error("Order storage could not complete the worker pass. Waiting before checking the queue again.");
      if (!stopping) await delay(4000);
    }
    if (!once && !stopping) await delay(2000);
  } while (!once && !stopping);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "The testnet worker could not start.");
  process.exitCode = 1;
});
