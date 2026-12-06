"use client";

import type { ConditionalPolicy, ConditionalReceipt } from "@/lib/conditional-market";
import { formatTinybars } from "@/lib/format-tinybars";
import { catalogPrice } from "@/lib/catalog-listing";
import { paymentNetwork } from "@/lib/capabilities";
import { mixedWorkId, type MixedLookupResult } from "@/lib/mixed-work";
import { receiptProgress } from "@/lib/receipt-progress";
import { scoutbookFeed } from "@/lib/scoutbook-task";
import { catalogHttpsUrl } from "@/lib/catalog-listing";
import styles from "./receipt-progress.module.css";
import { parseMarketReceipt, type MarketSnapshotData } from "@/lib/market-receipt";
import type { BuyerReceiptDetails } from "@/server/buyer-receipt-details";
import type { OrderAccess } from "@/lib/wallet-receipt";

export type OrderStatus = Partial<BuyerReceiptDetails> & {
  id: string;
  capabilityId?: string;
  conditionalPolicy?: ConditionalPolicy;
  conditionalReceipt?: ConditionalReceipt;
  status: string;
  result?: { kind: "text" | "svg" | "image"; content: string; lookupResults?: MixedLookupResult[];
    scoutbookSourceText?: string };
  marketSnapshot?: MarketSnapshotData;
  failure?: string;
  transaction?: string;
  supplierTransaction?: string;
  refundTransaction?: string;
  amountPaid?: string;
  amountRefunded?: string;
  subcontractSteps?: SubcontractStep[];
};

type SubcontractStep = {
  position: 1 | 2; budget: string; status: string; amount: string | null; transaction: string | null;
  provider?: "oracle7" | "rhizo" | "scoutbook" | null; label?: string | null; inputSource?: "prior_text" | null;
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

const supplierLabels = { oracle7: "Oracle7", vouch: "Vouch", rhizo: "Rhizo", scoutbook: "Scoutbook" } as const;
function supplierStepLabel(step: SubcontractStep, composed: boolean) {
  if (composed) return "Step " + step.position +
    (step.label ? " · " + step.label : "") + (step.provider ? " · " + supplierLabels[step.provider] : "");
  return step.position === 1 ? "Oracle7 market snapshot" : "Rhizo explanation";
}

const candidateLabels = {
  eligible: "Eligible", unavailable: "Unavailable", "insufficient-balance": "Insufficient supplier funds",
  expired: "Quote expired", conflict: "Incompatible settlement accounts",
} as const;

function paymentAmount(amountAtomic: string | undefined, asset = "0.0.0") {
  if (!amountAtomic || !/^\d{1,24}$/.test(amountAtomic)) return undefined;
  return catalogPrice({ amountAtomic, asset, network: paymentNetwork }) ?? amountAtomic + " atomic units of " + asset;
}
function downloadResult(filename: string, body: string, type: string) {
  const url = URL.createObjectURL(new Blob([body], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadJson(filename: string, data: object) {
  downloadResult(filename, JSON.stringify(data, null, 2), "application/json");
}

function downloadReceipt(access: OrderAccess) {
  downloadJson("taskroute-order-" + access.orderId + ".json", {
    version: 1, network: "hedera:testnet", origin: window.location.origin, ...access,
  });
}

function MixedLookupResults({ results, orderId }: { results: readonly MixedLookupResult[]; orderId: string }) {
  return <section aria-label="Read-only lookup results" className={styles.lookups}>
    <h3>Read-only lookup results</h3>
    <ol>{results.map((result, index) => <li key={index}>
      {result.kind === "exchange-rate" ? <>
        <h4>Hedera network fee conversion</h4>
        <p>{result.usdPerHbar} USD per HBAR</p>
        <p>Snapshot valid until <time dateTime={result.expiresAt}>{result.expiresAt}</time>.</p>
        {result.source === "https://testnet.mirrornode.hedera.com/api/v1/network/exchangerate" &&
          <a className="text-link" href={result.source} target="_blank" rel="noreferrer">Hedera Mirror Node</a>}
      </> : <>
        <h4>{result.kind === "catalog" ? "x402 catalog" : "x402 catalog search"}</h4>
        {result.query && <p>Query <strong>{result.query}</strong></p>}
        <p>{result.offers} {result.offers === 1 ? "offer" : "offers"}.{result.partial && " Catalog coverage was partial when checked."}</p>
        <button className="text-link" type="button" onClick={() =>
          downloadResult("taskroute-" + orderId + "-lookup-" + (index + 1) + ".csv", result.csv, "text/csv;charset=utf-8")}>
          Download catalog CSV
        </button>
      </>}
    </li>)}</ol>
  </section>;
}

function matchesScoutbookComposition(steps: SubcontractStep[] | undefined, independent: boolean) {
  if (steps?.length !== 2) return false;
  const first = steps.find(step => step.position === 1);
  const second = steps.find(step => step.position === 2);
  if (!first || !second || first.inputSource != null) return false;
  if (!independent) return first.provider === "scoutbook" && second.provider === "rhizo" && second.inputSource === "prior_text";
  if (second.inputSource != null) return false;
  if (first.provider === "scoutbook") return second.provider === "oracle7" || second.provider === "rhizo";
  return second.provider === "scoutbook" && (first.provider === "oracle7" || first.provider === "rhizo");
}

function ScoutbookSourceLinks({ content }: { content: string }) {
  const links = new Set<string>();
  for (const match of content.matchAll(/^Source: (\S{1,500})\r?$/gm)) {
    const url = catalogHttpsUrl(match[1]);
    if (!url || url.port || url.search || url.hash) continue;
    if (url.hostname === "superteam.fun" ||
        (url.hostname === "earn.superteam.fun" && /^\/listing\/[a-z0-9-]+\/?$/i.test(url.pathname)) ||
        (/^[a-z0-9-]+\.devpost\.com$/i.test(url.hostname) && url.pathname === "/") ||
        (url.hostname === "github.com" && /^\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*\/?$/.test(url.pathname))) links.add(url.href);
  }
  if (!links.size) return null;
  return <section aria-label="Original opportunity listings">
    <h3>Original listings</h3>
    <ul>{[...links].slice(0, 5).map(href => {
      const { hostname, pathname } = new URL(href);
      return <li key={href}><a className="text-link" href={href} target="_blank" rel="noopener noreferrer">
        {hostname + (pathname === "/" ? "" : pathname)}
      </a></li>;
    })}</ul>
  </section>;
}

export function OrderReceipt({ access, order, check, onRefresh, onForget }: {
  access: OrderAccess; order: OrderStatus | null;
  check: { time?: string; state: "checking" | "current" | "retrying" | "unavailable" | "mismatch" };
  onRefresh: () => void; onForget?: () => void;
}) {
  const progress = order ? receiptProgress(order) : null;
  const mixed = order?.capabilityId === mixedWorkId;
  const mixedDelivered = mixed && progress?.at(-1)?.complete;
  const composed = order?.capabilityId === "composed-work";
  const scoutbookComposition = composed && order?.scoutbookComposition === true;
  const scoutbook = order?.capabilityId === scoutbookFeed.id || (mixed && order?.route?.provider === "scoutbook");
  const scoutbookDelivered = scoutbookComposition && progress?.every(step => step.complete) &&
    matchesScoutbookComposition(order?.subcontractSteps, order?.scoutbookCompositionIndependent === true) &&
    Boolean(order?.result?.scoutbookSourceText?.trim());
  const result = (!mixed || mixedDelivered) && (!scoutbookComposition || scoutbookDelivered) ? order?.result?.content : undefined;
  const market = !composed && !scoutbook && result && order?.result?.kind === "text" ? parseMarketReceipt(result) : null;
  const conditional = order?.conditionalReceipt;
  const approvedPolicy = access.conditionalPolicy ?? order?.conditionalPolicy ?? conditional?.policy;
  const status = order?.status === "delivered" && ((mixed && !mixedDelivered) || (scoutbookComposition && !scoutbookDelivered))
    ? "Delivery needs review"
    : order ? orderLabels[order.status] ?? order.status.replaceAll("_", " ") : "Checking status…";
  const snapshot = order?.marketSnapshot;
  const route = order?.route;
  const debit = order?.supplierDebit;
  const payments = [
    { label: "Buyer payment", transaction: order?.transaction, amount: paymentAmount(order?.amountPaid) },
    ...(!composed ? [{ label: "Confirmed supplier debit", transaction: order?.supplierTransaction,
      amount: paymentAmount(debit?.amountAtomic, debit?.asset) }] : []),
    ...(order?.subcontractSteps ?? []).map(step => ({
      label: supplierStepLabel(step, composed),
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
      {progress && <ol className={styles.progress} aria-label="Order progress">
        {progress.map(step =>
          <li key={step.label} data-confirmed={step.complete &&
            (step.label !== "Delivery" || !scoutbookComposition || scoutbookDelivered)}>
            <span className={styles.label}>{step.label}</span>
            <strong>{step.label === "Delivery" && scoutbookComposition && order?.status === "delivered" && !scoutbookDelivered
              ? "Delivery evidence is incomplete" : step.detail}</strong>
          </li>)}
      </ol>}
      <div className="order-receipt-body">
        <div aria-live="polite">
          {check.state === "retrying" && <p>Reconnecting. Your order may still be processing.</p>}
          {check.state === "mismatch" && <p>The order returned a different rule from the one saved in your receipt. Keep the receipt and contact TaskRoute.</p>}
          {check.state === "unavailable" && <p>Order access is unavailable. Check your private receipt or try again.</p>}
          {check.time && <p>Last checked <time dateTime={check.time}>{new Date(check.time).toLocaleTimeString()}</time>.</p>}
        </div>
        <button type="button" className="text-link" onClick={onRefresh} disabled={check.state === "checking"}>
          {check.state === "checking" ? "Checking status…" : "Refresh order status"}
        </button>
        {approvedPolicy && !conditional && <p>Approved rule: BTC/USD {approvedPolicy.direction} ${approvedPolicy.thresholdUsd}</p>}
        {conditional && <section aria-label="Conditional procurement">
          <h3>Procurement decision</h3>
          <p>Rule: BTC/USD {conditional.policy.direction} ${conditional.policy.thresholdUsd}</p>
          <dl className="quote-terms">
            <div><dt>Kraken trade</dt><dd>${conditional.primary.priceUsd} · observed {conditional.primary.observedAt
              ? new Date(conditional.primary.observedAt).toLocaleString() : "time unavailable"}</dd></div>
            <div><dt>Oracle7 purchase</dt><dd>{conditional.spendStatus === "skipped" ? "Skipped · Kraken did not meet the rule"
              : conditional.spendStatus === "purchased" ? "Purchased · Kraken met the rule"
              : conditional.spendStatus === "not-purchased" ? "No purchase confirmed"
              : conditional.spendStatus === "under-review" ? "Under review" : "Checking payment"}</dd></div>
            {conditional.confirmation && <div><dt>{conditional.confirmation.source}</dt><dd>${conditional.confirmation.priceUsd}
              {" · Observed "}{conditional.confirmation.observedAt ? new Date(conditional.confirmation.observedAt).toLocaleString() : "time unavailable"}
              {" · Retrieved "}{new Date(conditional.confirmation.retrievedAt).toLocaleString()}</dd></div>}
            <div><dt>Maximum supplier budget</dt><dd>{formatTinybars(conditional.maximumSupplierTinybars)}</dd></div>
            {conditional.actualSupplierTinybars !== null && <div><dt>Actual supplier spend</dt><dd>{formatTinybars(conditional.actualSupplierTinybars)}</dd></div>}
            {conditional.unusedSupplierTinybars !== null && <div><dt>Unused supplier budget</dt><dd>{formatTinybars(conditional.unusedSupplierTinybars)}</dd></div>}
            {conditional.sellerFeesTinybars !== null && <div><dt>Seller-paid fees</dt><dd>{formatTinybars(conditional.sellerFeesTinybars)}</dd></div>}
            {conditional.contributionBeforeOperatingCostsTinybars !== null &&
              <div><dt>Testnet contribution before operating costs</dt><dd>{formatTinybars(conditional.contributionBeforeOperatingCostsTinybars)}</dd></div>}
          </dl>
        </section>}
        {mixedDelivered && order?.result?.lookupResults && <>
          <MixedLookupResults results={order.result.lookupResults} orderId={access.orderId} />
          <h3>Paid result</h3>
        </>}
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
          {snapshot && <button type="button" className="text-link"
            onClick={() => downloadJson("taskroute-" + snapshot.pair.replace("/", "-") + "-snapshot.json", snapshot)}>
            Download market data (JSON)
          </button>}
          <details className="order-raw-result"><summary>Full result</summary><pre>{result}</pre></details>
        </> : result ? <>
          {composed && <h3>Combined result</h3>}
          {scoutbook && <h3>Opportunity shortlist</h3>}
          <pre className="order-raw-result">{result}</pre>
          {scoutbook && <ScoutbookSourceLinks content={result} />}
          {scoutbookDelivered && order?.result?.scoutbookSourceText && <ScoutbookSourceLinks content={order.result.scoutbookSourceText} />}
        </> : null}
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
            {supplierStepLabel(step, composed)} · Up to {paymentAmount(step.budget)} · {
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
        <button className="outline-button" type="button" onClick={() => downloadReceipt({ ...access, conditionalPolicy: approvedPolicy })}>Download private receipt</button>
        <p>Anyone with the receipt file can reopen this order.</p>
        {onForget && <button type="button" className="text-link" onClick={onForget}>Forget saved recovery on this device</button>}
      </footer>
    </section>
  );
}
