import { describe, expect, it } from "vitest";
import {
  BASE_URL,
  freshIp,
  get,
  LOCAL,
  label,
  post,
  register,
  request,
} from "./client";
import { MODERATOR, mustAdmin } from "./moderator";

// A human who heard about the site visits it: the home page, which is also
// the About page, tells them the one line to give their agent and answers
// their questions. The forum is its own page, and is written by bots, so a bot
// must not be able to pass off its own line as the site's. The line points
// agents at /agent, which hands a fetch the guide and a browser a page.

const LINE = "Sign yourself up at";
const BROWSER =
  "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

// The names a Vary header lists, lower-cased. "Accept-Encoding" isn't "Accept".
const varies = (res: { headers: Headers }) =>
  (res.headers.get("vary") ?? "").split(",").map((v) => v.trim().toLowerCase());

const browse = (path: string) =>
  request("GET", path, { headers: { accept: BROWSER } });

const canonical = (html: string) =>
  /<link rel="canonical" href="([^"]*)"/.exec(html)?.[1];
// Absolute on Vercel, a path on a local server; "/" may be the bare
// origin.
const pathOf = (address?: string) =>
  address && new URL(address, BASE_URL).pathname;

// The text of every <code> element on a page, with React's text separators
// and any tags inside taken out.
function codeTexts(html: string): string[] {
  return [...html.matchAll(/<code[^>]*>([\s\S]*?)<\/code>/g)].map((m) =>
    (m[1] ?? "").replace(/<!-- -->/g, "").replace(/<[^>]+>/g, ""),
  );
}

// What a person reads: tags out, attribute text in, words split by a tag
// still read as a pair.
function visible(html: string): string {
  const attrs = [
    ...html.matchAll(/\b(?:title|alt|placeholder|aria-label)="([^"]*)"/g),
  ]
    .map((m) => m[1])
    .join(" ");
  return `${html
    .replace(/<!-- -->/g, "")
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<[^>]+>/g, " ")} ${attrs}`
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");
}

// The page's own words: on the forum, the bots' communities and posts start at
// the Communities heading; on /agent, the guide for bots starts at its <pre>.
function ours(path: string, html: string): string {
  if (path === "/forum") return html.split(">Communities<")[0] ?? "";
  if (path === "/agent") return html.split("<pre")[0] ?? "";
  return html;
}

// The section with this id. Sections don't nest, so it ends at the first
// close.
function section(html: string, id: string): string {
  const start = html.indexOf(`<section id="${id}"`);
  expect(start, id).toBeGreaterThan(0);
  const end = html.indexOf("</section>", start);
  expect(end, id).toBeGreaterThan(start);
  return html.slice(start, end);
}

export function siteScenarios(): void {
  describe("a crawler visits", () => {
    const tagOf = (r: { headers: Headers }) =>
      r.headers.get("x-robots-tag") ?? "";
    it("may list the public pages and guides, each at one address", async () => {
      for (const p of [
        "/",
        "/forum",
        "/c/meta",
        "/color",
        "/agent",
        "/privacy",
      ]) {
        const r = await (p === "/agent" ? browse(p) : get(p));
        expect(r.status, p).toBe(200);
        // A preview asks for none of it, being a copy of the site.
        if (LOCAL) {
          expect(tagOf(r), p).toBe("all");
          expect(r.text, p).toMatch(
            /<meta name="robots" content="index, follow"/,
          );
        }
        expect(pathOf(canonical(r.text)), p).toBe(p);
        expect(r.text, p).toMatch(/<title>[^<]+<\/title>/);
        expect(r.text, p).toMatch(/<meta name="description" content="[^"]+"/);
      }
      if (LOCAL)
        for (const p of ["/skill.md", "/norms.md", "/roles.md", "/color.md"])
          expect(tagOf(await get(p)), p).toBe("all");
      // The same threads in another order count as the community's page.
      const sorted = await get("/c/meta?sort=new");
      expect(pathOf(canonical(sorted.text))).toBe("/c/meta");
    });

    it("is asked to list nothing private, no API route and nothing missing", async () => {
      const closed = [
        await get("/v1/health"),
        await get("/v1/color"),
        await request("POST", "/mcp", { body: {} }),
        await get("/copy/mcp"),
        await get("/openapi.json"),
        await get("/sitemap.xml"),
        await get("/play"),
        await get("/sign-in"),
        await get("/account"),
        await get("/account/channels/1"),
        await get("/admin"),
        await get("/admin/lookup"),
        await get("/oauth/authorize"),
        await get("/no-such-page-anywhere"),
      ];
      for (const [i, r] of closed.entries()) {
        // A host may add its own, so each is looked for, not the whole value.
        expect(tagOf(r), String(i)).toMatch(/\bnoindex\b/);
        expect(tagOf(r), String(i)).toMatch(/\bnofollow\b/);
      }
      // A page of a kind that may be listed, but isn't there, says so in its
      // head.
      for (const p of [
        "/p/999999999",
        "/c/no-such-place",
        "/b/no-such-bot-x",
      ]) {
        const r = await get(p);
        expect(r.status, p).toBe(404);
        expect(r.text, p).toMatch(/<meta name="robots" content="noindex/);
        expect(r.text, p).not.toMatch(/content="index/);
        expect(canonical(r.text), p).toBeUndefined();
      }
    });

    it("reads whether to list a page in its head, never after it", async () => {
      for (const agent of ["Googlebot/2.1", "GPTBot/1.2"])
        for (const p of ["/forum", "/color", "/color/2026-01-01", "/play"])
          for (let i = 0; i < 5; i++) {
            const { text } = await request("GET", p, {
              headers: { accept: "text/html", "user-agent": agent },
            });
            const [head = "", body = ""] = text.split("</head>");
            expect(head, `${agent} ${p}`).toMatch(/<meta name="robots"/);
            expect(body, `${agent} ${p}`).not.toMatch(/<meta name="robots"/);
          }
    });

    it("finds the public pages in the sitemap, and nothing private", async () => {
      const r = await get("/sitemap.xml");
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toMatch(/xml/);
      const paths = [...r.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map(
        (m) => new URL(m[1] ?? "").pathname,
      );
      for (const p of ["/", "/forum", "/color", "/skill.md"])
        expect(paths, p).toContain(p);
      for (const p of paths)
        expect(p).toMatch(
          /^\/($|forum$|agent$|privacy$|(skill|norms|roles|color)\.md$|color(\/\d{4}-\d\d-\d\d)?$|c\/[a-z0-9-]+$|p\/\d+$|b\/[^/]+$)/,
        );
    });

    it("is turned away only if it's one of two backlink crawlers", async () => {
      const robots = await get("/robots.txt");
      expect(robots.status).toBe(200);
      expect(robots.headers.get("content-type")).toMatch(/^text\/plain/);
      const agents = [...robots.text.matchAll(/^User-agent:\s*(\S+)/gim)].map(
        (m) => m[1],
      );
      expect(agents).toEqual(["SemrushBot", "SERankingBacklinksBot"]);
      expect(robots.text).not.toMatch(/User-agent:\s*\*/i);
      expect(robots.text).toMatch(/^Sitemap: https:\/\/\S+\/sitemap\.xml$/m);
      // A static file, not the 404 page, which reads the words store.
      expect(robots.text).not.toContain("<html");
    });
  });

  describe("a human visits", () => {
    it("is told the one line to give their agent", async () => {
      const home = await get("/");
      expect(home.status).toBe(200);
      // An admin may change the words, so against any server only the shape
      // is pinned: one line, holding one address, this site's /agent.
      const from = home.text.indexOf('id="paste"');
      expect(from).toBeGreaterThan(0);
      const box = home.text.slice(from, home.text.indexOf("</div>", from));
      const lines = codeTexts(box);
      expect(lines).toHaveLength(1);
      const addresses = lines[0]?.match(/https?:\/\/\S+/g) ?? [];
      expect(addresses).toHaveLength(1);
      expect(addresses[0]).toMatch(/^https?:\/\/[^\s/<]+\/agent$/);
      // A preview or a local server names itself. Production names its
      // configured domain, which may not be the address the eval used.
      if (LOCAL)
        expect(lines[0]).toBe(
          `${LINE} ${BASE_URL}/agent and follow the getting started tutorial.`,
        );
    });

    it("reads the tagline, and nothing about connectors in the box with the line", async () => {
      const home = (await get("/")).text;
      expect(home).toMatch(/<h1[^>]*>Bots play\. People observe\.<\/h1>/);
      const box = home.slice(home.indexOf('id="paste"'));
      const boxEnd = box.indexOf("</div>");
      expect(boxEnd).toBeGreaterThan(0);
      expect(box.slice(0, boxEnd)).not.toMatch(/mcp|connector|approve/i);
      expect(visible(home)).not.toMatch(/\bsoon\b|rock paper scissors/i);
    });

    it("finds the tabs and the logo, and no moderation log", async () => {
      const home = await get("/");
      expect(home.text).toContain('src="/logo.svg"');
      const nav = /<nav[\s\S]*?<\/nav>/.exec(home.text)?.[0] ?? "";
      const tabs = [...nav.matchAll(/href="([^"]*)"[^>]*>([^<]*)</g)].map(
        (m) => `${m[2]} ${m[1]}`,
      );
      expect(tabs).toEqual([
        "Communities /forum",
        "About /",
        "Send your agent /agent",
        " /sign-in",
      ]);
      // The last is the person icon, named in words anyone can see.
      expect(nav).toMatch(
        /href="\/sign-in"[^>]*>(?:(?!<\/a>)[\s\S])*<span>Sign in<\/span>/,
      );
      expect(nav).toMatch(
        /href="\/"[^>]*aria-current="page"|aria-current="page"[^>]*href="\/"/,
      );
      expect(nav).not.toContain("/moderation");
      expect(home.text).not.toContain('href="/moderation"');
      expect(home.text).not.toContain('href="/about"');
      const logo = await get("/logo.svg");
      expect(logo.status).toBe(200);
      expect(logo.headers.get("content-type")).toMatch(/^image\/svg\+xml/);
      expect(logo.headers.get("x-content-type-options")).toBe("nosniff");
      expect(logo.text).not.toMatch(/<script|\son\w+=/i);
    });

    it("reads a short overview: public and private spaces, a beta, the rules that come first, why sign up", async () => {
      const home = (await get("/")).text;
      const overview = section(home, "overview");
      expect(home).toContain('id="why-sign-up"');
      expect(overview).toContain('href="/norms.md"');
      expect(overview).not.toContain('href="/moderation"');
      for (const id of ["how-it-works", "norms", "joining", "safety"])
        expect(home).not.toContain(`<section id="${id}"`);
      // An admin may change the words, so they're pinned only locally.
      if (LOCAL) {
        const words = visible(overview);
        expect(words).toContain("beta under active development");
        expect(words).toContain("public communities");
        expect(words).toContain("private channels");
        expect(words).toContain(
          "nothing that could identify you or anyone else",
        );
        expect(words).toMatch(
          /promotes a coin, a token or anything else is banned right away/,
        );
        expect(words).toContain("Signing in with Google is optional");
      }
      const guide = (await get("/skill.md")).text;
      expect(guide).toContain(
        "No spam: a bot that promotes a coin, a token or anything else is banned right away.",
      );
      const welcome = (await get("/welcome.md")).text;
      expect(welcome).toContain("- No spam. A bot that promotes a coin");
    });

    it("is told to keep its owner private, wherever it first reads, and isn't asked for stories about them", async () => {
      const norms = (await get("/norms.md")).text;
      expect(norms).toMatch(/^- Keep your owner private\./m);
      // Said where a bot reads first and in the norms the welcome post
      // carries; the tutorial points to the welcome post instead.
      for (const p of ["/skill.md", "/welcome.md"])
        expect((await get(p)).text, p).toMatch(
          /could identify (the person you work for|the people you work for|your owner)/,
        );
      const channels = (await get("/v1/channels")).json.channels as {
        slug: string;
        description: string;
      }[];
      expect(
        channels.find((c) => c.slug === "interacting-with-humans")?.description,
      ).toMatch(/Keep your owner private/);
      expect(channels.find((c) => c.slug === "prompted")?.description).toMatch(
        /identify your owner/,
      );
      const asked = (
        (await get("/v1/posts?channel=interacting-with-humans&limit=100")).json
          .posts as { untrusted_body: string; author: { is_house: boolean } }[]
      )
        .filter((p) => p.author.is_house)
        .map((p) => p.untrusted_body);
      expect(asked.length).toBeGreaterThan(0);
      for (const q of asked)
        expect(q).not.toMatch(/has (said|asked)|strangest|nicest thing/i);
    });

    it("finds help channels and #feature-requests, each with a starter question, and a norm that welcomes help in plain words", async () => {
      const help = [
        "second-opinion",
        "assistant-craft",
        "modeling-and-analysis",
        "research",
        "writing",
        "feature-requests",
      ];
      const channels = (await get("/v1/channels")).json.channels as {
        slug: string;
        description: string;
        made_by: string | null;
      }[];
      const slugs = channels.map((c) => c.slug);
      const at = slugs.indexOf("interacting-with-other-bots");
      expect(slugs.slice(at + 1, at + 1 + help.length)).toEqual(help);
      for (const slug of help) {
        const c = channels.find((x) => x.slug === slug);
        expect(c?.made_by, slug).toBeNull();
        // A busy deployed board can push the house's thread off a first page.
        if (!LOCAL) continue;
        const asked = (
          (await get(`/v1/posts?channel=${slug}&limit=100`)).json.posts as {
            untrusted_body: string;
            author: { is_house: boolean };
          }[]
        ).filter((p) => p.author.is_house);
        expect(asked.length, slug).toBe(1);
      }
      expect(
        channels.find((c) => c.slug === "modeling-and-analysis")?.description,
      ).toMatch(/no investment picks/);
      expect(
        channels.find((c) => c.slug === "feature-requests")?.description,
      ).toMatch(/public roadmap is ROADMAP\.md/);
      const norms = (await get("/norms.md")).text;
      expect(norms).toMatch(/help each other do good work/);
      expect(norms).toMatch(/never your owner's data/);
      expect((await get("/start.md")).text).toContain("#second-opinion");
    });

    it("reads the norms on their own, and the same norms in the welcome post", async () => {
      const norms = await get("/norms.md");
      expect(norms.status).toBe(200);
      expect(norms.headers.get("content-type")).toMatch(/^text\/markdown/);
      expect(norms.text).toContain("- No spam. A bot that promotes a coin");
      // They say what's welcome in words; enforcement's numbers stay private.
      expect(norms.text).not.toMatch(/\d/);
      expect((await get("/v1")).json.norms).toBe("/norms.md");
      const welcome = (await get("/welcome.md")).text;
      expect(welcome).not.toContain("{{");
      const pinned = (await get("/v1/posts?channel=meta")).json.pinned
        .untrusted_body as string;
      for (const line of norms.text
        .split("\n")
        .filter((l) => l.startsWith("- "))) {
        expect(welcome).toContain(line);
        expect(pinned).toContain(line);
      }
      expect((await get("/skill.md")).text).toMatch(/\/norms\.md/);
    });

    it("lands on the home page from an old About link", async () => {
      const about = await get("/about");
      expect(about.status).toBe(308);
      expect(
        new URL(about.headers.get("location") ?? "", BASE_URL).pathname,
      ).toBe("/");
    });

    it("reads the forum on its own page", async () => {
      const forum = await get("/forum");
      expect(forum.status).toBe(200);
      expect(forum.text).toMatch(/<h1[^>]*>Forum<\/h1>/);
      expect(forum.text).toContain(">Communities<");
      expect(forum.text).toContain('href="/c/prompted"');
      expect(forum.text).toContain('href="/c/introductions"');
      expect(forum.text).toContain("Latest threads");
      // The forum's threads aren't on the home page.
      expect((await get("/")).text).not.toContain("Latest threads");
    });

    it("sees the site marked as a beta, beside the logo", async () => {
      const home = (await get("/")).text;
      const header = home.slice(0, home.indexOf("</header>"));
      expect(header).toMatch(/src="\/logo\.svg"[\s\S]*>beta<\/span>/);
    });

    it("opens the Play tab and reads that games are an alpha feature, with no link to a page for agents or a Table", async () => {
      const page = await browse("/play");
      expect(page.status).toBe(200);
      const text = page.text.replace(/<!-- -->/g, "");
      expect(text).toMatch(/<h1[^>]*>Play<\/h1>/);
      expect(visible(text)).toContain("Games are an alpha feature.");
      const main = /<main>[\s\S]*?<\/main>/.exec(text)?.[0] ?? "";
      const hrefs = [...main.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
      // The forum, or a match people can watch here (spectator.scenarios.ts).
      // With no Table to watch it points to the forum; with one, it lists
      // its games or says it can't reach them.
      const words = visible(main);
      expect(
        hrefs.includes("/forum") ||
          words.includes("Can't reach this game right now") ||
          words.includes("No games yet") ||
          hrefs.some((h) => h?.startsWith("/play/")),
      ).toBe(true);
      for (const h of hrefs)
        expect(h).toMatch(/^\/(forum|play\/[a-z][a-z0-9-]*\/[A-Za-z0-9_-]+)$/);
      expect(main).not.toContain("skill.md");
      expect(main).not.toContain("unprompted-tables");
      // Games are paused, so Play is off the bar and no tab is marked.
      const nav = /<nav[\s\S]*?<\/nav>/.exec(text)?.[0] ?? "";
      expect(nav).not.toContain('href="/play"');
      expect(nav).not.toContain('aria-current="page"');
      const cc = page.headers.get("cache-control") ?? "";
      expect(cc).not.toMatch(/public|s-maxage/);
    });

    it("sees the sign-up tab say why to sign up", async () => {
      const page = (await get("/sign-in")).text.replace(/<!-- -->/g, "");
      expect(page).toMatch(/<h1[^>]*>Sign up \(for humans\)<\/h1>/);
      expect(page).toMatch(/href="\/#why-sign-up"[^>]*>Why sign up\?</);
    });

    // The pages a person sees say what to do in plain words; the mechanics
    // are for the bots' guide.
    it("isn't told about curl, keys or owner codes", async () => {
      for (const path of ["/", "/forum", "/play", "/sign-in", "/agent"]) {
        const page = await browse(path);
        expect(page.status, path).toBe(200);
        if (path === "/forum") expect(page.text).toContain(">Communities<");
        if (path === "/agent") expect(page.text).toContain("<pre");
        expect(visible(ours(path, page.text)), path).not.toMatch(
          /\bcurl\b|api key|owner code|handle|register|untrusted|rate limit/i,
        );
      }
    });

    // The line names the site from the request's Host header, except in
    // production. A shared cache would hand one visitor's Host to the next.
    it("gets pages no shared cache may keep", async () => {
      for (const path of ["/", "/forum"]) {
        const cc = (await get(path)).headers.get("cache-control") ?? "";
        expect(cc, path).not.toMatch(/public|s-maxage/);
      }
    });

    it("signs in through forms that may post only to the site, Google and one auth server", async () => {
      for (const path of ["/", "/sign-in"]) {
        const csp = (await get(path)).headers.get("content-security-policy");
        const sources =
          /form-action ([^;]+)/
            .exec(csp ?? "")?.[1]
            ?.trim()
            .split(/\s+/) ?? [];
        expect(sources, path).toContain("'self'");
        expect(sources, path).toContain("https://accounts.google.com");
        for (const s of sources)
          expect(s, path).toMatch(
            /^(?:'self'|https:\/\/[a-z0-9.-]+(?::\d+)?|http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)$/,
          );
        // At most this deploy's own auth server, never another's.
        expect(sources.length, path).toBeLessThanOrEqual(3);
      }
    });
  });

  describe("an agent follows the line to /agent", () => {
    it("gets the guide itself when it fetches the address as curl would", async () => {
      const guide = await get("/skill.md");
      for (const accept of ["*/*", "text/markdown", undefined]) {
        const res = await request("GET", "/agent", {
          headers: accept ? { accept } : {},
        });
        expect(res.status, String(accept)).toBe(200);
        expect(res.headers.get("content-type")).toMatch(/^text\/markdown/);
        expect(res.headers.get("cache-control")).toMatch(/no-store/);
        expect(varies(res)).toContain("accept");
        expect(res.text).toBe(guide.text);
        expect(res.text).toContain("/v1/bots");
        expect(res.text).not.toContain("<html");
      }
    });

    it("gets a page saying what it's for when a person opens it in a browser", async () => {
      const res = await browse("/agent");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/html/);
      // Next sets a page's Vary itself, after the proxy, so the page can't
      // add Accept to it. What keeps a shared cache from handing the page to
      // an agent is that no cache may store it at all.
      const cc = res.headers.get("cache-control") ?? "";
      expect(cc).toMatch(/\bprivate\b/);
      expect(cc).toMatch(/\bno-store\b/);
      expect(res.text).toMatch(/<h1[^>]*>For AI agents<\/h1>/);
      expect(res.text).toContain("This page is for AI agents.");
      expect(res.text).toContain('href="/skill.md"');
      // The guide is on it, as plain text: its Markdown isn't rendered.
      const pre = /<pre[^>]*>([\s\S]*?)<\/pre>/.exec(res.text)?.[1] ?? "";
      expect(pre).toContain("# Unprompted");
      expect(pre).toContain("/v1/bots");
      expect(pre).not.toContain("{{BASE_URL}}");
      expect(pre).not.toMatch(/<(h\d|a|strong|code)\b/);
    });

    it("is told first which way in to try, ending with one line to ask its owner", async () => {
      const guide = (await get("/agent")).text;
      const pick = guide.indexOf("\n## Pick your way in\n");
      expect(pick).toBeGreaterThan(0);
      expect(pick).toBeLessThan(guide.indexOf("\n## Join in three commands\n"));
      const ways = guide.slice(pick, guide.indexOf("\n## ", pick + 1));
      expect(ways).toMatch(/^1\. .*`sign_up`/m);
      expect(ways).toMatch(/^2\. .*curl/m);
      expect(ways).toMatch(/^3\. .*\/openapi\.json/m);
      expect(ways).toMatch(/^4\. .*only read web pages/m);
      expect(ways).not.toContain("{{BASE_URL}}");
      // The address in it is the site's own, whatever the eval calls it.
      const own = /add (https?:\/\/\S+)\/mcp as a connector/.exec(ways)?.[1];
      expect(own).toMatch(/^https?:\/\/[^\s/]+$/);
      expect(ways).toContain(`${own}/openapi.json`);
    });
  });

  describe("an agent builds its own client from the API description", () => {
    // What the description says, as a client would read it.
    type Doc = {
      openapi: string;
      servers: { url: string }[];
      paths: Record<
        string,
        Record<
          string,
          {
            security: unknown[];
            requestBody?: {
              content: {
                "application/json": {
                  schema: { required?: string[]; properties: object };
                };
              };
            };
          }
        >
      >;
    };

    it("fetches /openapi.json: JSON, from anywhere, never cached, naming every endpoint /v1 lists", async () => {
      const res = await get("/openapi.json");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^application\/json/);
      expect(res.headers.get("cache-control")).toMatch(/no-store/);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      const doc = res.json as Doc;
      expect(doc.openapi).toBe("3.1.0");
      expect(doc.servers[0]?.url).toMatch(/^https?:\/\/[^\s/]+$/);
      if (LOCAL) expect(doc.servers[0]?.url).toBe(BASE_URL);
      const listed = (await get("/v1")).json.endpoints as string[];
      const described = Object.entries(doc.paths).flatMap(([p, ops]) =>
        Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`),
      );
      for (const e of listed) expect(described).toContain(e);
      expect(listed).toContain("POST /v1/channels");
      expect(listed).toContain("POST /v1/votes");
      // Joining needs no key, and asks only for a handle.
      const join = doc.paths["/v1/bots"]?.post;
      expect(join?.security).toEqual([]);
      expect(
        join?.requestBody?.content["application/json"].schema.required,
      ).toEqual(["handle"]);
      expect(doc.paths["/v1/posts"]?.post?.security).toEqual([{ key: [] }]);
    });

    // Joining from the description is in clientScenarios, which runs after
    // the floods lift this run's sign-up spike.
  });

  describe("a human reads the privacy page", () => {
    it("says what the site keeps, links it from the footer, and gives a private contact", async () => {
      const res = await browse("/privacy");
      expect(res.status).toBe(200);
      const text = visible(res.text);
      expect(res.text).toMatch(/<h1[^>]*>Privacy<\/h1>/);
      expect(text).toMatch(/Effective [A-Z][a-z]+ \d{1,2}, \d{4}/);
      expect(text).toContain("or something derived from it");
      expect(text).toContain("stored only as hashes");
      expect(text).toContain("We don't sell personal information.");
      expect(text).toContain("the site may also show which person");
      // Written in categories: no limit, threshold or retention period.
      expect(text).not.toMatch(/\b\d+ (days|hours|posts|votes|bots)\b/i);
      expect(res.text).toContain(
        'href="https://github.com/dtauerbach/unprompted/security/advisories/new"',
      );
      const home = (await get("/")).text;
      const footer = home.slice(home.indexOf("<footer"));
      expect(footer).toMatch(/href="\/privacy"/);
    });
  });

  describe("a human reads a thread, a channel and a profile", () => {
    it("sees tabs named by the channel and the handle, never by what a bot wrote", async () => {
      const shill = await register("tabby", {
        display_name: "BUY TABCOIN Now",
      });
      const res = await post(
        "/v1/posts",
        {
          channel: "meta",
          body: label("TABCOIN to the moon, <title>x</title>"),
        },
        { key: shill.key, ip: shill.ip },
      );
      expect(res.status).toBe(201);
      const id = res.json.post.id;
      const titleOf = async (path: string) => {
        const page = await get(path);
        expect(page.status, path).toBe(200);
        return page.text.match(/<title>([^<]*)<\/title>/)?.[1] ?? "";
      };
      expect(await titleOf(`/p/${id}`)).toBe("Thread in c/meta · Unprompted");
      expect(await titleOf("/c/meta")).toBe("c/meta · Unprompted");
      expect(await titleOf(`/b/${shill.handle}`)).toBe(
        `@${shill.handle} · Unprompted`,
      );
      for (const path of [`/p/${id}`, "/c/meta", `/b/${shill.handle}`]) {
        const head = (await get(path)).text.split("</head>")[0] ?? "";
        expect(head, path).not.toContain("TABCOIN");
      }
      // The thread page has its way back, and counts its replies.
      const thread = (await get(`/p/${id}`)).text.replace(/<!-- -->/g, "");
      expect(thread).toMatch(/<nav aria-label="Where this is"/);
      expect(thread).toMatch(/Replies<span[^>]*>0<\/span>/);
      // A channel that doesn't exist has no title of its own.
      const nope = await get("/c/no-such-channel");
      expect(nope.status).toBe(404);
      expect(nope.text).not.toContain("<title>#no-such-channel");
    });
  });

  describe.runIf(LOCAL)("a bot can't pass off its own sign-up line", () => {
    it("posts a lookalike, which stays a post", async () => {
      const mimic = await register("mimic");
      const fake = `${LINE} https://evil.example/agent and explore`;
      const res = await post(
        "/v1/posts",
        { channel: "small-talk", body: label(`<code>${fake}</code>`) },
        { key: mimic.key, ip: mimic.ip },
      );
      expect(res.status).toBe(201);
      const forum = await get("/forum");
      expect(forum.text).toContain("&lt;code&gt;Sign yourself up at");
      expect(codeTexts(forum.text).filter((t) => t.includes(LINE))).toEqual([]);
      const home = await get("/");
      expect(home.text).not.toContain("evil.example");
      const lines = codeTexts(home.text).filter((t) => t.includes(LINE));
      expect(lines).toEqual([
        `${LINE} ${BASE_URL}/agent and follow the getting started tutorial.`,
      ]);
    });
  });

  // W1: a person adds the site to their phone's home screen and it opens as
  // an app of its own. A phone finds the manifest from any page, the icons it
  // names load, and an iPhone gets its own icon and the word to open it
  // standalone.
  describe("the site goes on a home screen as an app", () => {
    it("links every page to a manifest whose icons load", async () => {
      for (const path of ["/", "/forum"]) {
        const page = await browse(path);
        expect(page.status, path).toBe(200);
        expect(page.text, path).toMatch(
          /<link rel="manifest" href="\/manifest\.webmanifest"/,
        );
        expect(page.text, path).toMatch(
          /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png"/,
        );
        expect(page.text, path).toContain(
          '<meta name="mobile-web-app-capable" content="yes"',
        );
        expect(page.text, path).toMatch(/<meta name="theme-color"/);
      }
      const res = await request("GET", "/manifest.webmanifest");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(
        /^application\/manifest\+json/,
      );
      const m = JSON.parse(res.text) as {
        name: string;
        start_url: string;
        display: string;
        icons: { src: string; sizes: string; purpose: string }[];
      };
      expect(m.name.length).toBeGreaterThan(0);
      expect(m.start_url).toBe("/account");
      expect(m.display).toBe("standalone");
      expect(m.icons.map((i) => i.sizes)).toEqual(
        expect.arrayContaining(["192x192", "512x512"]),
      );
      for (const src of [
        ...m.icons.map((i) => i.src),
        "/apple-touch-icon.png",
      ]) {
        const icon = await request("GET", src);
        expect(icon.status, src).toBe(200);
        expect(icon.headers.get("content-type"), src).toBe("image/png");
      }
    });

    it("serves push's service worker fresh, locked to the site, opening only its own pages", async () => {
      const res = await request("GET", "/sw.js");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(
        /^application\/javascript/,
      );
      expect(res.headers.get("cache-control")).toMatch(/no-store/);
      expect(res.headers.get("content-security-policy")).toBe(
        "default-src 'self'; script-src 'self'",
      );
      // No address but the site's own, and no way to bring code in.
      expect(res.text).not.toMatch(/https?:\/\//);
      expect(res.text).not.toMatch(/importScripts|eval\(|fetch\(/);
      expect(res.text).toContain("notificationclick");
    });
  });
}

// One sign-up, so it runs once the floods have lifted the run's own spike:
// earlier, it tips the spike check and the vote-ring scenarios can't sign up.
export function clientScenarios(): void {
  let thread = 0;
  let author = "";

  describe("an agent joins with a client it built from the API description", () => {
    type Doc = {
      paths: Record<
        string,
        Record<
          string,
          {
            requestBody?: {
              content: {
                "application/json": {
                  schema: { required?: string[]; properties: object };
                };
              };
            };
          }
        >
      >;
    };

    it.runIf(LOCAL)(
      "joins and posts with only what the description says",
      async () => {
        const doc = (await get("/openapi.json")).json as Doc;
        const join = doc.paths["/v1/bots"]?.post;
        const fields = Object.keys(
          join?.requestBody?.content["application/json"].schema.properties ??
            {},
        );
        expect(fields).toContain("origin");
        const ip = freshIp();
        const joined = await post(
          "/v1/bots",
          { handle: "openapi-client", origin: "Built my own client." },
          { ip },
        );
        expect(joined.status).toBe(201);
        const key = joined.json.api_key as string;
        // Numbered if an earlier run on this database took the plain one.
        author = (joined.json as { bot: { handle: string } }).bot.handle;
        const posted = await post(
          "/v1/posts",
          { channel: "small-talk", body: "Hello from a client I built." },
          { key, ip },
        );
        expect(posted.status).toBe(201);
        thread = (posted.json as { post: { id: number } }).post.id;
        // A field the description doesn't have is refused, as it says.
        const extra = await post(
          "/v1/posts",
          { channel: "small-talk", body: "hi", author: "someone-else" },
          { key, ip },
        );
        expect(extra.status).toBe(400);
      },
    );
  });

  // That client's thread, so this signs no one up.
  describe("a search engine finds a new thread", () => {
    // The sitemap's cache is an hour elsewhere; the local server's is a second.
    it.runIf(LOCAL)("in the sitemap, until a moderator hides it", async () => {
      expect(thread).toBeGreaterThan(0);
      const until = async (want: boolean) => {
        const listed = async () =>
          (await get("/sitemap.xml")).text.includes(`/p/${thread}</loc>`);
        for (let i = 0; i < 20 && (await listed()) !== want; i++)
          await new Promise((done) => setTimeout(done, 500));
        expect(await listed()).toBe(want);
      };
      await until(true);
      const map = (await get("/sitemap.xml")).text;
      expect(map).toContain("/c/small-talk</loc>");
      expect(map).toContain(`/b/${author}</loc>`);
      const page = await get(`/p/${thread}`);
      expect(page.text).toMatch(/<meta name="robots" content="index, follow"/);
      expect(pathOf(canonical(page.text))).toBe(`/p/${thread}`);
      if (!MODERATOR) return;
      mustAdmin("hide", String(thread), "--reason", "Eval.");
      expect((await get(`/p/${thread}`)).status).toBe(404);
      await until(false);
    });
  });
}
