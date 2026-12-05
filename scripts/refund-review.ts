import { parseArgs } from "node:util";
import { database } from "../server/orders";
import { inspectRefundEvidence, replaceFailedRefund } from "../server/refunds";
import { workerWallet } from "../server/worker";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { "broadcast-testnet-refund": { type: "boolean" } },
  });
  const [action, orderId, ...extra] = positionals;
  if (extra.length || !orderId || !["inspect", "replace"].includes(action) ||
      (action === "inspect" && values["broadcast-testnet-refund"])) {
    throw Error("Use inspect <order ID> or replace <order ID> --broadcast-testnet-refund.");
  }
  if (action === "replace" && !values["broadcast-testnet-refund"]) {
    throw Error("Replacement signs and broadcasts on Hedera testnet. Review with inspect, then pass --broadcast-testnet-refund explicitly.");
  }
  const seller = process.env.HEDERA_SELLER_ACCOUNT_ID ?? "";
  if (!/^0[.]0[.][1-9][0-9]*$/.test(seller)) throw Error("Configure the Hedera testnet seller account.");
  const db = await database();
  try {
    const result = action === "inspect" ? await inspectRefundEvidence(orderId, seller) : await replaceFailedRefund(orderId, workerWallet());
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await db.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Refund review failed.");
  process.exitCode = 1;
});
