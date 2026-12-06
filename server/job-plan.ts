import { jobSubject, jobTemplate, type JobPlan, type JobStep } from "../lib/job-plan";
import type { CatalogListing } from "../lib/catalog-listing";
import { searchCatalog } from "./catalog";
import { checkVideoSupplierOffer } from "./video-supplier";
import { networkExchangeRate } from "./network-exchange-rate";

// TaskRoute's contribution on a multi-agent job: a share of supplier cost, with a floor that pays for
// orchestration, validation, assembly and refund risk across several suppliers.
export const jobMarginRate = 0.35;
export const jobMinimumMarginUsd = 0.05;
const secondsPerClip = 5;
const defaultVideoSeconds = 15;
const voiceoverCharacters = 1000; // Speech is priced per 1,000 characters; short ad reads fit in one unit.
const researchEstimateUsd = 0.005; // Firecrawl search on TaskRoute's API account (metered credits).

const networkLabels: Record<string, string> = {
  "hedera:testnet": "Hedera testnet", "hedera:mainnet": "Hedera mainnet", "eip155:8453": "Base", api: "API account",
};

const micro = (value: number) => Math.round(value * 1e6) / 1e6;

export function jobPlanConstraintWarnings(task: string, steps: JobStep[], buyerPriceUsd: number) {
  const warnings: string[] = [];
  const testnetOnly = /\b(?:only|exclusively)\s+(?:(?:on|with|via|using)\s+)?(?:Hedera\s+)?testnet\b|\b(?:Hedera\s+)?testnet\s+(?:suppliers?|agents?|services?|apis?)\s+only\b|\b(?:Hedera\s+)?testnet\s+only\b/i.test(task);
  if (testnetOnly) {
    const incompatible = [...new Set(steps.filter(step => step.network !== "hedera:testnet").map(step => step.networkLabel))];
    if (incompatible.length) warnings.push("Your Hedera testnet-only requirement cannot be met by these leads: " + incompatible.join(", ") + " would be needed.");
  }
  const before = /\b(under|below|less than|at most|max(?:imum)?|within|budget(?: of)?)\s+\$(\d{1,5}(?:\.\d{1,2})?)\b/i.exec(task);
  const after = /\$(\d{1,5}(?:\.\d{1,2})?)\s+(max(?:imum)?|budget|limit)\b/i.exec(task);
  const cap = before ? Number(before[2]) : after ? Number(after[1]) : null;
  const strict = before ? /^(?:under|below|less than)$/i.test(before[1]) : false;
  if (cap !== null && (strict ? buyerPriceUsd >= cap : buyerPriceUsd > cap)) {
    warnings.push("The illustrative combined price $" + buyerPriceUsd.toFixed(2) + " does not fit your $" + cap.toFixed(2) + " USD limit.");
  }
  return warnings;
}

export function videoDurationSeconds(task: string) {
  const durations = [...task.matchAll(/\b(\d{1,2})\s*[- ]?\s*(?:seconds?|secs?|s)\b/gi)]
    .map(match => Number(match[1])).filter(seconds => seconds >= 5 && seconds <= 60);
  return durations.length ? Math.max(...durations) : defaultVideoSeconds;
}

type Snapshot = { testnet: CatalogListing[]; mainnet: CatalogListing[] };

function listingUsd(listing: CatalogListing, usdPerHbar: number | null) {
  if (listing.priceNote || !/^[1-9]\d{0,23}$/.test(listing.amountAtomic)) return null;
  const amount = Number(listing.amountAtomic);
  if (listing.asset === "0.0.0") return usdPerHbar === null ? null : amount / 1e8 * usdPerHbar;
  if (listing.asset === "0.0.429274" || listing.asset === "0.0.456858") return amount / 1e6;
  return null;
}

function cheapest(listings: CatalogListing[], match: (listing: CatalogListing) => boolean, usdPerHbar: number | null) {
  const eligible = listings.filter(listing => match(listing) && listingUsd(listing, usdPerHbar) !== null)
    .sort((a, b) => (listingUsd(a, usdPerHbar) ?? Infinity) - (listingUsd(b, usdPerHbar) ?? Infinity));
  return { best: eligible[0] ?? null, count: eligible.length };
}

const isRhizo = (path: string) => (listing: CatalogListing) => listing.endpoint === "https://api.rhizo.reza.dev/v1/" + path;
// Speech and image probes price a tiny sample, so use the operator's per-model unit prices instead.
const rhizoModel = (path: string) => (listing: CatalogListing) => isRhizo(path)(listing) && listing.model !== undefined;
const scriptModel = (listing: CatalogListing) => isRhizo("chat/completions")(listing) &&
  (listing.model === undefined || listing.model === "nvidia/nemotron-3-super-120b") && listing.asset === "0.0.0";

function catalogStep(base: Pick<JobStep, "id" | "title" | "output">, pick: ReturnType<typeof cheapest>, usdPerHbar: number | null,
  ready: boolean, units = 1, unitLabel = ""): JobStep | null {
  const listing = pick.best;
  if (!listing) return null;
  const unit = listingUsd(listing, usdPerHbar);
  const cost = unit === null ? null : micro(unit * units);
  return {
    ...base, agent: listing.operator ?? new URL(listing.endpoint).host, model: listing.model ?? (ready ? "nvidia/nemotron-3-super-120b" : undefined),
    endpoint: listing.endpoint, network: listing.network, networkLabel: networkLabels[listing.network] ?? listing.network,
    costUsd: cost, priceLabel: (units > 1 ? units + " × " : "") + (listing.priceNote ?? "") + unitLabel,
    status: ready ? "ready" : "live-agent",
    evidence: listing.priceEvidence === "live-challenge" ? "Live 402 price" : "Operator-published price",
    alternatives: Math.max(0, pick.count - 1),
  };
}

async function readSnapshot(): Promise<Snapshot> {
  const [testnet, mainnet] = await Promise.all([
    searchCatalog("hedera:testnet", "").then(result => result.listings, () => []),
    searchCatalog("hedera:mainnet", "").then(result => result.listings, () => []),
  ]);
  return { testnet, mainnet };
}

function researchStep(subject: string): JobStep {
  return {
    id: "research", title: "Brand and audience research", output: "Positioning, audience and competitor notes for " + subject,
    agent: "Firecrawl", endpoint: "https://api.firecrawl.dev/v2/search", network: "api", networkLabel: networkLabels.api,
    costUsd: researchEstimateUsd, priceLabel: "Web search · metered", status: "account", evidence: "Account rate", alternatives: 0,
  };
}

export async function planJob(task: string): Promise<JobPlan | null> {
  const template = jobTemplate(task);
  if (!template) return null;
  const subject = jobSubject(task);
  const [snapshot, video, rate] = await Promise.all([
    readSnapshot(),
    template.id === "ugc-video" ? checkVideoSupplierOffer() : Promise.resolve(null),
    networkExchangeRate("hedera:mainnet").catch(() => networkExchangeRate("hedera:testnet")).catch(() => null),
  ]);
  const usdPerHbar = rate ? Number(rate.usdPerHbar) : null;
  const videoSeconds = videoDurationSeconds(task);
  const clipsPerAd = Math.ceil(videoSeconds / secondsPerClip);
  const rhizoReady = process.env.TASKROUTE_RHIZO_TESTNET === "true";
  const steps: (JobStep | null)[] = [researchStep(subject)];
  const script = cheapest(snapshot.testnet, scriptModel, usdPerHbar);

  if (template.id === "ugc-video") {
    steps.push(
      catalogStep({ id: "script", title: "Script", output: videoSeconds + "-second script with a 3-second hook, scenes and call to action" },
        script, usdPerHbar, rhizoReady),
      catalogStep({ id: "voiceover", title: "Voiceover", output: "Natural voice read of the script (MP3)" },
        cheapest(snapshot.mainnet, rhizoModel("audio/speech"), usdPerHbar), usdPerHbar, false, Math.ceil(voiceoverCharacters / 1000), " per 1,000 characters"),
      video ? {
        id: "video", title: "Video clips", output: clipsPerAd + " vertical 5-second 720p clips toward a " + videoSeconds + "-second ad",
        agent: "x402video", model: "seedance-fast 5s 720p", endpoint: "https://api.x402video.com/generate/seedance-fast/5s-720p",
        network: video.network, networkLabel: networkLabels[video.network], costUsd: micro(Number(video.amountAtomic) / 1e6 * clipsPerAd),
        priceLabel: clipsPerAd + " clips × $" + (Number(video.amountAtomic) / 1e6).toFixed(2), status: "live-agent",
        evidence: "Live 402 price", alternatives: 0,
      } : null,
      catalogStep({ id: "thumbnail", title: "Cover frame", output: "Scroll-stopping thumbnail image" },
        cheapest(snapshot.mainnet, rhizoModel("images/generations"), usdPerHbar), usdPerHbar, false, 1, " per image"),
      catalogStep({ id: "captions", title: "Captions", output: "Timed on-screen captions (SRT) from the final script" },
        script, usdPerHbar, rhizoReady),
    );
  } else {
    steps.push(
      catalogStep({ id: "positioning", title: "Positioning and launch copy", output: "Tagline, value proposition and launch announcement" },
        script, usdPerHbar, rhizoReady),
      catalogStep({ id: "social", title: "Social posts", output: "Five platform-ready posts" }, script, usdPerHbar, rhizoReady),
      catalogStep({ id: "visuals", title: "Launch visuals", output: "Hero image for the launch" },
        cheapest(snapshot.mainnet, rhizoModel("images/generations"), usdPerHbar), usdPerHbar, false, 1, " per image"),
      catalogStep({ id: "voice", title: "Audio teaser", output: "Short voiced teaser (MP3)" },
        cheapest(snapshot.mainnet, rhizoModel("audio/speech"), usdPerHbar), usdPerHbar, false, 1, " per 1,000 characters"),
    );
  }

  const expected = template.id === "ugc-video" ? 6 : 5;
  const staffed = steps.filter((step): step is JobStep => step !== null);
  const supplierCostUsd = micro(staffed.reduce((total, step) => total + (step.costUsd ?? 0), 0));
  const marginUsd = micro(Math.max(supplierCostUsd * jobMarginRate, jobMinimumMarginUsd));
  const buyerPriceUsd = micro(supplierCostUsd + marginUsd);
  const networks = [...new Set(staffed.map(step => step.networkLabel))];
  const readySteps = staffed.filter(step => step.status === "ready");
  const covered = staffed.length;
  const baseVerdict = covered === expected
    ? "Not available for purchase yet. TaskRoute found " + expected + " listed steps, but cannot execute and assemble the full job."
    : "Not available for purchase yet. TaskRoute found only " + covered + " of " + expected + " required supplier steps.";
  const verdict = [baseVerdict, ...jobPlanConstraintWarnings(task, staffed, buyerPriceUsd)].join(" ");
  const readyTask = template.id === "ugc-video"
    ? "Ask Rhizo: Write a " + videoSeconds + "-second UGC video ad script for " + subject + ". Include a 3-second hook, short scenes with on-screen captions, and a clear call to action. Plain text, under " + Math.min(150, Math.max(30, Math.round(videoSeconds * 2.5))) + " words."
    : "Ask Rhizo: Write launch copy for " + subject + ": a tagline, a two-sentence value proposition and three short social posts. Plain text, under 150 words.";

  return {
    templateId: template.id, title: template.title + " for " + subject, subject, steps: staffed, covered,
    supplierCostUsd, marginUsd, marginRate: jobMarginRate, buyerPriceUsd,
    buyerPriceHbar: usdPerHbar ? (buyerPriceUsd / usdPerHbar).toFixed(4) : null, usdPerHbar: rate?.usdPerHbar ?? null,
    networks, separatePayments: staffed.reduce((total, step) => total + (step.id === "video" ? clipsPerAd : 1), 0), verdict,
    readyNow: readySteps.length ? { label: template.id === "ugc-video" ? "Quote a short script draft" : "Quote short launch copy", task: readyTask } : null,
    checkedAt: new Date().toISOString(),
  };
}
