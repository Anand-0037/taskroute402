"use client";

import { useEffect, useState } from "react";
import type { HcsLedgerRead } from "@/server/hcs/verifier";
import { VerifyExport } from "./verify-export";
import styles from "./ledger.module.css";

const explorer = "https://hashscan.io/testnet";
const counters = {
  "builder-controlled": "Builder-controlled",
  "independent-attested": "Independent buyer (operator-attested)",
  "unclassified": "Counterparty unclassified",
} as const;

function tinybars(amount: string) {
  const value = BigInt(amount);
  const unsigned = value < 0n ? -value : value;
  const whole = unsigned / 100_000_000n;
  const fraction = (unsigned % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
  return (value < 0n ? "−" : "") + whole.toLocaleString("en-US") + (fraction ? "." + fraction : "");
}

function transactionHref(id: string) {
  return explorer + "/transaction/" + encodeURIComponent(id);
}

function AuditPublication({ publication, topicId }: {
  publication: HcsLedgerRead["publications"][number];
  topicId: string;
}) {
  const { summary, orders } = publication;
  const { message: report, consensusTimestamp, sequenceNumber } = summary;
  const hash = report.exportSha256;
  return (
    <article className={styles.card} aria-labelledby={"period-" + sequenceNumber}>
      <header className={styles.publicationHeader}>
        <div>
          <h2 id={"period-" + sequenceNumber}>Published ledger</h2>
          <p>Hedera testnet · Confirmed · Sequence {sequenceNumber}</p>
        </div>
        <a className="text-link" href={transactionHref(consensusTimestamp)}>Publication on HashScan</a>
      </header>
      <dl className={styles.metrics}>
        <div><dt>Buyer payments</dt><dd>{tinybars(report.buyerPaymentsTinybars)} test HBAR</dd></div>
        <div><dt>Supplier debits</dt><dd>{tinybars(report.supplierDebitsTinybars)} test HBAR</dd></div>
        <div><dt>Refund principal</dt><dd>{tinybars(report.refundsTinybars)} test HBAR</dd></div>
        <div><dt>Contribution before operating costs</dt><dd>{tinybars(report.contributionBeforeOperatingCostsTinybars)} test HBAR</dd></div>
      </dl>
      <dl className={styles.details}>
        <div><dt>Period (UTC, exclusive end)</dt><dd><time dateTime={report.period.from}>{report.period.from}</time> to <time dateTime={report.period.to}>{report.period.to}</time></dd></div>
        <div><dt>Consensus timestamp</dt><dd>{consensusTimestamp}</dd></div>
        <div><dt>Seller</dt><dd><a className="text-link" href={explorer + "/account/" + report.seller}>{report.seller}</a></dd></div>
        <div><dt>Reconciled orders</dt><dd>{report.reconciledOrders} of {report.orders}</dd></div>
        <div><dt>Export SHA-256</dt><dd><code className={styles.hash}>{hash}</code></dd></div>
      </dl>
      <section className={styles.verify} aria-labelledby={"verify-" + sequenceNumber}>
        <h3 id={"verify-" + sequenceNumber}>Verify the export</h3>
        <a className="text-link" href={"/api/ledger/hcs?export=" + hash} download>Download public ledger JSON</a>
        <VerifyExport expectedHash={hash} />
      </section>
      <section className={styles.orders} aria-labelledby={"evidence-" + sequenceNumber}>
        <h3 id={"evidence-" + sequenceNumber}>Order evidence</h3>
        {orders.length ? <ul>{orders.map(({ message: order, sequenceNumber: orderSequence }) => (
          <li key={orderSequence}>
            <p><strong>{order.status === "delivered" ? "Delivered" : "Refunded"}</strong> · {counters[order.counterparty]}</p>
            <p className={styles.help}>Order {order.orderId} · Topic {topicId}, sequence {orderSequence}</p>
            <ul className={styles.transactions}>
              <li><a className="text-link" href={transactionHref(order.buyerTransaction)}>Buyer payment</a></li>
              {order.supplierTransactions.map((id, index) =>
                <li key={id}><a className="text-link" href={transactionHref(id)}>Supplier purchase {index + 1}</a></li>)}
              {order.refundTransactions.map((id, index) =>
                <li key={id}><a className="text-link" href={transactionHref(id)}>Refund reference {index + 1}</a></li>)}
            </ul>
          </li>
        ))}</ul> : <p>No matching order messages are visible in the recent topic history.</p>}
        {orders.length < report.reconciledOrders && <p className={styles.help}>The summary covers additional orders. Use the export or HashScan topic history to inspect them.</p>}
      </section>
    </article>
  );
}

type LedgerState = { kind: "loading" | "unconfigured" }
  | { kind: "unavailable"; topicId?: string }
  | ({ kind: "indexed" } & HcsLedgerRead);

const topicPattern = /^0\.0\.[1-9]\d{0,18}$/;

export function LedgerPublications() {
  const [ledger, setLedger] = useState<LedgerState>({ kind: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    async function load() {
      try {
        const response = await fetch("/api/ledger/hcs", { signal });
        const value = await response.json();
        if (controller.signal.aborted) return;
        const topicId = typeof value?.topicId === "string" && topicPattern.test(value.topicId) ? value.topicId : undefined;
        if (response.ok && value?.kind === "unconfigured") {
          setLedger({ kind: "unconfigured" });
        } else if (response.ok && value?.kind === "indexed" && topicId && Array.isArray(value.publications)) {
          setLedger(value);
        } else {
          setLedger({ kind: "unavailable", topicId });
        }
      } catch {
        if (!controller.signal.aborted) setLedger({ kind: "unavailable" });
      }
    }
    void load();
    return () => controller.abort();
  }, []);

  if (ledger.kind === "loading") return <p className={styles.empty} role="status">Checking the Hedera audit topic…</p>;
  if (ledger.kind === "unconfigured") return <p className={styles.empty}>A Hedera testnet audit topic has not been configured.</p>;
  if (ledger.kind === "unavailable") return <div className={styles.empty}>
    <p>The Hedera Mirror Node is temporarily unavailable. Try again later.</p>
    {ledger.topicId && <a className="text-link" href={explorer + "/topic/" + ledger.topicId}>Open the testnet topic on HashScan</a>}
  </div>;
  if (ledger.kind !== "indexed") return null;
  return (
    <>
      <p className={styles.topic}><a className="text-link" href={explorer + "/topic/" + ledger.topicId}>Testnet topic {ledger.topicId} on HashScan</a></p>
      {ledger.publications.length === 0 ? <p className={styles.empty}>No confirmed TaskRoute ledger summary is visible in the recent topic history.</p>
        : ledger.publications.map(publication =>
          <AuditPublication key={publication.summary.sequenceNumber} topicId={ledger.topicId} publication={publication} />)}
      {ledger.coverageLimited && <p className={styles.note}>This page checks up to 100 recent topic messages, including any unrelated messages. HashScan shows the wider history.</p>}
    </>
  );
}
