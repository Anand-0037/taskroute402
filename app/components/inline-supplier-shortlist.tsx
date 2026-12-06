import type { CapabilityNetwork } from "@/lib/capabilities";
import { catalogHttpsUrl } from "@/lib/catalog-listing";
import styles from "./inline-supplier-shortlist.module.css";

export type SupplierDiscoveryResult = {
  network: CapabilityNetwork;
  state: "available" | "unavailable";
  partial: boolean;
  steps: Array<{
    query: string;
    offers: number;
    listings: Array<{ name: string; description: string; endpoint: string; price: string; source: string }>;
  }>;
};

function publicSupplierEndpoint(endpoint: string) {
  const url = catalogHttpsUrl(endpoint);
  if (!url || url.port || url.hash || !/\.[a-z][a-z0-9-]*$/i.test(url.hostname) ||
      /\.(localhost|local|internal|test|invalid)$/i.test(url.hostname)) return null;
  return url;
}

export function InlineSupplierShortlist({ discovery, selectedNetwork }: {
  discovery: SupplierDiscoveryResult;
  selectedNetwork: CapabilityNetwork;
}) {
  if (discovery.network !== selectedNetwork || !Array.isArray(discovery.steps)) return null;
  const network = discovery.network === "hedera:mainnet" ? "Hedera mainnet" : "Hedera testnet";
  return <section className={styles.discovery} aria-labelledby="supplier-match-title">
    <header>
      <h3 id="supplier-match-title">Supplier shortlist</h3>
      <p>{network}</p>
    </header>
    <p>Catalog listings only. TaskRoute has no quote for this request and cannot fulfill it from these listings.</p>
    {discovery.state === "unavailable"
      ? <p>Supplier search is temporarily unavailable.</p>
      : discovery.partial && <p>Some catalogs were unavailable. Coverage is partial.</p>}
    {discovery.steps.length > 0 && <ol className={styles.steps}>
      {discovery.steps.map(({ query, offers, listings }) => <li key={query}>
        <h4>{query || "Supplier search"}</h4>
        {offers > 0 ? <p>{offers} {offers === 1 ? "matching offer" : "matching offers"}</p>
          : discovery.state === "available" && <p>No matching offers in the catalogs checked.</p>}
        {listings.length > 0 && <ul className={styles.matches}>
          {listings.slice(0, 3).map(({ name, description, endpoint, price, source }, index) => {
            const url = publicSupplierEndpoint(endpoint);
            const label = name || url?.hostname || "Supplier listing";
            return <li key={endpoint + "-" + index}>
              <strong>{label}</strong>
              {description && <p>{description}</p>}
              {url && <a className="text-link" href={url.href} target="_blank" rel="noopener noreferrer"
                aria-label={"Open " + label + " endpoint in a new tab"}>{url.hostname + url.pathname}</a>}
              <p className={styles.meta}>
                {price && <>Catalog price {price}</>}
                {price && source ? " · " : null}
                {source}
              </p>
            </li>;
          })}
        </ul>}
      </li>)}
    </ol>}
  </section>;
}
