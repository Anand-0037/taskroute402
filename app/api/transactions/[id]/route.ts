import { supplierTransactionKey } from "@/server/worker-supplier";

export const runtime = "nodejs";

export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const key = supplierTransactionKey(id);
  if (!key) return Response.json({ message: "Invalid transaction ID." }, { status: 400 });
  try {
    const response = await fetch("https://testnet.mirrornode.hedera.com/api/v1/transactions/" + key, {
      redirect: "error", signal: AbortSignal.timeout(5500), cache: "no-store",
    });
    if (response.ok) {
      const records: { transaction_id: string; consensus_timestamp: string; result?: string; nonce?: number }[] =
        (await response.json()).transactions;
      const consensus = records?.find((row) => row.transaction_id === key && row.result === "SUCCESS" &&
        !row.nonce && /^\d{9,12}\.\d{9}$/.test(row.consensus_timestamp))?.consensus_timestamp;
      if (consensus) return Response.redirect("https://hashscan.io/testnet/transaction/" + consensus, 307);
    }
    return Response.json({ message: "This transaction is not indexed yet. Check again shortly." }, { status: 404 });
  } catch {
    return Response.json({ message: "The testnet explorer is unavailable." }, { status: 503 });
  }
}
