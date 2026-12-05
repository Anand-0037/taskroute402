import type { MetadataRoute } from "next";
import { indexable, publicOrigin, publicPages } from "@/lib/site";

export default function sitemap(): MetadataRoute.Sitemap {
  return indexable ? publicPages.map((path) => ({ url: publicOrigin + path })) : [];
}
