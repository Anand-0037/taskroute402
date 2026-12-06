import { inspectEvmDeposits, recoverEvmDeposit } from "../server/evm-checkout";
import { database } from "../server/orders";
import { refundReceipt } from "../server/refunds";
import { supplierTransactionKey } from "../server/worker-supplier";

type Transfer = {
  transaction_id: string;
  evm_hash: string;
  order_id: string;
  buyer: string;
  amount: string;
  consensus_at: string;
  refund_tx: string | null;
};

async function main() {
  const seller = process.env.HEDERA_SELLER_ACCOUNT_ID ?? "";
  if (!/^0[.]0[.][1-9][0-9]*$/.test(seller)) throw Error("Set the Hedera testnet seller account.");
  const [action, deposit, refund, ...rest] = process.argv.slice(2);
  if (rest.length || !["--list", "--find-deposits", "--recover", "--confirm-refund"].includes(action)) {
    throw Error("Use --list, --find-deposits <from UTC> <to UTC>, --recover <transaction ID or hash>, or --confirm-refund <deposit ID> <refund ID>.");
  }
  if (action === "--find-deposits") {
    if (!deposit || !refund) throw Error("Specify the beginning and end of the UTC search window.");
    console.log(JSON.stringify(await inspectEvmDeposits(seller, deposit, refund), null, 2));
    return;
  }
  const db = await database();
  try {
    if (action === "--recover") {
      if (!deposit || refund) throw Error("Specify one original transaction ID or hash.");
      console.log(JSON.stringify(await recoverEvmDeposit(seller, deposit), null, 2));
      return;
    }
    if (action === "--list" && !deposit && !refund) {
      const { rows } = await db.query<Transfer>(
        "SELECT transaction_id,evm_hash,order_id,buyer,amount,consensus_at,refund_tx FROM taskroute_evm_unmatched " +
        "WHERE seller=$1 AND resolved_at IS NULL ORDER BY recorded_at LIMIT 100", [seller],
      );
      console.log(JSON.stringify(rows, null, 2));
      return;
    }
    if (action !== "--confirm-refund" || !deposit || !refund) throw Error("Invalid reconciliation command.");
    const tx = supplierTransactionKey(refund);
    const depositId = supplierTransactionKey(deposit);
    if (!tx || !depositId || !tx.startsWith(seller + "-") || tx === depositId) throw Error("Invalid transaction references.");
    const { rows: [item] } = await db.query<Transfer>(
      "SELECT buyer,amount,refund_tx FROM taskroute_evm_unmatched WHERE seller=$1 AND transaction_id=$2", [seller, depositId],
    );
    if (!item) throw Error("Unmatched deposit was not recorded by TaskRoute.");
    if (item.refund_tx === tx) return;
    if (item.refund_tx !== null) throw Error("This deposit already has a different refund.");
    const response = await fetch("https://testnet.mirrornode.hedera.com/api/v1/transactions/" + tx, {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(6000),
    });
    const verified = refundReceipt(response.ok ? await response.json() : null, tx, seller, item.buyer, item.amount);
    if (verified.status !== "confirmed") throw Error("No exact settled testnet refund could be verified.");
    const result = await db.query(
      "UPDATE taskroute_evm_unmatched SET refund_tx=$3,refund_fee=$4,resolved_at=now() " +
      "WHERE seller=$1 AND transaction_id=$2 AND resolved_at IS NULL " +
      "AND NOT EXISTS (SELECT 1 FROM taskroute_orders WHERE refund_tx=$3)", [seller, depositId, tx, verified.fee],
    );
    if (result.rowCount !== 1) throw Error("Refund is already assigned or this deposit was resolved.");
    console.log("Existing testnet refund reconciled. No transaction was signed or sent.");
  } finally {
    await db.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Reconciliation failed.");
  process.exitCode = 1;
});
