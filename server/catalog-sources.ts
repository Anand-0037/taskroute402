import type { CatalogRequestExample } from "../lib/catalog-listing";
import { type CapabilityNetwork, paymentNetwork } from "../lib/capabilities";

export type SourceOffer = {
  resource: unknown;
  method: unknown;
  description: unknown;
  operator?: unknown;
  terms: unknown;
  mimeType?: unknown;
  reportedAt?: unknown;
  checkedAt?: string;
  requestExample?: CatalogRequestExample;
};

export type CatalogSource = {
  name: string;
  url: string;
  evidence: "directory" | "operator-manifest" | "live-challenge";
  read: () => Promise<{ offers: SourceOffer[]; complete: boolean }>;
};

const hosts = {
  [paymentNetwork]: ["https://api.testnet.blocky402.com", "https://facilitator.amnt.io/testnet"],
  "hedera:mainnet": ["https://api.blocky402.com", "https://facilitator.amnt.io"],
} satisfies Record<CapabilityNetwork, string[]>;

type JsonRecord = Record<string, unknown>;
const object = (value: unknown): JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonRecord : {};

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body || !response.headers.get("content-type")?.includes("application/json")) throw Error("Expected a catalog JSON response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) return JSON.parse(text + decoder.decode());
      total += part.value.byteLength;
      if (total > 3_000_000) throw Error("Catalog response exceeded the read limit");
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function catalogFeed(name: string, url: string, network: CapabilityNetwork): CatalogSource {
  return {
    name, url, evidence: "directory",
    async read() {
      const signal = AbortSignal.timeout(5500);
      const offers: SourceOffer[] = [];
      const seen = new Set<string>();
      const limit = 100;
      let offset = 0;
      let total = 1;
      for (let pageCount = 0; offset < total && pageCount < 10; pageCount++) {
        const target = new URL(url);
        target.searchParams.set("limit", String(limit));
        target.searchParams.set("offset", String(offset));
        target.searchParams.set("network", network);
        let data: JsonRecord;
        try {
          const reply = await fetch(target, { headers: { Accept: "application/json" }, redirect: "error", cache: "no-store", signal });
          if (!reply.ok) throw Error("Catalog feed unavailable");
          data = object(await boundedJson(reply));
        } catch (error) {
          if (pageCount === 0) throw error;
          return { offers, complete: false };
        }
        const pagination = object(data.pagination);
        if (!Array.isArray(data.items) || typeof pagination.total !== "number" ||
            !Number.isSafeInteger(pagination.total) || pagination.total < 0 ||
            (pagination.offset !== undefined && pagination.offset !== offset)) {
          if (pageCount === 0) throw Error("Invalid catalog page");
          return { offers, complete: false };
        }
        total = pagination.total;
        if (!data.items.length) break;
        const pageKey = JSON.stringify(data.items.map(entry => object(entry).resource));
        if (seen.has(pageKey)) break;
        seen.add(pageKey);
        for (const value of data.items) {
          const entry = object(value);
          const bazaar = object(object(entry.extensions).bazaar);
          const input = object(object(bazaar.info).input);
          for (const terms of Array.isArray(entry.accepts) ? entry.accepts : []) {
            offers.push({ resource: entry.resource, method: input.method, description: entry.description,
              operator: entry.serviceName, terms, mimeType: entry.mimeType, reportedAt: entry.lastUpdated });
          }
        }
        offset += data.items.length;
      }
      return { offers, complete: offset >= total };
    },
  };
}

// Spread publishes these exact GET routes in its UCP profile.
const spreadGetPaths = new Set(["/signal/divergence", "/signal/regime", "/brief"]);

function operatorManifest(name: string, url: string): CatalogSource {
  return {
    name, url, evidence: "operator-manifest",
    async read() {
      const reply = await fetch(url, { headers: { Accept: "application/json" }, redirect: "error",
        cache: "no-store", signal: AbortSignal.timeout(4000) });
      if (!reply.ok) throw Error("Operator manifest unavailable");
      const manifest = object(await boundedJson(reply));
      if (!Array.isArray(manifest.services)) throw Error("Invalid operator manifest");
      const trustedOrigin = new URL(url).origin;
      const offers: SourceOffer[] = [];
      for (const value of manifest.services) {
        const service = object(value);
        if (service.name !== "x402" || typeof service.endpoint !== "string" ||
            URL.parse(service.endpoint)?.origin !== trustedOrigin) continue;
        const resourcePath = new URL(service.endpoint);
        const knownGet = trustedOrigin === "https://spread-agent.vercel.app" &&
          spreadGetPaths.has(resourcePath.pathname) && !resourcePath.search && !resourcePath.hash;
        offers.push({ resource: service.endpoint, method: knownGet ? "GET" : service.method, operator: manifest.name,
          requestExample: knownGet ? { method: "GET" } : undefined,
          description: service.description ?? manifest.description, reportedAt: service.lastUpdated, terms: { ...service, asset: service.asset === "HBAR" ? "0.0.0" : service.asset } });
      }
      return { offers, complete: true };
    },
  };
}

function rhizoChallenge(path: string, label: string, description: string, example: object): CatalogSource {
  const url = "https://api.rhizo.reza.dev/v1/" + path;
  const method = "POST";
  return {
    name: "Rhizo " + label + " quote", url, evidence: "live-challenge",
    async read() {
      const reply = await fetch(url, {
        method, headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(example),
        redirect: "error", cache: "no-store", signal: AbortSignal.timeout(4500),
      });
      const header = reply.headers.get("payment-required");
      await reply.body?.cancel();
      if (reply.status !== 402 || !header || header.length > 32768 || !/^[A-Za-z0-9+/]+={0,2}$/.test(header)) {
        throw Error("Missing unsigned x402 challenge");
      }
      const challenge = object(JSON.parse(Buffer.from(header, "base64").toString("utf8")));
      const resource = object(challenge.resource);
      if (challenge.x402Version !== 2 || resource.url !== url || !Array.isArray(challenge.accepts)) throw Error("Invalid x402 challenge");
      const checkedAt = new Date().toISOString();
      return {
        offers: challenge.accepts.filter(terms => object(terms).scheme === "exact")
          .map(terms => ({ resource: url, method, operator: "Rhizo",
            description,
            checkedAt, mimeType: resource.mimeType, terms, requestExample: { method, body: JSON.stringify(example) } })),
        complete: true,
      };
    },
  };
}

export function catalogSources(network: CapabilityNetwork) {
  const [blocky, amnt] = hosts[network];
  const feeds = [
    catalogFeed("Blocky402", blocky + "/discovery/resources", network),
    catalogFeed("AMNT Bazaar", amnt + "/discovery/resources", network),
    rhizoChallenge("chat/completions", "chat", "OpenAI-compatible LLM inference and chat completion", {
      model: "nvidia/nemotron-3-super-120b", messages: [{ role: "user", content: "Say hello." }], max_tokens: 16,
    }),
  ];
  if (network === paymentNetwork) {
    feeds.push(operatorManifest("Spread operator manifest", "https://spread-agent.vercel.app/.well-known/agent-registration.json"));
  } else {
    feeds.push(
      rhizoChallenge("images/generations", "image", "Image generation with Alibaba Z-Image Turbo", {
        model: "alibaba/z-image-turbo", prompt: "A simple blue circle on a white background", n: 1,
      }),
      rhizoChallenge("audio/speech", "speech", "Text-to-speech synthesis with ElevenLabs Flash", {
        model: "elevenlabs/flash-v2.5", input: "Hello world.", voice: "sarah", response_format: "mp3",
      }),
    );
  }
  return feeds;
}
