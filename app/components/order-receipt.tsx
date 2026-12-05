"use client";

import { catalogPrice } from "@/lib/catalog-listing";
import { paymentNetwork } from "@/lib/capabilities";
import { receiptProgress } from "@/lib/receipt-progress";
import styles from "./receipt-progress.module.css";
import { parseMarketReceipt } from "@/lib/market-receipt";
import type { BuyerReceiptDetails } from "@/server/buyer-receipt-details";
import type { OrderAccess } from "@/lib/wallet-receipt";

export type OrderStatus = Partial<BuyerReceiptDetails> & {
  id: string;
  capabilityId?: string;
  status: string;
  result?: { kind: "text" | "svg" | "image"; content: string };
  failure?: string;
  transaction?: string;
  supplierTransaction?: string;
  refundTransaction?: string;
  amountPaid?: string;
  amountRefunded?: string;
  subcontractSteps?: Array<{ position: 1 | 2; budget: string; status: string; amount: string | null; transaction: string | null }>;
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

const supplierLabels = { oracle7: "Oracle7", vouch: "Vouch", rhizo: "Rhizo" } as const;
const candidateLabels = {
  eligible: "Eligible", unavailable: "Unavailable", "insufficient-balance": "Insufficient supplier funds",
  expired: "Quote expired", conflict: "Incompatible settlement accounts",
} as const;

function paymentAmount(amountAtomic: string | undefined, asset = "0.0.0") {
  if (!amountAtomic || !/^\d{1,24}$/.test(amountAtomic)) return undefined;
  return catalogPrice({ amountAtomic, asset, network: paymentNetwork }) ?? amountAtomic + " atomic units of " + asset;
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

export function OrderReceipt({ access, order, check, onRefresh, onForget }: {
  access: OrderAccess; order: OrderStatus | null;
  check: { time?: string; state: "checking" | "current" | "retrying" | "unavailable" };
  onRefresh: () => void; onForget?: () => void;
}) {
  const result = order?.result?.content;
  const market = result && order?.result?.kind === "text" ? parseMarketReceipt(result) : null;
  const status = order ? orderLabels[order.status] ?? order.status.replaceAll("_", " ") : "Checking status…";
  const route = order?.route;
  const debit = order?.supplierDebit;
  const payments = [
    { label: "Buyer payment", transaction: order?.transaction, amount: paymentAmount(order?.amountPaid) },
    { label: "Confirmed supplier debit", transaction: order?.supplierTransaction, amount: paymentAmount(debit?.amountAtomic, debit?.asset) },
    ...(order?.subcontractSteps ?? []).map(step => ({
      label: step.position === 1 ? "Oracle7 market snapshot" : "Rhizo explanation",
      transaction: step.transaction, amount: paymentAmount(step.amount ?? undefined),
    })),
    { label: "Refund", transaction: order?.refundTransaction, amount: paymentAmount(order?.amountRefunded) },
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
      {order && <ol className={styles.progress} aria-label="Order progress">
        {receiptProgress(order).map(step =>
          <li key={step.label} data-confirmed={step.complete}>
            <span className={styles.label}>{step.label}</span>
            <strong>{step.detail}</strong>
          </li>)}
      </ol>}
      <div className="order-receipt-body">
        <div aria-live="polite">
          {check.state === "retrying" && <p>Reconnecting. Your order may still be processing.</p>}
          {check.state === "unavailable" && <p>Order access is unavailable. Check your private receipt or try again.</p>}
          {check.time && <p>Last checked <time dateTime={check.time}>{new Date(check.time).toLocaleTimeString()}</time>.</p>}
        </div>
        <button type="button" className="text-link" onClick={onRefresh} disabled={check.state === "checking"}>
          {check.state === "checking" ? "Checking status…" : "Refresh order status"}
        </button>
        {market ? <>
          <div className="order-market-pair">{market.pair}</div>
          <p>Supplier-reported price</p>
          <p className="order-market-price">{market.price}</p>
          {market.threshold && <p><strong>Comparison using the supplier-reported price</strong> {market.threshold}</p>}
          <dl className="order-market-meta">
            <div><dt>Source</dt><dd>{market.source ?? "Source not supplied"}</dd></div>
            <div><dt>Observed by source</dt><dd>{market.observed
              ? <time dateTime={market.observed}>{market.observed}</time>
              : "Unavailable. The age of this price is unknown."}</dd></div>
            {market.aggregated && <div><dt>Aggregated by supplier</dt><dd><time dateTime={market.aggregated}>{market.aggregated}</time></dd></div>}
            <div><dt>Retrieved</dt><dd>{market.retrieved ? <time dateTime={market.retrieved}>{market.retrieved.replace("T", " ").replace(/\.\d+Z$/, "Z").replace(/Z$/, " UTC")}</time> : "Retrieval time not supplied"}</dd></div>
          </dl>
          {market.explanation && <p><strong>AI explanation from Rhizo</strong> {market.explanation}</p>}
          <details className="order-raw-result"><summary>Full result</summary><pre>{result}</pre></details>
        </> : result ? <pre className="order-raw-result">{result}</pre> : null}
        {order?.promisedWork && <p><strong>Promised work</strong> {order.promisedWork}</p>}
        {route && <details className="order-raw-result">
          <summary>Supplier route · {supplierLabels[route.provider]}</summary>
          <p>{route.reason}</p>
          {route.selectedAtQuote && route.selectedAtQuote !== route.provider &&
            <p>Quoted route {supplierLabels[route.selectedAtQuote]}. Recorded supplier {supplierLabels[route.provider]}.</p>}
          {route.shortlist.length > 0 && <ul>{route.shortlist.map(candidate => {
            const quotedAmount = candidate.asset && paymentAmount(candidate.amount, candidate.asset);
            return <li key={candidate.provider}>
              {supplierLabels[candidate.provider]} · {candidate.provider === route.selectedAtQuote ? "Selected at quote" : candidateLabels[candidate.status]}
              {quotedAmount && " · " + quotedAmount + " quoted"}
            </li>;
          })}</ul>}
        </details>}
        {!!order?.subcontractSteps?.length && <details className="order-raw-result">
          <summary>Supplier budgets and progress</summary>
          <ul>{order.subcontractSteps.map(step => <li key={step.position}>
            {step.position === 1 ? "Oracle7 market snapshot" : "Rhizo explanation"} · Up to {paymentAmount(step.budget)} · {
              step.status === "confirmed" ? "Payment confirmed" : step.status === "queued" ? "Waiting to start" :
                step.status === "failed" ? "Payment failed" : "Awaiting reconciliation"}
          </li>)}</ul>
        </details>}
        {order?.failure && <p className="order-receipt-failure">{order.failure}</p>}
        {payments.length > 0 && <div className="order-payments">
          <h3>Transactions</h3>
          {payments.map(({ label, transaction, amount }) => <div className="order-payment" key={label}>
            <div><span>{label}</span>{amount && <strong>{amount}</strong>}</div>
            {transaction && /^0\.0\.\d+[@-]\d+[.-]\d+$/.test(transaction) &&
              <a className="text-link" href={"/api/transactions/" + encodeURIComponent(transaction)}
                target="_blank" rel="noreferrer" aria-label={label + " on HashScan"}>View on HashScan <span aria-hidden="true">↗</span></a>}
          </div>)}
        </div>}
      </div>
      <footer className="order-receipt-footer">
        <button className="outline-button" type="button" onClick={() => downloadReceipt(access)}>Download private receipt</button>
        <p>Anyone with the receipt file can reopen this order.</p>
        {onForget && <button type="button" className="text-link" onClick={onForget}>Forget saved recovery on this device</button>}
      </footer>
    </section>
  );
}
