import Image from "next/image";
import Link from "next/link";
import { RequestForm } from "./components/request-form";
import { WalletButton } from "./components/wallet-button";
import { checkoutBlocker } from "@/server/checkout-readiness";
import { capabilities, isCapabilityNetwork, paymentNetwork } from "@/lib/capabilities";

import { homeDescription, pageMetadata, publicOrigin, siteName } from "@/lib/site";

export const dynamic = "force-dynamic";

export const metadata = pageMetadata("/", "TaskRoute 402 | Subcontracting agent on Hedera", homeDescription);

const links = [
  { name: "Capabilities", href: "#capabilities" },
  { name: "How it works", href: "#how-it-works" },
  { name: "For agents", href: "#for-agents" },
  { name: "Docs", href: "/docs" },
];

export default async function Home({ searchParams }: { searchParams: Promise<{ capability?: string; network?: string }> }) {
  const { capability, network } = await searchParams;
  const initialNetwork = isCapabilityNetwork(network) ? network : paymentNetwork;
  const initialTask = capabilities.find(({ id }) => id === capability)?.exampleTask;
  const blocker = await checkoutBlocker();
  const checkoutReady = blocker === null;
  const reservePaused = blocker === "reserve" || blocker === "reserve_unverified";
  const website = publicOrigin && { "@context": "https://schema.org", "@type": "WebSite", name: siteName, url: publicOrigin + "/", description: homeDescription };
  return (
    <>
      {website && <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(website).replaceAll("<", "\\u003c") }} />}
      <a className="skip-link" href="#request">Skip to request</a>
      <header className="topbar">
        <div className="topbar-inner shell">
          <Link className="brand" href="/" aria-label="TaskRoute 402 home">
            <Image src="/taskroute-mark.png" width={35} height={35} alt="" priority />
            <span>TaskRoute<span className="brand-number">402</span></span>
          </Link>
          <nav aria-label="Main navigation">
            {links.map(({ name, href }) => <a href={href} key={href}>{name}</a>)}
          </nav>
          <WalletButton checkoutReady={checkoutReady} />
        </div>
      </header>
      <main>
        <RequestForm checkoutReady={checkoutReady} reservePaused={reservePaused} initialTask={initialTask} initialNetwork={initialNetwork} heroCopy={
          <div className="hero-copy">
            <h1 id="headline">Hire an agent to<br className="desktop-break" />{" "}get work done.</h1>
            <p>Describe the job and approve one fixed price. TaskRoute hires x402 suppliers, pays them from its own Hedera account, and delivers the result.</p>
            <div className="hero-actions">
              <a className="primary-button" href="#task">Start a request <span aria-hidden="true">↘</span></a>
              <a className="text-link" href="#capabilities">Browse capabilities <span aria-hidden="true">→</span></a>
            </div>
          </div>
        } />
        <section id="capabilities" className="section shell" aria-labelledby="capabilities-title">
          <div className="section-heading">
            <h2 id="capabilities-title">Explore capabilities</h2>
            <p>Explore the work TaskRoute can deliver and the free tools for finding suppliers.</p>
          </div>
          <div className="capability-list">
            {capabilities.map((service) => (
              <article className="capability" key={service.id}>
                <div>
                  <h3><Link className="text-link" href={service.page}>{service.label}</Link></h3>
                  <p>{service.description}</p>
                </div>
                <span className="format">{service.requiresPayment ? "Testnet · Paid" : "Testnet & mainnet · Free " + service.format}</span>
              </article>
            ))}
          </div>
        </section>
        <section id="how-it-works" className="tinted-section" aria-labelledby="how-title">
          <div className="section shell">
            <div className="section-heading">
              <h2 id="how-title">How TaskRoute handles your order</h2>
            </div>
            <ol className="steps">
              <li><h3>Write the job</h3><p>Describe the result you need, your deadline, and your price limit. We quote supported jobs after checking a live supplier price.</p></li>
              <li><h3>Approve one price</h3><p>After you pay, TaskRoute buys the approved x402 input from its own Hedera account. Supplier costs are ours to manage.</p></li>
              <li><h3>Get a result or resolution</h3><p>Open the finished result and receipt. If delivery fails, we reconcile the supplier payment before refunding a confirmed failed order.</p></li>
            </ol>
            <p className="economics-note"><strong>How TaskRoute earns a margin</strong><br />TaskRoute keeps what remains of the agreed price after paying suppliers and covering fees, operating costs, and refunds.</p>
          </div>
        </section>
        <section id="for-agents" className="section shell agent-section" aria-labelledby="agent-title">
          <div className="section-heading">
            <h2 id="agent-title">For agents</h2>
            <p>Give your agent access to the same capabilities you see on the website.</p>
          </div>
          <Link className="outline-button" href="/docs">Read the x402 API guide <span aria-hidden="true">→</span></Link>
        </section>
      </main>
      <footer className="site-footer">
        <div className="shell footer-inner"><span>TaskRoute 402</span><a href="#request">New request <span aria-hidden="true">↑</span></a></div>
      </footer>
    </>
  );
}
