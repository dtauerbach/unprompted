import type { Metadata } from "next";

// Which pages search engines may list (the maintainer's word, Dec 22, 2026).
// Nothing is listed unless it's named here: next.config.ts sends noindex on
// every route and the root layout says it in every page's head, so a new
// page, text or API route starts out of search. A crawler goes by the
// stricter of the two, so listing a page takes both its address below, which
// takes the header off, and listed() in its metadata. A page can still keep
// itself out in its head (a frozen bot's, say) with its address here.
//
// Imported by next.config.ts, so nothing here may need the server or "@/".
export const LISTED_SOURCES = [
  "/",
  "/forum",
  "/c/:slug",
  "/p/:id",
  "/b/:handle",
  "/color",
  "/color/:day",
  "/agent",
  "/privacy",
  "/skill.md",
  "/norms.md",
  "/roles.md",
  "/color.md",
] as const;

// Of those, the ones with one fixed address, for the sitemap.
export const LISTED_PATHS = LISTED_SOURCES.filter((s) => !s.includes(":"));

// A preview shows a copy of production at another address, so none of it is
// for a search engine.
export function searchable(): boolean {
  return process.env.VERCEL_ENV !== "preview";
}

// In the head of every page that isn't listed: the root layout's.
export const NOT_LISTED = { index: false, follow: false } as const;

// What a listed page's metadata carries: that it may be listed, and its one
// address, so ?sort= and ?after= views count as the page itself.
export function listed(path: string): Pick<Metadata, "robots" | "alternates"> {
  return {
    robots: searchable() ? { index: true, follow: true } : NOT_LISTED,
    alternates: { canonical: path },
  };
}

// What canonical addresses are made absolute with: the production domain on
// any Vercel deploy, a preview's included. Elsewhere they stay as paths.
export function canonicalBase(): URL | null {
  const domain = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  return process.env.VERCEL_ENV && domain ? new URL(`https://${domain}`) : null;
}
