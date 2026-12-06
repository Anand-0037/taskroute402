import Link from "next/link";
import { conditionalMarketId } from "@/lib/conditional-market";
import { capabilityGuides, needsRhizoWorker, paymentNetwork } from "@/lib/capabilities";
import { scoutbookFeed } from "@/lib/scoutbook-task";
import { pageMetadata } from "@/lib/site";
import { HomeCheckout, PaidAvailability } from "@/app/components/home-checkout";
import { LiveDirectory } from "./live-directory";
import styles from "./capabilities.module.css";

export const dynamic = "force-dynamic";

export const metadata = pageMetadata(
  "/capabilities",
  "Capabilities and live x402 directory | TaskRoute 402",
  "Work TaskRoute delivers end to end, free Hedera tools, and a real-time search of x402 endpoints on Hedera testnet and mainnet.",
);

type Guide = (typeof capabilityGuides)[number];

function tryHref(task: string) {
  return "/?" + new URLSearchParams({ task, network: paymentNetwork }) + "#request";
}

function CapabilityCard({ guide }: { guide: Guide }) {
  const { capability, inputs } = guide;
  return (
    <article className={styles.card}>
      <div className={styles.cardTop}>
        {capability.requiresPayment
          ? <PaidAvailability requiresRhizo={needsRhizoWorker(capability.id)} conditional={capability.id === conditionalMarketId}
            scoutbook={capability.id === scoutbookFeed.id} />
          : <span className={styles.free}>Free</span>}
        <span className={styles.meta}>{capability.format} · {capability.networks.length === 2 ? "Testnet + Mainnet" : "Testnet"}</span>
      </div>
      <h3><Link href={capability.page}>{capability.label}</Link></h3>
      <p className={styles.description}>{capability.description}</p>
      <details className={styles.inputs}>
        <summary>What to include</summary>
        <p>{inputs}</p>
      </details>
      <blockquote className={styles.example}>
        <span>Example request</span>
        <p>“{capability.exampleTask}”</p>
      </blockquote>
      <div className={styles.cardActions}>
        <a className={styles.tryButton} href={tryHref(capability.exampleTask)}>Try this request <span aria-hidden="true">→</span></a>
        <Link className="text-link" href={capability.page}>Guide</Link>
      </div>
    </article>
  );
}

export default async function CapabilitiesPage() {
  const paid = capabilityGuides.filter(({ capability }) => capability.requiresPayment);
  const free = capabilityGuides.filter(({ capability }) => !capability.requiresPayment);
  return (
    <HomeCheckout>
      <header className={styles.masthead}>
        <div className={styles.shell}>
          <Link className="text-link" href="/">← TaskRoute 402</Link>
          <p className={styles.kicker}>Capabilities</p>
          <h1>Ask for the result.<br />TaskRoute hires the agents.</h1>
          <p className={styles.lede}>Every capability is delivered end to end: one fixed quote, one payment on Hedera, and TaskRoute pays the x402 suppliers behind the scenes.</p>
          <div className={styles.heroActions}>
            <Link className="primary-button" href="/#request">Start a request <span aria-hidden="true">→</span></Link>
            <a className="outline-button" href="#live-directory">Search live x402 endpoints</a>
          </div>
          <ul className={styles.heroStats}>
            <li><strong>{paid.length}</strong> paid capabilities</li>
            <li><strong>{free.length}</strong> free tools</li>
            <li><strong>2</strong> Hedera networks</li>
            <li><strong>Any</strong> open-ended text task</li>
          </ul>
        </div>
      </header>
      <main className={styles.shell}>
        <section className={styles.group} aria-labelledby="paid-title">
          <div className={styles.groupHead}>
            <h2 id="paid-title">Work TaskRoute delivers</h2>
            <p>TaskRoute checks live supplier prices, quotes one price, buys the inputs and delivers the verified result with payment evidence.</p>
          </div>
          <div className={styles.cards}>{paid.map(guide => <CapabilityCard key={guide.capability.id} guide={guide} />)}</div>
        </section>
        <section className={styles.group} aria-labelledby="free-title">
          <div className={styles.groupHead}>
            <h2 id="free-title">Free tools</h2>
            <p>No wallet needed. Agents can call the same lookups through the API.</p>
          </div>
          <div className={styles.cards}>{free.map(guide => <CapabilityCard key={guide.capability.id} guide={guide} />)}</div>
        </section>
        <LiveDirectory />
        <aside className={styles.agentCta}>
          <div>
            <h2>Building an agent?</h2>
            <p>Use the same capabilities over HTTP. Discover with <code>/llms.txt</code>, quote with <code>POST /api/quote</code>, and pay with x402 on Hedera.</p>
          </div>
          <Link className="primary-button" href="/docs">Read the API guide <span aria-hidden="true">→</span></Link>
        </aside>
      </main>
    </HomeCheckout>
  );
}
