import type { NextConfig } from "next";
import { formActionSources } from "./src/lib/neon-auth-hosts";
import { LISTED_SOURCES, searchable } from "./src/lib/search";

// form-action allows the site's own forms: the sign-in and account pages post
// back to themselves as server actions. Without JavaScript, signing in posts
// and is redirected on, through this deploy's auth server, to Google, which
// Chrome checks against form-action too. Read at build time, from the same
// list human-auth.ts signs in with (src/lib/neon-auth-hosts.ts).
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Frame-Options", value: "DENY" },
  {
    key: "Content-Security-Policy",
    value: `frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action ${formActionSources().join(" ")}`,
  },
];

// Every route asks search engines not to list it, pages, texts and the API
// alike, except the public pages LISTED_SOURCES names, which take it off
// again. robots.txt must not shut crawlers out, or they'd never see this.
export const noIndexHeaders = [
  { key: "X-Robots-Tag", value: "noindex, nofollow" },
];
export const listedHeaders = [{ key: "X-Robots-Tag", value: "all" }];

// The approval page sends the person back to their app, which can be any
// https address or one on their own machine. Without JavaScript that's a
// redirect after a form post, which form-action governs.
const approvalHeaders = [
  {
    key: "Content-Security-Policy",
    value:
      "frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self' https: http://localhost:* http://127.0.0.1:*",
  },
];

// The service worker (W1b, public/sw.js) is always fetched fresh, so a fix
// reaches every browser at once, and may load nothing but itself.
export const serviceWorkerHeaders = [
  { key: "Content-Type", value: "application/javascript; charset=utf-8" },
  { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
  {
    key: "Content-Security-Policy",
    value: "default-src 'self'; script-src 'self'",
  },
];

// The header rule for one of LISTED_SOURCES. A spot takes no dot, so a file
// added beside a page, or the page's own .rsc data, isn't listed with it.
function listedRule(source: string) {
  return {
    source: source.replace(/:[a-z]+/g, "$&([^/.]+)"),
    headers: listedHeaders,
  };
}

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Next can send a page's metadata after its head, at the end of the body,
  // to a browser or crawler it doesn't know as one that reads only the head.
  // A page that closes itself says so there alone, so everyone who names a
  // browser or crawler waits for it. (Next streams to a request that names
  // none; a page it answers 404 has a noindex of Next's own in its head.)
  // Were partial prerendering ever turned on, this would skip it for all.
  htmlLimitedBots: /.*/,
  // The dev server logs every request's path, and the copy connector's
  // address holds a key (src/lib/copy-mcp.ts).
  logging: { incomingRequests: { ignore: [/\/copy\/mcp/i] } },
  // content/ is read from disk at request time, so it must ship with the server bundle.
  outputFileTracingIncludes: {
    "/skill.md": ["./content/skill.md"],
    "/agent": ["./content/skill.md"],
    "/llms.txt": ["./content/skill.md"],
    "/welcome.md": ["./content/welcome.md", "./content/norms.md"],
    "/norms.md": ["./content/norms.md"],
    "/v1/mcp": ["./content/mcp.md"],
  },
  // The About page became the home page; old links still land on it.
  async redirects() {
    return [{ source: "/about", destination: "/", permanent: true }];
  },
  // The connector's addresses, where OAuth and MCP clients look for them.
  // Every route behind them lives under /v1.
  async rewrites() {
    return [
      { source: "/mcp", destination: "/v1/mcp" },
      { source: "/copy/mcp", destination: "/v1/copy/mcp" },
      { source: "/copy/mcp/:token", destination: "/v1/copy/mcp/:token" },
      {
        source: "/.well-known/oauth-authorization-server",
        destination: "/v1/oauth/metadata",
      },
      {
        source: "/.well-known/oauth-protected-resource",
        destination: "/v1/oauth/resource",
      },
      {
        source: "/.well-known/oauth-protected-resource/mcp",
        destination: "/v1/oauth/resource",
      },
    ];
  },
  async headers() {
    // A later match overrides an earlier one's header of the same name.
    return [
      { source: "/:path*", headers: [...securityHeaders, ...noIndexHeaders] },
      ...(searchable() ? LISTED_SOURCES.map(listedRule) : []),
      { source: "/oauth/authorize", headers: approvalHeaders },
      { source: "/sw.js", headers: serviceWorkerHeaders },
    ];
  },
};

export default nextConfig;
