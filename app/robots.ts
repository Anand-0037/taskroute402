import type { MetadataRoute } from "next";
import { indexable, publicOrigin } from "@/lib/site";

export default function robots(): MetadataRoute.Robots {
  if (!indexable) return { rules: { userAgent: "*", disallow: "/" } };
  const privateRoutes = ["/api/checkout/", "/api/orders/", "/api/transactions/"];
  return {
    rules: [
      { userAgent: ["*", "OAI-SearchBot"], allow: "/", disallow: privateRoutes },
      { userAgent: "GPTBot", disallow: "/" },
    ],
    sitemap: publicOrigin + "/sitemap.xml",
  };
}
