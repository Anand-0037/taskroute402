"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { isCapabilityNetwork, paymentNetwork, type CapabilityNetwork } from "@/lib/capabilities";
import type { CatalogListing, SourceReference } from "@/lib/catalog-listing";
import { CatalogListings } from "./catalog-results";
import styles from "./supplier-discovery.module.css";

type WebLead = { url: string; title: string; description: string; networkHint?: string };
type SourceReport = SourceReference & { status: "ok" | "partial" | "unavailable"; offers: number };
type DiscoveryResult = {
  network: CapabilityNetwork;
  query: string;
  terms: string[];
  interpreted: boolean;
  interpretation?: "not_requested" | "applied" | "fallback";
  catalog: {
    available: boolean; partial: boolean; listings: CatalogListing[]; offers: number;
    csv?: string; exportedOffers?: number; sources?: SourceReport[];
  };
  web: { state: "not_requested" | "unconfigured" | "available" | "unavailable"; provider?: "firecrawl" | "github"; leads: WebLead[] };
};

const networkLabel = {
  "hedera:testnet": "Hedera testnet",
  "hedera:mainnet": "Hedera mainnet",
} satisfies Record<CapabilityNetwork, string>;

function webResultMessage(state: DiscoveryResult["web"]["state"]) {
  if (state === "unconfigured") return "Public web search is not configured.";
  if (state === "unavailable") return "Public web search is temporarily unavailable.";
  return "No web leads were returned.";
}

function externalLeadUrl(value: string) {
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password ? url.href : null;
}

function downloadCatalog(csv: string, network: CapabilityNetwork) {
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = network === paymentNetwork ? "taskroute-hedera-testnet-filtered-suppliers.csv" : "taskroute-hedera-mainnet-filtered-suppliers.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function SupplierDiscovery({ initialNetwork, initialQuery = "" }: {
  initialNetwork: CapabilityNetwork; initialQuery?: string;
}) {
  const id = useId();
  const [query, setQuery] = useState(initialQuery);
  const [network, setNetwork] = useState(initialNetwork);
  const [includeWeb, setIncludeWeb] = useState(false);
  const [useAI, setUseAI] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => { running.current?.abort(); }, []);
  const [error, setError] = useState("");
  const [result, setResult] = useState<DiscoveryResult | null>(null);

  function clearSearch() {
    running.current?.abort();
    running.current = null;
    setSubmitting(false);
    setError("");
    setResult(null);
  }

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (running.current) return;
    const researchQuery = query.trim();
    if (!researchQuery) {
      setError("Enter a service or supplier to search for.");
      return;
    }

    const controller = new AbortController();
    running.current = controller;
    setSubmitting(true);
    setError("");
    setResult(null);
    try {
      const response = await fetch("/api/discovery", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: researchQuery, network, includeWeb, useAI }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      });
      const data = await response.json();
      if (running.current !== controller || controller.signal.aborted) return;
      if (!response.ok && response.status !== 503) {
        setError(typeof data?.message === "string" ? data.message : "Supplier search could not run. Try again.");
        return;
      }
      if (!data || data.network !== network || typeof data.query !== "string" || !Array.isArray(data.terms) ||
          !Array.isArray(data.catalog?.listings) || !Array.isArray(data.web?.leads)) {
        setError("Supplier search returned an unexpected response. Try again.");
        return;
      }
      setResult(data);
    } catch {
      if (running.current === controller && !controller.signal.aborted) setError("Supplier search did not finish. Try again.");
    } finally {
      if (running.current === controller) {
        running.current = null;
        setSubmitting(false);
      }
    }
  }

  const csv = result?.catalog.csv;

  return (
    <>
      <form onSubmit={search} className={styles.form} aria-busy={submitting}>
        <div className={styles.fields}>
          <label htmlFor={id + "-query"}>What supplier service do you need?
            <input id={id + "-query"} value={query} onChange={event => { clearSearch(); setQuery(event.target.value); }}
              placeholder="Example: transcribe audio into text" required minLength={2} maxLength={240} />
          </label>
          <div className={styles.networkField}>
            <label htmlFor={id + "-network"}>Network</label>
            <select id={id + "-network"} value={network} onChange={event => {
              const next = event.target.value;
              if (!isCapabilityNetwork(next) || next === network) return;
              clearSearch();
              setNetwork(next);
            }}>
              <option value="hedera:testnet">Hedera testnet</option>
              <option value="hedera:mainnet">Hedera mainnet</option>
            </select>
          </div>
        </div>
        <label htmlFor={id + "-ai"} className={styles.webOption}>
          <input id={id + "-ai"} type="checkbox" checked={useAI}
            aria-describedby={id + "-ai-note"} onChange={event => { clearSearch(); setUseAI(event.target.checked); }} />
          Use AI to interpret my request
        </label>
        <p className={styles.hint} id={id + "-ai-note"}>
          The configured model can turn a public description into catalog search terms. Your selected network stays fixed.
        </p>
        <label htmlFor={id + "-web"} className={styles.webOption}>
          <input id={id + "-web"} type="checkbox" checked={includeWeb}
            aria-describedby={id + "-web-note"} onChange={event => { clearSearch(); setIncludeWeb(event.target.checked); }} />
          Include public web leads
        </label>
        <p className={styles.hint} id={id + "-web-note"}>
          Search public repositories or web pages for leads. Use public information only.
        </p>
        <button type="submit" className="primary-button" disabled={submitting}>
          {submitting ? "Searching…" : "Find suppliers"}
        </button>
      </form>
      <div role="status" className={styles.status}>
        {submitting ? "Checking supplier sources." : result
          ? "Sources checked for " + networkLabel[result.network] + "." : null}
      </div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {result && <div className={styles.results}>
        <header className={styles.resultHeader}>
          <p><strong>{result.query}</strong> on {networkLabel[result.network]}</p>
          {result.interpretation === "fallback" && <p className={styles.hint}>
            AI interpretation was unavailable for this search. These results use catalog terms.
          </p>}
          {result.terms.length > 0 && <p className={styles.hint}>
            {result.interpreted ? "AI-interpreted terms" : "Terms checked"} {result.terms.join(" · ")}
          </p>}
        </header>
        <section aria-labelledby={id + "-catalog"}>
          <div className={styles.resultHeading}>
            <h3 id={id + "-catalog"}>Indexed x402 offers</h3>
            {csv && result.catalog.offers > 0 &&
              <button type="button" className="outline-button"
                onClick={() => downloadCatalog(csv, result.network)}>Download results CSV</button>}
          </div>
          {!result.catalog.available ? <p>The connected catalogs are temporarily unavailable. Try again shortly.</p>
            : <>
              {result.catalog.partial && <p>Some catalog sources did not respond.</p>}
              {csv && result.catalog.exportedOffers !== undefined && result.catalog.exportedOffers < result.catalog.offers &&
                <p className={styles.hint}>The CSV includes the first {result.catalog.exportedOffers} matching offers.</p>}
              {result.catalog.listings.length > 0 ? <>
                <p className={styles.hint}>Showing {result.catalog.listings.length} of {result.catalog.offers} matching offers.
                  {" "}Pricing evidence is shown for each offer.</p>
                <CatalogListings listings={result.catalog.listings} />
              </> : <p>{result.terms.some(term => /video|ugc/i.test(term))
                ? `No indexed video-generation suppliers found on ${networkLabel[result.network]}.`
                : `No indexed offers matched this search on ${networkLabel[result.network]}.`}
                {" "}{result.catalog.partial ? "Some sources were unavailable; this is not a complete catalog check." :
                  "Try a more specific capability or supplier domain."}</p>}
            </>}
          {!!result.catalog.sources?.length && <details className={styles.sources} open={result.catalog.offers === 0}>
            <summary>Catalog sources checked</summary>
            <ul>{result.catalog.sources.map(source => <li key={source.url}>
              {source.name} · {source.status === "ok" ? source.offers + " offers" : source.status === "partial" ? "partial response" : "unavailable"}
            </li>)}</ul>
          </details>}
          <p><a href={`/api/catalog?network=${encodeURIComponent(result.network)}&format=csv`}>Export full {networkLabel[result.network]} catalog CSV</a></p>
        </section>
        {result.web.state !== "not_requested" && <section aria-labelledby={id + "-leads"}>
          <h3 id={id + "-leads"}>{result.web.provider === "github" ? "Unverified GitHub project leads" : "Unverified web leads"}</h3>
          <p className={styles.hint}>{result.web.provider === "github" ? "These public repositories may describe relevant suppliers." : "These pages may describe relevant suppliers."}{" "}Their payment networks and prices are unverified.</p>
          {result.web.leads.length > 0
            ? <ul className={styles.leadList}>{result.web.leads.map(lead => {
              const url = externalLeadUrl(lead.url);
              return <li key={lead.url}>
                {url ? <a href={url} target="_blank" rel="noopener noreferrer nofollow">{lead.title || new URL(url).hostname}</a>
                  : <strong>{lead.title || "Supplier lead"}</strong>}
                {lead.description && <p>{lead.description}</p>}
                <p className={styles.hint}>Network: {lead.networkHint ?? "unverified"} · Price: unverified · x402 support: unverified. Research lead only; not a payable offer.</p>
              </li>;
            })}</ul>
            : <p>{webResultMessage(result.web.state)}</p>}
        </section>}
      </div>}
    </>
  );
}
