import Link from "next/link";
import { capabilityGuides } from "@/lib/capabilities";
import { pageMetadata } from "@/lib/site";
import { capabilityAvailability, capabilityCheckoutBlockers } from "@/server/checkout-readiness";
import styles from "./capabilities.module.css";

export const dynamic = "force-dynamic";

export const metadata = pageMetadata(
  "/capabilities",
  "Explore capabilities | TaskRoute 402",
  "Compare the work TaskRoute can deliver, free Hedera lookups, their supported networks, and sample requests.",
);

export default async function CapabilitiesPage() {
  const blockers = await capabilityCheckoutBlockers();
  return (
    <>
      <header className={styles.masthead}>
        <div className={styles.shell}>
          <Link className="text-link" href="/">← TaskRoute 402</Link>
          <h1>Explore capabilities</h1>
          <p>Find the right tool or deliverable. Each guide shows what to request, what you get, and how to call it from an agent.</p>
        </div>
      </header>
      <main className={styles.shell}>
        <div className={styles.cards}>
          {capabilityGuides.map(({ capability, inputs }) => {
            const availability = capabilityAvailability(capability, blockers);
            const mode = availability === "free_lookup" ? "Free lookup" : availability === "checkout_ready" ? "Paid checkout" : "Quote preview only";
            return (
              <article className={styles.card} key={capability.id}>
                <p className={styles.access} data-free={availability === "free_lookup"}>{mode}</p>
                <h2><Link href={capability.page}>{capability.label}</Link></h2>
                <p>{capability.description}</p>
                <dl>
                  <div><dt>Network</dt><dd>Hedera {capability.networks.length === 2 ? "testnet and mainnet" : "testnet"}</dd></div>
                  <div><dt>Format</dt><dd>{capability.format}</dd></div>
                </dl>
                <p className={styles.inputs}>{inputs}</p>
                <div className={styles.example}><span>Example request</span><p>{capability.exampleTask}</p></div>
                <Link className={styles.detailsLink} href={capability.page} aria-label={`View details for ${capability.label}`}>View details <span aria-hidden="true">↗</span></Link>
              </article>
            );
          })}
        </div>
        <p className={styles.docs}><Link className="text-link" href="/docs">Read the checkout and API guide <span aria-hidden="true">↗</span></Link></p>
      </main>
    </>
  );
}
