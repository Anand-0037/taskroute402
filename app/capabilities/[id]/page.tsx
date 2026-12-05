import Link from "next/link";
import { notFound } from "next/navigation";
import { capabilityGuides, isCapabilityNetwork, paymentNetwork } from "@/lib/capabilities";
import { searchCatalog } from "@/server/catalog";
import { pageMetadata } from "@/lib/site";

type RouteProps = { params: Promise<{ id: string }>; searchParams: Promise<{ network?: string; q?: string }> };

export const dynamicParams = false;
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
  const filters = directory ? await searchParams : {};
  const network = isCapabilityNetwork(filters.network) ? filters.network : paymentNetwork;
  const query = typeof filters.q === "string" ? filters.q.slice(0, 120) : "";
  const result = directory && filters.network ? await searchCatalog(network, query).catch(() => null) : null;
  return (
    <main className="section shell docs-content">
      <Link className="text-link" href="/">← TaskRoute 402</Link>
      <h1>{title}</h1>
      <p>{capability.description}</p>
      <Link className="primary-button" href={"/?" + new URLSearchParams({ capability: capability.id, network }) + "#request"}>Request this capability</Link>

      {directory && <section aria-labelledby="catalog-search-title">
        <h2 id="catalog-search-title">Search live listings</h2>
        <form className="catalog-search">
          <label>Network<select name="network" defaultValue={network}>
            <option value="hedera:testnet">Hedera testnet</option><option value="hedera:mainnet">Hedera mainnet</option>
          </select></label>
          <label>Capability or endpoint<input name="q" defaultValue={query} maxLength={120} /></label>
          <button className="outline-button" type="submit">Search listings</button>
        </form>
        <p>Free discovery from connected catalogs and operators. Listings and unsigned quotes do not prove delivery.</p>
        {filters.network && (!result?.available ? <p role="status">The x402 sources are unavailable. Try again shortly.</p> : <>
          <p role="status">{result.listings.length} {result.listings.length === 1 ? "offer" : "offers"} on {network.replace("hedera:", "Hedera ")}.
            {result.partial && " Some sources did not complete."}</p>
          <details><summary>Sources checked</summary>
            <ul>{result.sources.map(source => <li key={source.url}>{source.name} · {source.status} · {source.offers} offers</li>)}</ul>
            <time dateTime={result.observedAt}>{result.observedAt}</time>
          </details>
          <ul className="catalog-search-results">{result.listings.map(listing =>
            <li key={JSON.stringify([listing.endpoint, listing.method, listing.asset, listing.payTo, listing.scheme])}>
              <a className="text-link" href={listing.endpoint} target="_blank" rel="noreferrer">{listing.endpoint}</a>
              {listing.description && <p>{listing.description}</p>}
              <span>{listing.method && listing.method + " / "}{listing.amountAtomic} atomic units of {listing.asset}</span>
              <p>{listing.priceEvidence === "live-challenge" ? "Unsigned 402 checked" : "Advertised terms"} · {listing.sources.map(source => source.name).join(" / ")}</p>
            </li>)}</ul>
        </>)}
      </section>}

      <h2>What can I request?</h2>
      <p>{inputs} Example task: <code>{capability.exampleTask}</code>.</p>

      <h2>What does the result include?</h2>
      <p>{output}</p>

      {capability.requiresPayment ? <>
      <h2>What will I pay?</h2>
      <p>Set a maximum budget in test HBAR. A live quote gives you the fixed price and its expiry before you approve payment. With MetaMask, the wallet displays network fees separately.</p>

      <h2>What if delivery fails?</h2>
      <p>Check the original order for review or refund status. Use its saved receipt to reopen it. The order displays a refund transaction once Hedera confirms it.</p>

      <h2>Call from an agent</h2>
      <pre><code>{'npm run agent:buy -- --capability ' + capability.id + ' --max-hbar 0.05 "' + capability.exampleTask + '"'}</code></pre>
      <p><Link href="/docs#agent-client">Configure the agent client or read the full integration guide</Link></p>
      </> : <>
        <h2>What will I pay?</h2>
        <p>This lookup is free on both Hedera networks. You can run it without connecting a wallet.</p>
        <h2>Call from an agent</h2>
        <p>{directory && <>Search via <code>GET /api/catalog?network=hedera:testnet&amp;q=price</code>. For a CSV, </>}POST to <code>/api/quote</code> with the example task and a <code>network</code> of <code>hedera:testnet</code> or <code>hedera:mainnet</code>.</p>
      </>}
    </main>
  );
}
