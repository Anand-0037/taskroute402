import { paymentNetwork } from "../lib/capabilities";
import { orderDatabasePool, readCheckoutControl, setCheckoutPaused } from "../server/orders";

async function main() {
  const [action, ...extra] = process.argv.slice(2);
  if (extra.length || (action !== "status" && action !== "pause" && action !== "resume")) {
    console.error("Usage: npm run checkout:control -- status|pause|resume");
    process.exitCode = 2;
    return;
  }

  const seller = process.env.HEDERA_SELLER_ACCOUNT_ID;
  if (!process.env.DATABASE_URL || !seller || !/^0\.0\.[1-9]\d*$/.test(seller) ||
      (process.env.HEDERA_NETWORK !== undefined && process.env.HEDERA_NETWORK !== paymentNetwork)) {
    console.error("Configure the checkout database and its Hedera Testnet seller account.");
    process.exitCode = 2;
    return;
  }

  const pool = orderDatabasePool();
  try {
    if (action !== "status") await setCheckoutPaused(seller, action === "pause");
    console.log(JSON.stringify({ network: paymentNetwork, seller, ...await readCheckoutControl(seller) }, null, 2));
  } catch {
    console.error("Could not verify checkout control in the database. Check status before changing traffic.");
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

void main();
