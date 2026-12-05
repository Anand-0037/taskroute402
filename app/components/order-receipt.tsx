"use client";

import { parseMarketReceipt } from "@/lib/market-receipt";
import type { OrderAccess } from "@/lib/wallet-receipt";

export type OrderStatus = {
  id: string;
  status: string;
  result?: { kind: "text" | "svg" | "image"; content: string };
  failure?: string;
  transaction?: string;
  supplierTransaction?: string;
  refundTransaction?: string;
  amountPaid?: string;
  amountRefunded?: string;
};

const orderLabels: Record<string, string> = {
  quoted: "Quote ready",
  settling: "Waiting for Hedera confirmation",
  paid: "Payment confirmed",
  fulfilling: "Working on your request",
  delivered: "Delivered",
  needs_review: "Order needs review",
  refund_pending: "Refund pending",
  refunded: "Refunded",
};

function hbar(value: string) {
  if (!/^-?\d+$/.test(value)) return "—";
  const units = BigInt(value);
  const absolute = units < 0n ? -units : units;
  const whole = absolute / 100_000_000n;
  const fraction = (absolute % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
  return (units < 0n ? "-" : "") + whole.toLocaleString("en") + (fraction ? "." + fraction : "") + " HBAR";
}

function downloadReceipt(access: OrderAccess) {
  const receipt = { version: 1, network: "hedera:testnet", origin: window.location.origin, ...access };
  const url = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "taskroute-order-" + access.orderId + ".json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function OrderReceipt({ access, order }: { access: OrderAccess; order: OrderStatus | null }) {
  const result = order?.result?.content;
  const market = result && order?.result?.kind === "text" ? parseMarketReceipt(result) : null;
  const status = order ? orderLabels[order.status] ?? order.status.replaceAll("_", " ") : "Checking status…";
  const payments = [
    { label: "Buyer payment", transaction: order?.transaction, amount: order?.amountPaid },
    { label: "Supplier payment", transaction: order?.supplierTransaction },
    { label: "Refund", transaction: order?.refundTransaction, amount: order?.amountRefunded },
  ].filter(({ transaction, amount }) => transaction || amount);

  return (
    <section className="shell order-receipt" id="order-receipt-section" tabIndex={-1} aria-labelledby="order-receipt-title">
      <header className="order-receipt-header">
        <div>
          <h2 id="order-receipt-title">Order receipt</h2>
          <p>Order {access.orderId.slice(0, 10)} · Hedera testnet</p>
        </div>
        <p className="order-receipt-status" role="status">{status}</p>
      </header>
      <div className="order-receipt-body">
        {market ? <>
          <div className="order-market-pair">{market.pair}</div>
          <p className="order-market-price">{market.price}</p>
          {market.threshold && <p><strong>Threshold check</strong> {market.threshold}</p>}
          <dl className="order-market-meta">
            <div><dt>Source</dt><dd>{market.source ?? "Source not supplied"}</dd></div>
            {market.observed && <div><dt>Observed by source</dt><dd><time dateTime={market.observed}>{market.observed}</time></dd></div>}
            {market.aggregated && <div><dt>Aggregated by supplier</dt><dd><time dateTime={market.aggregated}>{market.aggregated}</time></dd></div>}
            <div><dt>Retrieved</dt><dd>{market.retrieved ? <time dateTime={market.retrieved}>{market.retrieved.replace("T", " ").replace(/\.\d+Z$/, "Z").replace(/Z$/, " UTC")}</time> : "Retrieval time not supplied"}</dd></div>
          </dl>
          <details className="order-raw-result"><summary>Full result</summary><pre>{result}</pre></details>
        </> : result ? <pre className="order-raw-result">{result}</pre> : null}
        {order?.failure && <p className="order-receipt-failure">{order.failure}</p>}
        {payments.length > 0 && <div className="order-payments">
          <h3>Transactions</h3>
          {payments.map(({ label, transaction, amount }) => <div className="order-payment" key={label}>
            <div><span>{label}</span>{amount && <strong>{hbar(amount)}</strong>}</div>
            {transaction && /^0\.0\.\d+[@-]\d+[.-]\d+$/.test(transaction) &&
              <a className="text-link" href={"/api/transactions/" + encodeURIComponent(transaction)}
                target="_blank" rel="noreferrer" aria-label={label + " on HashScan"}>View on HashScan <span aria-hidden="true">↗</span></a>}
          </div>)}
        </div>}
      </div>
      <footer className="order-receipt-footer">
        <button className="outline-button" type="button" onClick={() => downloadReceipt(access)}>Download private receipt</button>
        <p>Anyone with the receipt file can reopen this order.</p>
      </footer>
    </section>
  );
}
