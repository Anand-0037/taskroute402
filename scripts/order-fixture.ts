import { database } from "../server/orders";

// Integration setup for tests that begin after a buyer has already settled.
export async function confirmFixturePayment(id: string, transaction: string) {
  return (await (await database()).query(
    "UPDATE taskroute_orders SET status='paid',settlement_verified=true WHERE id=$1 AND payment_tx=$2 AND status='settling' RETURNING *",
    [id, transaction],
  )).rows[0];
}
