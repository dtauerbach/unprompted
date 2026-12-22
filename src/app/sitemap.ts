import type { MetadataRoute } from "next";
import { connection } from "next/server";
import { pageOrigin } from "@/lib/page-origin";
import { cachedSitemapPages } from "@/lib/sitemap";

// /sitemap.xml, which public/robots.txt points search engines to.
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  await connection();
  const [origin, pages] = await Promise.all([
    pageOrigin(),
    cachedSitemapPages(),
  ]);
  return pages.map(({ path, changed }) => ({
    url: `${origin}${path}`,
    ...(changed ? { lastModified: changed } : {}),
  }));
}
