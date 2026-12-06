import Link from "next/link";
import { notFound } from "next/navigation";
import { ConditionalExample } from "@/app/components/conditional-example";
import { conditionalMarketId } from "@/lib/conditional-market";
import { capabilityGuides, isCapabilityNetwork, needsRhizoWorker, paymentNetwork } from "@/lib/capabilities";
import { scoutbookFeed } from "@/lib/scoutbook-task";
import { searchCatalog } from "@/server/catalog";
import { pageMetadata } from "@/lib/site";
import { CatalogFilter, CatalogListings, CatalogResultActions } from "@/app/components/catalog-results";
import { SupplierDiscovery } from "@/app/components/supplier-discovery";
import { publicCheckoutBlocker } from "@/server/checkout-readiness";

type RouteProps = { params: Promise<{ id: string }>; searchParams: Promise<{ network?: string; q?: string }> };

export const dynamicParams = false;
export const dynamic = "force-dynamic";
export function generateStaticParams() {
  return capabilityGuides.map(({ capability }) => ({ id: capability.id }));
}

async function getGuide(params: RouteProps["params"]) {
  const { id } = await params;
  return capabilityGuides.find(({ capability }) => capability.id === id) ?? notFound();
}

export async function generateMetadata({ params }: RouteProps) {
  const { capability, searchTitle, searchDescription } = await getGuide(params);
  return pageMetadata(capability.page, searchTitle, searchDescription);
}

export default async function CapabilityPage({ params, searchParams }: RouteProps) {
  const { capability, title, inputs, output } = await getGuide(params);
  const directory = capability.id === "x402-directory";
  const conditional = capability.id === conditionalMarketId;
  const scoutbook = capability.id === scoutbookFeed.id;
  const checkoutReady = capability.requiresPayment &&
    await publicCheckoutBlocker(needsRhizoWorker(capability.id), conditional, false, scoutbook ? "scoutbook" : false) === null;
  const exampleBudget = scoutbook ? "0.09" : needsRhizoWorker(capability.id) ? "0.2" : "0.05";
  const requestHref = "/?" + new URLSearchParams({ capability: capability.id, network: paymentNetwork }) + "#request";
  const filters = directory ? await searchParams : {};
  const network = isCapabilityNetwork(filters.network) ? filters.network : paymentNetwork;
  const query = typeof filters.q === "string" ? filters.q.trim().slice(0, 120) : "";
  const searched = directory && filters.q !== undefined;
  const result = searched ? await searchCatalog(network, query).catch(() => null) : null;
  return (
    <main className="section shell docs-content">
      <Link className="text-link" href="/capabilities">← All capabilities</Link>
      <h1>{title}</h1>
      <p>{capability.description}</p>
      {conditional && <ConditionalExample />}
      {directory ? <Link className="primary-button" href="#catalog-search-title">Search listings</Link>
        : <Link className="primary-button" href={requestHref}>
          {capability.requiresPayment ? checkoutReady ? "Check quote" : conditional ? "Try live price preview" : "Preview price" : "Look up network rate"}
        </Link>}
      {capability.requiresPayment && !checkoutReady &&
        <p className="checkout-notice"><strong>Quote preview</strong> · Hedera testnet checkout is unavailable.</p>}

      {directory && <section aria-labelledby="catalog-search-title">
        <h2 id="catalog-search-title">Find suppliers for a task</h2>
        <SupplierDiscovery initialNetwork={network} initialQuery={query} />
        {searched && <details>
          <summary>Exact catalog lookup for this link</summary>
          <CatalogFilter network={network} query={query} interpreted={false} />
          {!result?.available ? <p role="status">The x402 sources are unavailable. Try again shortly.</p> : <>
          <CatalogResultActions network={network} query={query} total={result.listings.length} shown={result.listings.length} />
          {result.partial && <p>Some sources did not complete. The export includes the available results.</p>}
          <details><summary>Sources checked</summary>
            <ul>{result.sources.map(source => <li key={source.url}>{source.name} · {source.status} · {source.offers} offers</li>)}</ul>
            Catalog refreshed <time dateTime={result.observedAt}>{result.observedAt}</time>
          </details>
          <CatalogListings listings={result.listings} />
        </>}
        </details>}
      </section>}

      <h2>What can I request?</h2>
      <p>{inputs} Example task: <code>{capability.exampleTask}</code>.</p>

      <h2>What does the result include?</h2>
      <p>{output}</p>

      {capability.requiresPayment ? <>
      <h2>What will I pay?</h2>
      <p>Set a maximum budget in test HBAR. {checkoutReady
        ? "A quote gives you the fixed price and its expiry before you approve payment."
        : "Compare the estimated order total with your budget while checkout is unavailable."} With MetaMask, the wallet displays network fees separately.</p>

      <h2>What if delivery fails?</h2>
      <p>Check the original order for review or refund status. Use its saved receipt to reopen it. The order displays a refund transaction once Hedera confirms it.</p>

      <h2>Call from an agent</h2>
      <pre><code>{'npm run agent:buy -- --capability ' + capability.id + ' --max-hbar ' + exampleBudget + ' "' + capability.exampleTask + '"'}</code></pre>
      <p><Link href="/docs#agent-client">Configure the agent client or read the full integration guide</Link></p>
      </> : <>
        <h2>What will I pay?</h2>
        <p>This lookup is free on both Hedera networks. You can run it without connecting a wallet.</p>
        <h2>Call from an agent</h2>
        {directory ? <p>Use <code>POST /api/discovery</code> for task-based supplier search or
          <code> GET /api/catalog?network=hedera:testnet&amp;q=price</code> for an exact catalog lookup.
          Add <code>&amp;format=csv</code> to the catalog URL to download matching offers.</p>
          : <p>POST to <code>/api/quote</code> with the example task and a <code>network</code> of <code>hedera:testnet</code> or <code>hedera:mainnet</code>.</p>}
      </>}
    </main>
  );
}
