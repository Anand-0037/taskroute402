import { evmReceiptMessage, verifyEvmReceiptProof } from "../server/evm-checkout";
import { accessToken, findEvmIntent, findOrder } from "../server/orders";
import { saveOrderReceipt } from "./order-receipt";

async function main() {
  const [action, argument, issuedAt, signature, ...extra] = process.argv.slice(2);
  const challenge = action === "--evm-message";
  const recover = action === "--evm-proof";
  if (extra.length || (challenge && (issuedAt || signature)) || (!challenge && !recover && argument)) {
    throw Error("Use <order ID>, --evm-message <order ID>, or --evm-proof <order ID> <issuedAt> <signature>.");
  }
  const order = await findOrder((challenge || recover ? argument : action) ?? "");
  if (!order?.settlement_verified) throw Error("No confirmed order was found.");
  const intent = await findEvmIntent(order.id);
  if (intent?.treasury_method !== "evm") {
    if (challenge || recover) throw Error("This order was not prepared with MetaMask.");
    return console.log("Private order receipt: " + await saveOrderReceipt(order.id, accessToken(order)));
  }

  const origin = URL.parse(process.env.TASKROUTE_ORIGIN ?? "");
  if (!intent.evm_buyer || !order.payment_tx || !origin ||
      origin.protocol !== "https:" || origin.href !== origin.origin + "/") {
    throw Error("The verified MetaMask preparation or public HTTPS origin is unavailable.");
  }
  if (challenge) {
    const issued = new Date().toISOString();
    console.log(JSON.stringify({ issuedAt: issued, message: evmReceiptMessage(origin.origin, order.id, order.payment_tx, issued) }, null, 2));
    return;
  }
  if (!recover || !issuedAt || !signature ||
      !verifyEvmReceiptProof(intent.evm_buyer, origin.origin, order.id, order.payment_tx, issuedAt, signature)) {
    throw Error("Use a fresh message signed by the original prepared MetaMask wallet.");
  }
  console.log("Private order receipt: " + await saveOrderReceipt(order.id, accessToken(order), origin.origin,
    order.market_plan?.conditionalVerification));
}

main().then(() => process.exit(0), (error: unknown) => {
  console.error(error instanceof Error ? error.message : "Could not export the testnet order receipt.");
  process.exit(1);
});
