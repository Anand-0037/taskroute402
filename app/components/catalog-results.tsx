import { type CapabilityNetwork, paymentNetwork } from "@/lib/capabilities";
import { catalogOrderLink, catalogPrice, catalogResultLinks, catalogUnsignedCommand, type CatalogListing } from "@/lib/catalog-listing";
import { CatalogCopy } from "./catalog-copy";
import styles from "./catalog-results.module.css";

type CatalogFilterProps = { network: CapabilityNetwork; query: string; interpreted?: boolean };

export function CatalogFilter({ network, query, interpreted = true }: CatalogFilterProps) {
  return (
    <form action="/capabilities/x402-directory" method="get" className={styles.filter}>
      <label>Network
        <select name="network" defaultValue={network} key={network}>
          <option value={paymentNetwork}>Hedera testnet</option>
          <option value="hedera:mainnet">Hedera mainnet</option>
        </select>
      </label>
      <label>{interpreted ? "Interpreted query" : "Search Hedera x402 listings"}
        <input name="q" key={query} defaultValue={query} maxLength={120} placeholder="Capability or supplier domain" />
      </label>
      <button className="outline-button" type="submit">{interpreted ? "Search with edits" : "Search listings"}</button>
      <p className={styles.hint}>A domain query matches listed supplier endpoints. Results come from the x402 catalogs.</p>
    </form>
  );
}

export function CatalogResultActions({ network, query, total, shown, preview = false }: {
  network: CapabilityNetwork; query: string; total: number; shown: number; preview?: boolean;
}) {
  const links = catalogResultLinks(network, query);
  return <div className={styles.actions}>
    <span role="status">Showing {shown} of {total} {total === 1 ? "offer" : "offers"}</span>
    {preview && <a className="text-link" href={links.full}>View full results</a>}
    <a className="text-link" href={links.csv} download>Download CSV</a>
  </div>;
}

function utcTime(timestamp: string) {
  return <time dateTime={timestamp}>{new Date(timestamp).toISOString().replace("T", " ").replace(/\\.\\d{3}Z$/, " UTC")}</time>;
}

export function CatalogListings({ listings }: { listings: CatalogListing[] }) {
  if (!listings.length) return <p>Try a capability keyword or an exact supplier domain.</p>;
  const operators = new Set(listings.map(listing => listing.operator?.trim().toLowerCase()).filter(Boolean));
  const unnamedOffers = listings.filter(listing => !listing.operator?.trim()).length;
  return (
    <>
    <p className={styles.hint}>{listings.length} {listings.length === 1 ? "offer" : "offers"} from {operators.size} named {operators.size === 1 ? "operator" : "operators"}
      {unnamedOffers ? `; ${unnamedOffers} ${unnamedOffers === 1 ? "offer has" : "offers have"} no operator listed` : ""}.
      Multiple offers from one operator are not independent suppliers.</p>
    {listings.some(listing => listing.order) && <p className={styles.hint}>A TaskRoute quote is for the finished task. TaskRoute selects the supplier when it quotes your request.</p>}
    <ul className={styles.list}>
      {listings.map(listing => {
        const price = catalogPrice(listing);
        const sample = catalogUnsignedCommand(listing);
        return (
          <li key={JSON.stringify([listing.endpoint, listing.method, listing.asset, listing.payTo, listing.scheme, listing.model])}>
            {listing.operator && <span className={styles.operator}>{listing.operator}</span>}
            <a className="text-link" href={listing.endpoint} target="_blank" rel="noreferrer">{listing.endpoint}</a>
            {listing.model && <code>{listing.model}</code>}
            {listing.description && <p>{listing.description}</p>}
            <p className={styles.summary}>
              <strong>{listing.priceNote ?? price ?? listing.amountAtomic + " atomic units"}</strong>
              <span>{listing.method || "Incomplete listing · HTTP method missing"}</span>
            </p>
            <p className={styles.evidence}>{listing.priceEvidence === "live-challenge" ? "Unsigned 402 checked" : "Advertised terms"}
              {listing.priceEvidence === "live-challenge" ? (listing.checkedAt ? <> at {utcTime(listing.checkedAt)}</> : " · Check time unavailable")
                : (listing.reportedAt ? <> · Source updated {utcTime(listing.reportedAt)}</> : " · Source update time unavailable")}
              {" · "}{listing.priceSource ?? listing.sources.map(source => source.name).join(" / ")}</p>
            {listing.order ? <a className="text-link" href={catalogOrderLink(listing.order)}>Get a TaskRoute quote</a>
              : <span className={styles.evidence}>Discovery only</span>}
            <details>
              <summary>Payment details</summary>
              <p>{listing.amountAtomic} atomic units · Asset <code>{listing.asset}</code>
                {listing.payTo && <> · Payee <code>{listing.payTo}</code></>}</p>
            </details>
            {sample && <details>
              <summary>Unsigned request example</summary>
              <p>Shows the response and payment requirements. Sends no payment authorization.</p>
              <pre className={styles.example}><code>{sample}</code></pre>
              <CatalogCopy code={sample} />
            </details>}
          </li>
        );
      })}
    </ul>
    </>
  );
}
