import Image from "next/image";
import Link from "next/link";
import { ConditionalExample } from "./components/conditional-example";
import { conditionalMarketId } from "@/lib/conditional-market";
import { HomeCheckout, HomeRequest, HomeWallet, PaidAvailability } from "./components/home-checkout";
import { capabilities, conditionalMarket, isCapabilityNetwork, marketPairs, marketSnapshot, needsRhizoWorker, paymentNetwork } from "@/lib/capabilities";

import { scoutbookFeed } from "@/lib/scoutbook-task";
import { homeDescription, pageMetadata, publicOrigin, siteName } from "@/lib/site";

export const dynamic = "force-dynamic";

export const metadata = pageMetadata("/", "TaskRoute 402 | Subcontracting agent on Hedera", homeDescription);

const featuredCapabilities = [...capabilities].sort((first, second) =>
  Number(second.id === conditionalMarketId) - Number(first.id === conditionalMarketId));

const links = [
  { name: "Capabilities", href: "/capabilities" },
  { name: "How it works", href: "#how-it-works" },
  { name: "For agents", href: "#for-agents" },
  { name: "Docs", href: "/docs" },
];

export default async function Home({ searchParams }: { searchParams: Promise<{ capability?: string; network?: string; pair?: string; task?: string }> }) {
  const { capability, network, pair, task } = await searchParams;
  const requestedTask = typeof task === "string" && task.trim().length >= 2 && task.length <= 1500 ? task.trim() : undefined;
  const initialNetwork = isCapabilityNetwork(network) ? network : paymentNetwork;
  const marketPair = capability === marketSnapshot.id && marketPairs.find(value => value === pair);
  const selected = capabilities.find(({ id }) => id === capability);
  const initialTask = requestedTask ?? (marketPair ? "Get a current " + marketPair.replace("-", "/") + " market snapshot"
    : selected?.exampleTask);
  const website = publicOrigin && { "@context": "https://schema.org", "@type": "WebSite", name: siteName, url: publicOrigin + "/", description: homeDescription };
  return (
    <HomeCheckout>
      {website && <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(website).replaceAll("<", "\\u003c") }} />}
      <a className="skip-link" href="#request">Skip to request</a>
      <header className="topbar">
        <div className="topbar-inner shell">
          <Link className="brand" href="/" aria-label="TaskRoute 402 home">
            <Image src="/taskroute-mark.png" width={35} height={35} alt="" priority />
            <span>TaskRoute<span className="brand-number">402</span></span>
          </Link>
          <HomeWallet />
          <nav aria-label="Main navigation">
            {links.map(({ name, href }) => <a href={href} key={href}>{name}</a>)}
          </nav>
        </div>
      </header>
      <main>
        <HomeRequest key={[capability, initialNetwork, marketPair, requestedTask].join(":")} initialTask={initialTask} initialNetwork={initialNetwork} marketBriefEnabled={capabilities.some(service => service.id === "market-brief")} heroCopy={
          <div className="hero-copy">
            <h1 id="headline">{selected?.label ?? "Hire an agent to get work done."}</h1>
            <p>{selected?.description ?? "Describe the result you need. TaskRoute checks which jobs it can fulfill, quotes a fixed price, and pays the suppliers needed to deliver it."}</p>
            {selected?.id === conditionalMarketId ? <ConditionalExample /> : <>
              <Link className="workspace-link" href="/capabilities">Browse capabilities</Link>
              <Link className="workspace-link workspace-example-link" href={conditionalMarket.page}>See a sample purchase decision</Link>
            </>}
          </div>
        } />
        <section id="capabilities" className="section shell" aria-labelledby="capabilities-title">
          <div className="section-heading capability-heading">
            <div>
              <h2 id="capabilities-title">Explore capabilities</h2>
              <p>See what you can order and which tools are free to use.</p>
            </div>
            <Link className="outline-button" href="/capabilities/x402-directory#catalog-search-title">Find a supplier <span aria-hidden="true">↗</span></Link>
          </div>
          <div className="capability-list">
            {featuredCapabilities.map((service) => {
              return (
                <article className="capability" key={service.id}>
                  {service.requiresPayment ? <PaidAvailability requiresRhizo={needsRhizoWorker(service.id)} conditional={service.id === conditionalMarketId}
                    scoutbook={service.id === scoutbookFeed.id} />
                    : <span className="format" data-free>Free · {service.format}</span>}
                  <h3><Link className="text-link" href={service.page}>{service.label} <span aria-hidden="true">↗</span></Link></h3>
                  <p>{service.description}</p>
                </article>
              );
            })}
          </div>
        </section>
        <section id="how-it-works" className="tinted-section" aria-labelledby="how-title">
          <div className="section shell">
            <div className="section-heading">
              <h2 id="how-title">How TaskRoute handles your order</h2>
            </div>
            <ol className="steps">
              <li><h3>Write the job</h3><p>Describe the result you need, your deadline, and your price limit. We quote supported jobs after checking a live supplier price.</p></li>
              <li><h3>Approve one price</h3><p>After you pay, TaskRoute buys the approved x402 inputs from its own Hedera account. Supplier costs are ours to manage.</p></li>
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
    </HomeCheckout>
  );
}
