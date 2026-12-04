import { accessToken, findOrder } from "../server/orders";
import { saveOrderReceipt } from "./order-receipt";

async function main() {
  const order = await findOrder(process.argv[2] ?? "");
  if (!order?.settlement_verified) throw Error("No confirmed order was found.");
  console.log("Private order receipt: " + await saveOrderReceipt(order.id, accessToken(order)));
}

main().then(() => process.exit(0), (error: unknown) => {
  console.error(error instanceof Error ? error.message : "Could not export the testnet order receipt.");
  process.exit(1);
});
