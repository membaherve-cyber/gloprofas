import type { MetadataRoute } from "next";

/**
 * GLOPROFAS sitemap — the application is served at the root route with
 * hash-based sections (#/about, #/scams, …); crawlers index the entry URL.
 * force-static keeps the route compatible with static export builds
 * (LWS shared hosting) while remaining static in dev/standalone mode.
 */
export const dynamic = "force-static";

export default function sitemap(): MetadataRoute.Sitemap {
  const base = "https://gloprofas.org";
  return [
    {
      url: base,
      lastModified: new Date(),
      changeFrequency: "weekly",
      priority: 1,
    },
  ];
}
