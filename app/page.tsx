import Image from "next/image";
import Link from "next/link";
import { RequestForm } from "./components/request-form";
import { WalletButton } from "./components/wallet-button";
import { checkoutConfigured } from "@/server/orders";
import { capabilities } from "@/lib/capabilities";

import { homeDescription, pageMetadata, publicOrigin, siteName } from "@/lib/site";

export const dynamic = "force-dynamic";

export const metadata = pageMetadata("/", "TaskRoute 402 | x402 services on Hedera testnet", homeDescription);

const links = [
  { name: "Capabilities", href: "#capabilities" },
  { name: "How it works", href: "#how-it-works" },
  { name: "For agents", href: "#for-agents" },
  { name: "Docs", href: "/docs" },
];

export default function Home() {
  const checkoutReady = checkoutConfigured();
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
        <RequestForm checkoutReady={checkoutReady} heroCopy={
          <div className="hero-copy">
            <h1 id="headline">Order work on<br className="desktop-break" />{" "}Hedera testnet.</h1>
            <p>Get a sourced crypto price through one checkout, or download the testnet x402 directory for your own agent.</p>
            <div className="hero-actions">
              <a className="primary-button" href="#task">Start a request <span aria-hidden="true">↘</span></a>
              <a className="text-link" href="#capabilities">Browse capabilities <span aria-hidden="true">→</span></a>
            </div>
          </div>
        } />
        <section id="capabilities" className="section shell" aria-labelledby="capabilities-title">
          <div className="section-heading">
            <h2 id="capabilities-title">Explore capabilities</h2>
            <p>Find the service you need. Paid prices are checked when you submit a request.</p>
          </div>
          <div className="capability-list">
            {capabilities.map((service) => (
              <article className="capability" key={service.id}>
                <div>
                  <h3><Link className="text-link" href={service.page}>{service.label}</Link></h3>
                  <p>{service.description}</p>
                </div>
                <span className="format">{service.format}</span>
              </article>
            ))}
            <article className="capability">
              <div><h3><a className="text-link" href="#task">Hedera x402 directory export</a></h3>
                <p>Download offers listed by Blocky402, including the endpoint, payment asset and listed price. No wallet required.</p></div>
              <span className="format">Free CSV</span>
            </article>
          </div>
        </section>
        <section id="how-it-works" className="tinted-section" aria-labelledby="how-title">
          <div className="section shell">
            <div className="section-heading">
              <h2 id="how-title">How it works</h2>
              <p>One request and a single price for the work.</p>
            </div>
            <ol className="steps">
              <li><h3>Describe the work</h3><p>Set a deadline and budget and tell us what you need back.</p></li>
              <li><h3>Review your quote</h3><p>Check the fixed price, deadline, and expected output before you pay.</p></li>
              <li><h3>Receive the result</h3><p>TaskRoute handles supplier calls and returns the output to your order.</p></li>
            </ol>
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
