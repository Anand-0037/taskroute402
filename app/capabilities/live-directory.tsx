"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { catalogOrderLink, catalogPrice, type CatalogListing, type SourceReference } from "@/lib/catalog-listing";
import styles from "./capabilities.module.css";

type Network = "hedera:testnet" | "hedera:mainnet";
type SourceStatus = SourceReference & { status: "ok" | "partial" | "unavailable"; offers: number };
type Snapshot = { network: Network; observedAt: string; sources: SourceStatus[]; listings: CatalogListing[] };

const networks: Network[] = ["hedera:testnet", "hedera:mainnet"];
const refreshMs = 60_000;
const pageSize = 24;

const quickFilters = [
  { label: "LLM chat", query: "chat" },
  { label: "Image generation", query: "image" },
  { label: "Text-to-speech", query: "speech" },
  { label: "Crypto prices", query: "price" },
  { label: "Bounties", query: "bounties" },
  { label: "Anthropic", query: "anthropic" },
  { label: "OpenAI", query: "openai" },
  { label: "Google", query: "google" },
];

const aliases: Record<string, string[]> = {
  llm: ["chat"], chat: ["llm", "completion"], tts: ["speech"], voice: ["speech"], speech: ["tts"],
  image: ["images"], picture: ["image"], crypto: ["btc", "eth", "hbar", "market", "price"], price: ["quote", "market"],
  bounty: ["bounties"], bounties: ["contests", "bounty"], claude: ["anthropic"], gpt: ["openai"], gemini: ["google"],
};

function category(listing: CatalogListing) {
  const text = (listing.endpoint + " " + listing.description).toLowerCase();
  if (/audio\/speech|text-to-speech|\btts\b/.test(text)) return "Speech";
  if (/images\/generations|image generation/.test(text)) return "Image";
  if (/chat\/completions|\bllm\b|chat completion|inference/.test(text)) return "LLM";
  if (/price|market|btc|quote|signal/.test(text)) return "Market data";
  if (/bount|contest|hackathon|feed/.test(text)) return "Data feed";
  return "API";
}

function searchable(listing: CatalogListing) {
  return [listing.endpoint, listing.operator, listing.model, listing.description, category(listing)].join(" ").toLowerCase();
}

function matches(text: string, query: string) {
  const words = query.toLowerCase().match(/[\p{L}\p{N}.]+/gu) ?? [];
  return words.every(word => text.includes(word) || aliases[word]?.some(alias => text.includes(alias)));
}

const evidenceOrder = { "live-challenge": 0, "operator-manifest": 1, directory: 2 } as const;
const evidenceLabel = { "live-challenge": "Live 402 verified", "operator-manifest": "Operator published", directory: "Directory listing" } as const;

function ago(timestamp: number, now: number) {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  return seconds < 5 ? "just now" : seconds < 60 ? seconds + "s ago" : Math.round(seconds / 60) + "m ago";
}

export function LiveDirectory() {
  const [snapshots, setSnapshots] = useState<Partial<Record<Network, Snapshot>>>({});
  const [errors, setErrors] = useState<Partial<Record<Network, string>>>({});
  const [loading, setLoading] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [query, setQuery] = useState("");
  const [network, setNetwork] = useState<"all" | Network>("all");
  const [liveOnly, setLiveOnly] = useState(false);
  const [shown, setShown] = useState(pageSize);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    await Promise.all(networks.map(async target => {
      try {
        const reply = await fetch("/api/catalog?" + new URLSearchParams({ network: target, q: "" }), { cache: "no-store", signal });
        const data = await reply.json().catch(() => null);
        if (!reply.ok || !data || !Array.isArray(data.listings)) {
          throw Error(reply.status === 429 ? "Refreshing shortly." : data?.message ?? "Sources are refreshing.");
        }
        setSnapshots(previous => ({ ...previous, [target]: data as Snapshot }));
        setErrors(previous => ({ ...previous, [target]: undefined }));
      } catch (error) {
        if (signal?.aborted) return;
        setErrors(previous => ({ ...previous, [target]: error instanceof Error ? error.message : "Sources are refreshing." }));
      }
    }));
    if (!signal?.aborted) { setUpdatedAt(Date.now()); setLoading(false); }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const refresh = setInterval(() => { if (!document.hidden) void load(controller.signal); }, refreshMs);
    const clock = setInterval(() => setNow(Date.now()), 5_000);
    return () => { controller.abort(); clearInterval(refresh); clearInterval(clock); };
  }, [load]);

  const all = useMemo(() => networks.flatMap(target => snapshots[target]?.listings.map(listing => ({ listing, text: searchable(listing) })) ?? []), [snapshots]);
  const results = useMemo(() => all
    .filter(({ listing, text }) => (network === "all" || listing.network === network) &&
      (!liveOnly || listing.priceEvidence === "live-challenge") && matches(text, query))
    .sort((a, b) => evidenceOrder[a.listing.priceEvidence] - evidenceOrder[b.listing.priceEvidence] ||
      Number(!!b.listing.order) - Number(!!a.listing.order) || (a.listing.operator ?? "~").localeCompare(b.listing.operator ?? "~"))
    .map(({ listing }) => listing), [all, network, liveOnly, query]);

  const counts = networks.map(target => snapshots[target]?.listings.length ?? 0);
  const sources = networks.flatMap(target => snapshots[target]?.sources ?? []);
  const sourceNames = [...new Set(sources.map(source => source.name))];
  const online = sourceNames.filter(name => sources.some(source => source.name === name && source.status !== "unavailable")).length;
  const liveCount = all.filter(({ listing }) => listing.priceEvidence === "live-challenge").length;

  return (
    <section className={styles.live} id="live-directory" aria-labelledby="live-title">
      <div className={styles.liveHead}>
        <div>
          <p className={styles.eyebrow}><span className={styles.pulse} aria-hidden="true" /> Live x402 network</p>
          <h2 id="live-title">Search every Hedera x402 endpoint in real time</h2>
          <p>TaskRoute reads x402 directories, operator catalogs and live HTTP 402 challenges on Hedera testnet and mainnet, then routes your work to the best supplier.</p>
        </div>
        <dl className={styles.stats}>
          <div><dt>Endpoints</dt><dd>{(counts[0] + counts[1]).toLocaleString()}</dd></div>
          <div><dt>Testnet</dt><dd>{counts[0]}</dd></div>
          <div><dt>Mainnet</dt><dd>{counts[1]}</dd></div>
          <div><dt>Live 402 checks</dt><dd>{liveCount}</dd></div>
        </dl>
      </div>

      <div className={styles.toolbar}>
        <label className={styles.search}>
          <span className="sr-only">Search x402 endpoints</span>
          <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M10 3a7 7 0 0 1 5.6 11.2l4.6 4.6-1.4 1.4-4.6-4.6A7 7 0 1 1 10 3Zm0 2a5 5 0 1 0 0 10 5 5 0 0 0 0-10Z" /></svg>
          <input type="search" value={query} maxLength={120} placeholder="Try “claude”, “image”, “btc price”, “speech”…"
            onChange={event => { setQuery(event.target.value); setShown(pageSize); }} />
        </label>
        <div className={styles.segment} role="group" aria-label="Network">
          {(["all", ...networks] as const).map(value => (
            <button key={value} type="button" aria-pressed={network === value} onClick={() => { setNetwork(value); setShown(pageSize); }}>
              {value === "all" ? "Both" : value === "hedera:testnet" ? "Testnet" : "Mainnet"}
            </button>
          ))}
        </div>
        <label className={styles.toggle}>
          <input type="checkbox" checked={liveOnly} onChange={event => { setLiveOnly(event.target.checked); setShown(pageSize); }} />
          Live 402 verified only
        </label>
      </div>

      <div className={styles.chips}>
        {quickFilters.map(filter => (
          <button key={filter.query} type="button" aria-pressed={query === filter.query}
            onClick={() => { setQuery(query === filter.query ? "" : filter.query); setShown(pageSize); }}>{filter.label}</button>
        ))}
      </div>

      <div className={styles.statusLine} role="status">
        <span>{loading && !updatedAt ? "Reading live sources…" : results.length.toLocaleString() + " matching endpoints"}</span>
        <span>{sourceNames.length ? online + " of " + sourceNames.length + " sources online" : ""}
          {updatedAt && <> · Updated {ago(updatedAt, now)}</>}
          <button type="button" className={styles.refresh} onClick={() => void load()} disabled={loading}>{loading ? "Refreshing…" : "Refresh"}</button>
        </span>
      </div>
      {networks.some(target => errors[target] && !snapshots[target]) &&
        <p className={styles.notice}>Some sources are still loading. {networks.map(target => errors[target]).filter(Boolean)[0]}</p>}

      {loading && !all.length ? (
        <ul className={styles.results} aria-hidden="true">{Array.from({ length: 6 }, (_, index) => <li key={index} className={styles.skeleton} />)}</ul>
      ) : (
        <ul className={styles.results}>
          {results.slice(0, shown).map(listing => {
            const price = listing.priceNote ?? catalogPrice(listing) ?? listing.amountAtomic + " atomic units";
            const path = (() => { try { const url = new URL(listing.endpoint); return url.host + url.pathname; } catch { return listing.endpoint; } })();
            return (
              <li key={JSON.stringify([listing.network, listing.endpoint, listing.method, listing.asset, listing.payTo, listing.model])} className={styles.result}>
                <div className={styles.resultTop}>
                  <span className={styles.tag} data-kind={category(listing)}>{category(listing)}</span>
                  <span className={styles.net} data-net={listing.network}>{listing.network === "hedera:testnet" ? "Testnet" : "Mainnet"}</span>
                </div>
                <h3>{listing.model ?? listing.operator ?? path}</h3>
                <p className={styles.operator}>{listing.operator ?? "Independent supplier"} · <code>{listing.method || "HTTP"} {path}</code></p>
                {listing.description && <p className={styles.desc}>{listing.description}</p>}
                <div className={styles.resultFoot}>
                  <strong>{price}</strong>
                  <span className={styles.evidence} data-evidence={listing.priceEvidence}>{evidenceLabel[listing.priceEvidence]}</span>
                </div>
                {listing.order && <a className={styles.quoteLink} href={catalogOrderLink(listing.order)}>Order through TaskRoute →</a>}
              </li>
            );
          })}
        </ul>
      )}
      {!loading && all.length > 0 && !results.length && <p className={styles.empty}>No endpoints match “{query}”. Try a broader keyword such as “chat”, “image” or “price”.</p>}
      {results.length > shown && (
        <button type="button" className={"outline-button " + styles.more} onClick={() => setShown(value => value + pageSize)}>
          Show more ({results.length - shown} remaining)
        </button>
      )}
      <p className={styles.footnote}>Prefer an API? <a className="text-link" href="/api/catalog?network=hedera:testnet&q=">GET /api/catalog</a> returns the same data as JSON, or add <code>&amp;format=csv</code> for a spreadsheet.</p>
    </section>
  );
}
