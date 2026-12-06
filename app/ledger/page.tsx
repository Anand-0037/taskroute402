import Link from "next/link";
import { pageMetadata } from "@/lib/site";
import { LedgerPublications } from "./ledger-publications";
import styles from "./ledger.module.css";

export const metadata = pageMetadata(
  "/ledger",
  "Financial audit ledger | TaskRoute 402",
  "Verify a TaskRoute testnet financial export against its Hedera Consensus Service publication and inspect the linked payments.",
);

export default function LedgerPage() {
  return (
    <>
      <header className={styles.masthead}>
        <div className={styles.shell}>
          <Link className="text-link" href="/">← TaskRoute 402</Link>
          <h1>TaskRoute financial audit</h1>
          <p>Compare a ledger file with its published Hedera hash, then inspect the payment evidence on HashScan.</p>
        </div>
      </header>
      <main className={styles.shell}>
        <p className={styles.note}>Test HBAR has no real revenue value. The topic anchors the export’s bytes. Use the transaction references to assess the financial claims. Buyer independence comes from operator attestation.</p>
        <LedgerPublications />
      </main>
    </>
  );
}
