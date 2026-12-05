import { listSupplierReviews } from "../server/orders";
import { reconcileSupplierReview } from "../server/refunds";

async function main() {
  const seller = process.env.HEDERA_SELLER_ACCOUNT_ID;
  if (!seller || !/^0\.0\.[1-9]\d*$/.test(seller)) throw Error("Configure the Hedera testnet seller account.");
  const [id, ...extra] = process.argv.slice(2);
  if (extra.length || (id && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))) {
    throw Error("Usage: npm run supplier:review -- [order-id]");
  }
  const reviews = await listSupplierReviews(seller, id);
  if (!id) {
    console.log(JSON.stringify(reviews.map(row => ({
      orderId: row.id, transaction: row.supplier_tx, provider: row.supplier_provider,
    })), null, 2));
    return;
  }
  const [review] = reviews;
  if (!review) throw Error("No unresolved supplier transaction found for that order and seller.");
  console.log(await reconcileSupplierReview(seller, review));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Supplier review failed.");
  process.exitCode = 1;
});
