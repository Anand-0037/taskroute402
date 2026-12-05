import { database, findOrder, reconcileNativePayment } from "../server/orders";

async function main() {
  const seller = process.env.HEDERA_SELLER_ACCOUNT_ID ?? "";
  if (!/^0[.]0[.][1-9][0-9]*$/.test(seller)) throw Error("Set the Hedera testnet seller account.");
  const [mode, id, ...rest] = process.argv.slice(2);
  if (rest.length || (mode !== "--list" && mode !== "--order") || (mode === "--list" && id)) {
    throw Error("Use --list or --order <order ID>.");
  }
  const db = await database();
  try {
    if (mode === "--list") {
      const { rows } = await db.query(
        "SELECT id,payment_tx,buyer_payment_resolution FROM taskroute_orders " +
        "WHERE pay_to=$1 AND buyer_payment_resolution='operator_review' AND NOT settlement_verified " +
        "ORDER BY updated_at LIMIT 100", [seller],
      );
      console.log(JSON.stringify(rows, null, 2));
      return;
    }
    const order = id ? await findOrder(id) : null;
    if (!order || order.pay_to !== seller || order.buyer_payment_resolution !== "operator_review") {
      throw Error("No unresolved buyer settlement was found for this seller and order.");
    }
    const observed = await reconcileNativePayment(order, true);
    console.log(JSON.stringify({ orderId: order.id, status: observed.status,
      paymentResolution: observed.buyer_payment_resolution ?? "confirmed" }, null, 2));
  } finally {
    await db.end();
  }
}

main().catch((cause: unknown) => {
  console.error(cause instanceof Error ? cause.message : "Buyer settlement review failed.");
  process.exitCode = 1;
});
