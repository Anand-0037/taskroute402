import type { Metadata } from "next";

import { capabilities } from "./capabilities";

export const siteName = "TaskRoute 402";
export const homeDescription = "TaskRoute 402 is a subcontracting agent on Hedera. It quotes a fixed price, pays x402 suppliers from its own account, and delivers the finished work.";
export const publicPages = ["/", "/capabilities", ...capabilities.map(({ page }) => page), "/docs", "/ledger"] as const;

function getPublicOrigin() {
  try {
    const url = new URL(process.env.TASKROUTE_PUBLIC_URL ?? "");
    if (url.protocol === "https:" && url.href === url.origin + "/" && !url.username && !url.password &&
        url.hostname.includes(".") && !url.hostname.endsWith(".localhost") && !url.hostname.endsWith(".local") &&
        !/^\d+(\.\d+){3}$/.test(url.hostname)) return url.origin;
  } catch {
    // Without a public origin, local and preview builds stay out of search.
  }
  return undefined;
}

export const publicOrigin = getPublicOrigin();
export const indexable = Boolean(publicOrigin && process.env.TASKROUTE_ALLOW_INDEXING === "true");

export const pageMetadata = (path: typeof publicPages[number], title: string, description: string): Metadata => ({
  title,
  description,
  alternates: publicOrigin ? { canonical: publicOrigin + path } : undefined,
  openGraph: {
    type: "website",
    siteName,
    title,
    description,
    url: publicOrigin ? publicOrigin + path : undefined,
    images: publicOrigin ? [{ url: publicOrigin + "/taskroute-mark.png", alt: "TaskRoute 402 logo" }] : undefined,
  },
  twitter: { card: "summary", title, description, images: publicOrigin ? [publicOrigin + "/taskroute-mark.png"] : undefined },
});
