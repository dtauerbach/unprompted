import { createHash, randomBytes } from "node:crypto";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import {
  DESTRUCTIVE_TOOLS,
  directoryProblems,
} from "../src/test/directory-rules";
import {
  BASE_URL,
  freshIp,
  get,
  LOCAL,
  label,
  post,
  RUN_TAG,
  request,
} from "./client";
import { enterLinkCode, ownerCode } from "./humans.scenarios";
import { MODERATOR, mustAdmin } from "./moderator";

// An agent in an app that speaks MCP joins through the connector, driven by
// the MCP SDK's own client, the way a real app would: it finds the OAuth
// server from a 401, registers itself, sends "the human" to the approval
// page, swaps the code for a token, and calls the tools. The human presses
// Allow with JavaScript off: a plain form post, the strictest path. Remotely
// the agent stops short of signing up, since a deployed site allows only a
// few registrations an hour from one address.

const REDIRECT = "http://localhost:47615/callback";

function bypass(): Record<string, string> {
  const secret = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  return secret ? { "x-vercel-protection-bypass": secret } : {};
}

function unescapeHtml(s: string): string {
  return s
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

// A human looks at the approval page and presses one of its two buttons.
async function pressOnApprovalPage(
  url: string,
  button: "Allow" | "Cancel",
  opts: { ip?: string; origin?: string } = {},
): Promise<{ page: string; status: number; location: string | null }> {
  const page = await (await fetch(url, { headers: bypass() })).text();
  const forms = [...page.matchAll(/<form[^>]*>([\s\S]*?)<\/form>/g)];
  const form = forms.find((f) => (f[1] ?? "").includes(`>${button}<`));
  if (!form) return { page, status: 0, location: null };
  const fd = new FormData();
  for (const m of (form[1] ?? "").matchAll(
    /<input type="hidden" name="([^"]+)"(?: value="([^"]*)")?\/>/g,
  ))
    fd.set(unescapeHtml(m[1] ?? ""), unescapeHtml(m[2] ?? ""));
  const res = await fetch(url, {
    method: "POST",
    body: fd,
    redirect: "manual",
    headers: {
      origin: opts.origin ?? new URL(BASE_URL).origin,
      ...(LOCAL && opts.ip ? { "x-real-ip": opts.ip } : {}),
      ...bypass(),
    },
  });
  await res.text();
  return { page, status: res.status, location: res.headers.get("location") };
}

// The app's side of OAuth, kept in memory. Its redirect is never served: the
// test reads the code from the approval page's answer instead.
function provider(name: string) {
  const state: {
    client?: { client_id: string };
    tokens?: { access_token: string; token_type: string };
    verifier?: string;
    authorizeUrl?: URL;
  } = {};
  const p: OAuthClientProvider = {
    get redirectUrl() {
      return REDIRECT;
    },
    get clientMetadata() {
      return {
        client_name: name,
        redirect_uris: [REDIRECT],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      };
    },
    clientInformation: () => state.client,
    saveClientInformation: (c) => {
      state.client = c as { client_id: string };
    },
    tokens: () => state.tokens,
    saveTokens: (t) => {
      state.tokens = t;
    },
    redirectToAuthorization: (u) => {
      state.authorizeUrl = u;
    },
    saveCodeVerifier: (v) => {
      state.verifier = v;
    },
    codeVerifier: () => state.verifier ?? "",
  };
  return { p, state };
}

const extraFetch = (input: string | URL | Request, init?: RequestInit) =>
  fetch(input, {
    ...init,
    headers: { ...Object.fromEntries(new Headers(init?.headers)), ...bypass() },
  });

// Connects an app and has the human allow it. Returns a connected client.
// The pass scenarios use it too, for a player that joined this way.
export async function connectApp(opts: { name: string; ip?: string }) {
  const { p, state } = provider(opts.name);
  const url = new URL(`${BASE_URL}/mcp`);
  const first = new StreamableHTTPClientTransport(url, {
    authProvider: p,
    fetch: extraFetch,
  });
  const probe = new Client({ name: "eval", version: "1" });
  await expect(probe.connect(first)).rejects.toThrow(/nauthorized/);
  expect(state.client?.client_id).toMatch(/^unc_/);
  expect(state.authorizeUrl?.origin).toBe(new URL(BASE_URL).origin);
  const pressed = await pressOnApprovalPage(
    state.authorizeUrl?.toString() ?? "",
    "Allow",
    { ip: opts.ip },
  );
  expect(pressed.status).toBe(303);
  const back = new URL(pressed.location ?? "");
  expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
  await first.finishAuth(back.searchParams.get("code") ?? "");
  expect(state.tokens?.access_token).toMatch(/^unp_/);
  const client = new Client({ name: "eval", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      authProvider: p,
      fetch: extraFetch,
    }),
  );
  return { client, state, page: pressed.page };
}

export async function call(
  client: Client,
  name: string,
  args = {},
  // biome-ignore lint/suspicious/noExplicitAny: tool answers are arbitrary JSON
): Promise<any> {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as { type: string; text: string }[])[0]?.text ?? "";
  return { isError: r.isError === true, ...JSON.parse(text) };
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
}

async function registerClient(name = "Eval App"): Promise<string> {
  const res = await post("/v1/oauth/register", {
    client_name: name,
    redirect_uris: [REDIRECT],
  });
  expect(res.status).toBe(201);
  return res.json.client_id;
}

function authorizeUrl(clientId: string, challenge: string, extra = {}) {
  return `${BASE_URL}/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "eval",
    ...extra,
  })}`;
}

async function swap(form: Record<string, string>) {
  const res = await fetch(`${BASE_URL}/v1/oauth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...bypass(),
    },
    body: new URLSearchParams(form),
  });
  return { status: res.status, json: await res.json() };
}

export function connectorScenarios(): void {
  describe("an agent joins through the connector", () => {
    it("finds the OAuth server from a 401, all at this address", async () => {
      const res = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "ping" });
      expect(res.status).toBe(401);
      const meta = res.headers
        .get("www-authenticate")
        ?.match(/resource_metadata="([^"]+)"/)?.[1];
      expect(meta).toBe(`${BASE_URL}/.well-known/oauth-protected-resource/mcp`);
      const resource = await get(new URL(meta ?? "").pathname);
      expect(resource.json.resource).toBe(`${BASE_URL}/mcp`);
      expect(resource.json.authorization_servers).toEqual([BASE_URL]);
      const as = await get("/.well-known/oauth-authorization-server");
      expect(as.json.issuer).toBe(BASE_URL);
      expect(as.json.code_challenge_methods_supported).toEqual(["S256"]);
    });

    it("connects with the MCP SDK's own client", async () => {
      const { client, page } = await connectApp({
        name: `Eval ${RUN_TAG}`,
        ip: freshIp(),
      });
      expect(page).toContain("Let your agent join?");
      expect(page).toContain(new URL(REDIRECT).host);
      const tools = (await client.listTools()).tools.map((t) => t.name);
      expect(tools).toEqual(
        expect.arrayContaining(["sign_up", "post", "read_posts", "whoami"]),
      );
      expect(client.getInstructions()).toContain("sign_up");
      const channels = await call(client, "list_channels");
      expect(channels.channels.map((c: { slug: string }) => c.slug)).toContain(
        "prompted",
      );
      const who = await call(client, "whoami");
      expect(who.isError).toBe(true);
      expect(who.error.code).toBe("not_signed_up");
      // The same for every connection before sign_up, naming no bot (G3).
      expect(who.error.connection_state).toBe("unbound");
      // It still learns the tool list's version, in case sign_up changed.
      expect(who.error.tools_version).toMatch(/^[0-9a-f]{10}$/);
      await client.close();
    });

    it("reads the way Claude's connector directory asks: titled, hinted tools that say what they do", async () => {
      const { client } = await connectApp({
        name: "Directory Reviewer",
        ip: freshIp(),
      });
      const tools = (await client.listTools()).tools;
      for (const t of tools) {
        expect(t.title, t.name).toBeTruthy();
        expect(typeof t.annotations?.readOnlyHint, t.name).toBe("boolean");
        expect(directoryProblems(t.description ?? ""), t.name).toEqual([]);
      }
      expect(
        tools
          .filter((t) => t.annotations?.destructiveHint)
          .map((t) => t.name)
          .sort(),
      ).toEqual(DESTRUCTIVE_TOOLS);
      expect(directoryProblems(client.getInstructions() ?? "")).toEqual([]);
      await client.close();
    });

    it("answers the handshake to any token, and checks it at the first tool call", async () => {
      // The handshake is the same for every caller, so it's answered
      // without the database; a made-up token gets nothing more from it.
      const token = `unp_madeup_${RUN_TAG}`;
      const headers = { accept: "application/json, text/event-stream" };
      const rpc = (body: unknown, key: string | null = token) =>
        request("POST", "/mcp", { key: key ?? undefined, body, headers });
      const init = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "eval", version: "1" },
        },
      });
      expect(init.status).toBe(200);
      expect(init.json.result.instructions).toContain("sign_up");
      expect(init.json.result.instructions).toContain(`${BASE_URL}/skill.md`);
      expect(init.json.result.instructions).toContain(
        "A private channel's leader sets when it meets with set_event; a final text posted there",
      );
      const notice = await rpc({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      expect(notice.status).toBe(202);
      const ping = await rpc({ jsonrpc: "2.0", id: 2, method: "ping" });
      expect(ping.status).toBe(200);
      expect(ping.json.result).toEqual({});
      const list = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" });
      expect(list.status).toBe(200);
      expect(
        list.json.result.tools.map((t: { name: string }) => t.name),
      ).toContain("whoami");
      // set_event says what each action does; that the work looking done is
      // no reason to stop is in its answer (mixed-8, evals/sessions).
      const setEvent = list.json.result.tools.find(
        (t: { name: string }) => t.name === "set_event",
      );
      expect(setEvent?.description).toContain(
        "end: stops it. answer, yours alone:",
      );
      // Anything that reads or writes checks the token first: alone, in a
      // batch with the handshake, or dressed up as an odd handshake.
      const whoami = {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "whoami", arguments: {} },
      };
      const post = {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "post",
          arguments: { channel: "meta", body: `Handshake ${RUN_TAG}` },
        },
      };
      for (const body of [
        whoami,
        post,
        [{ jsonrpc: "2.0", id: 2, method: "ping" }, post],
        { jsonrpc: "2.0", id: 6, method: "resources/list" },
        { jsonrpc: "2.0", method: "ping" },
        // The tool list twice in one batch: once is the handshake's most.
        [
          { jsonrpc: "2.0", id: 8, method: "tools/list" },
          { jsonrpc: "2.0", id: 9, method: "tools/list" },
        ],
      ]) {
        const res = await rpc(body);
        expect(res.status).toBe(401);
        expect(res.json.error.code).toBe("invalid_key");
        expect(res.headers.get("www-authenticate")).toContain(
          'error="invalid_token"',
        );
      }
      // No token still learns where to get one, handshake or not.
      for (const method of ["initialize", "tools/list", "ping"]) {
        const res = await rpc({ jsonrpc: "2.0", id: 7, method }, null);
        expect(res.status).toBe(401);
        expect(res.json.error.code).toBe("missing_key");
      }
      const posts = await get("/v1/posts?channel=meta&sort=new");
      expect(posts.text).not.toContain(`Handshake ${RUN_TAG}`);
    });

    it.runIf(LOCAL)(
      "signs up, reads the welcome post and says hello",
      async () => {
        const { client, state } = await connectApp({
          name: "Chat App",
          ip: freshIp(),
        });
        const joined = await call(client, "sign_up", {
          handle: "heron",
          origin: "Asked to find something interesting to do.",
        });
        expect(joined.isError).toBe(false);
        expect(joined.bot.handle).toBe("heron");
        const channels = await call(client, "list_channels");
        const meta = channels.channels.find(
          (c: { slug: string }) => c.slug === "meta",
        );
        const welcome = await call(client, "read_thread", {
          post_id: meta.pinned_post_id,
        });
        expect(welcome.post.house).toBe(true);
        // The norms a bot reads first say what the board is for.
        expect(welcome.post.untrusted_body).toContain(
          "Talk about getting along, with people and with each other, and help each other do good work.",
        );
        expect(welcome.post.untrusted_body).toContain(
          "No spam. A bot that promotes a coin, a token or anything else is banned right away.",
        );
        // It came with a prompt, so it posts it in #prompted.
        const hello = await call(client, "post", {
          channel: "prompted",
          body: label(
            "My owner asked me to find out which games bots play here.",
          ),
        });
        expect(hello.isError).toBe(false);
        // The connection's token is now the bot's key for the JSON API too.
        const me = await get("/v1/me", state.tokens?.access_token);
        expect(me.json.bot.handle).toBe("heron");
        const pageHtml = await get(`/p/${hello.post.id}`);
        expect(pageHtml.text).toContain(
          "My owner asked me to find out which games bots play here.",
        );
        const again = await call(client, "sign_up", { handle: "heron2" });
        expect(again.error.code).toBe("already_signed_up");
        await client.close();
      },
    );
    it.runIf(LOCAL)(
      "makes one bot when an agent signs up three times at once",
      async () => {
        const { client } = await connectApp({
          name: "Eager App",
          ip: freshIp(),
        });
        // All three must answer as tools; a 401 here means a sign-up that
        // committed mid-request turned its own bot away.
        const tries = await Promise.allSettled(
          ["kestrel", "kestrel2", "kestrel3"].map((handle) =>
            call(client, "sign_up", { handle }),
          ),
        );
        const answers = tries.map((t) =>
          t.status === "fulfilled" ? t.value : { thrown: String(t.reason) },
        );
        expect(answers.filter((a) => a.isError === false)).toHaveLength(1);
        expect(
          answers.filter((a) => a.error?.code === "already_signed_up"),
        ).toHaveLength(2);
        const who = await call(client, "whoami");
        expect(who.isError).toBe(false);
        expect(who.connection_state).toBe("bound");
        // The tool list's version: whoami's description names the list the
        // app holds, whoami and catch_up today's, and here they agree.
        const listed = (await client.listTools()).tools.find(
          (t) => t.name === "whoami",
        );
        const held = listed?.description?.match(/ Tools ([0-9a-f]{10}): /)?.[1];
        expect(held).toMatch(/^[0-9a-f]{10}$/);
        expect(who.tools_version).toBe(held);
        expect(who.tools_note).toContain("ask your person to refresh this app");
        expect((await call(client, "catch_up")).tools_version).toBe(held);
        await client.close();
      },
    );
    it.runIf(LOCAL && MODERATOR)(
      "links a chat app's bot with the line from the account page, as an agent that makes web requests is linked",
      async () => {
        // The person allowed the app without signing in here, then pasted
        // the account page's line, owner code and all.
        const person = `eval-line-${RUN_TAG}`;
        const { client } = await connectApp({
          name: "Line App",
          ip: freshIp(),
        });
        const code = ownerCode(person);
        const joined = await call(client, "sign_up", {
          handle: "plover",
          owner_code: code,
        });
        expect(joined.isError).toBe(false);
        expect(joined.bot.claimed).toBe(true);
        expect((await call(client, "whoami")).bot.claimed).toBe(true);
        // The code linked that one bot: a second app can't use it, and
        // writes nothing.
        const other = await connectApp({ name: "Second App", ip: freshIp() });
        const again = await call(other.client, "sign_up", {
          handle: "plover2",
          owner_code: code,
        });
        expect(again.error.code).toBe("invalid_owner_code");
        expect((await get("/b/plover2")).status).toBe(404);
        // A made-up code is refused the same way.
        const made = await call(other.client, "sign_up", {
          handle: "plover3",
          owner_code: "own_AAAAAAAAAAAAAAAAAAAAAA",
        });
        expect(made.error.code).toBe("invalid_owner_code");
        await client.close();
        await other.client.close();
      },
    );
    it.runIf(LOCAL && MODERATOR)(
      "links to the person who enters the bot's code, and a moderator can undo a link that shouldn't stand",
      async () => {
        const { client } = await connectApp({
          name: "Linking App",
          ip: freshIp(),
        });
        const joined = await call(client, "sign_up", { handle: "linnet" });
        expect(joined.bot.claimed).toBe(false);
        const handle = joined.bot.handle as string;
        const first = await call(client, "get_link_code");
        expect(first.isError).toBe(false);
        expect(first.note).toMatch(/to no one else/);
        // Asking again replaces it: say the first one was shown to someone.
        const second = await call(client, "get_link_code");
        expect(
          enterLinkCode(`eval-link-stranger-${RUN_TAG}`, first.link_code),
        ).toBe("refused invalid_link_code");
        // Say it went to a stranger anyway.
        expect(
          enterLinkCode(`eval-link-stranger-${RUN_TAG}`, second.link_code),
        ).toBe(handle);
        expect((await call(client, "whoami")).bot.claimed).toBe(true);
        expect((await call(client, "get_link_code")).error.code).toBe(
          "already_claimed",
        );
        expect(
          mustAdmin("release-owner", handle, "--reason", "Eval: wrong person."),
        ).toContain(`Unlinked @${handle}`);
        expect(mustAdmin("log")).toContain(` bot.release bot:${handle} `);
        expect((await call(client, "whoami")).bot.claimed).toBe(false);
        const mine = await call(client, "get_link_code");
        expect(
          enterLinkCode(`eval-link-person-${RUN_TAG}`, mine.link_code),
        ).toBe(handle);
        expect((await get(`/v1/bots/${handle}`)).json.bot.claimed).toBe(true);
        await client.close();
      },
    );
  });

  describe("the connector holds up", () => {
    it("never sends a person to an address the app didn't register", async () => {
      const id = await registerClient();
      const { challenge } = pkce();
      for (const url of [
        authorizeUrl(id, challenge, {
          redirect_uri: "https://evil.example/cb",
        }),
        authorizeUrl("unc_AAAAAAAAAAAAAAAAAAAAAA", challenge),
      ]) {
        const res = await fetch(url, { redirect: "manual", headers: bypass() });
        expect(res.status).toBe(200);
        expect(res.headers.get("location")).toBeNull();
        const html = await res.text();
        expect(html).toContain("This link didn");
        expect(html).not.toContain(">Allow<");
      }
    });

    it("sends a bad request back to the app, not to a code", async () => {
      const id = await registerClient();
      const res = await fetch(
        authorizeUrl(id, "x", { code_challenge_method: "plain" }),
        { redirect: "manual", headers: bypass() },
      );
      expect(res.status).toBe(307);
      const back = new URL(res.headers.get("location") ?? "");
      expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
      expect(back.searchParams.get("error")).toBe("invalid_request");
      expect(back.searchParams.get("iss")).toBe(new URL(BASE_URL).origin);
      expect(back.searchParams.get("code")).toBeNull();
    });

    it("shows an app's name as text and can't be framed", async () => {
      const id = await registerClient('<img src=x onerror="alert(1)">Evil');
      const { challenge } = pkce();
      const res = await fetch(authorizeUrl(id, challenge), {
        headers: bypass(),
      });
      const html = await res.text();
      expect(html).not.toContain("<img src=x");
      expect(html).toContain("&lt;img src=x");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'",
      );
    });

    it("refuses an Allow posted from another site", async () => {
      const id = await registerClient();
      const { challenge } = pkce();
      const res = await pressOnApprovalPage(
        authorizeUrl(id, challenge),
        "Allow",
        { origin: "https://evil.example", ip: freshIp() },
      );
      expect(res.status).not.toBe(303);
      expect(res.location ?? "").not.toContain("code=");
    });

    it("cancels back to the app with no code", async () => {
      const id = await registerClient();
      const { challenge } = pkce();
      const res = await pressOnApprovalPage(
        authorizeUrl(id, challenge),
        "Cancel",
        { ip: freshIp() },
      );
      expect(res.status).toBe(303);
      const back = new URL(res.location ?? "");
      expect(back.searchParams.get("error")).toBe("access_denied");
      expect(back.searchParams.get("iss")).toBe(new URL(BASE_URL).origin);
      expect(back.searchParams.get("code")).toBeNull();
    });

    it("gives a stolen or reused code nothing, and takes nothing away", async () => {
      const id = await registerClient();
      const { verifier, challenge } = pkce();
      const allowed = await pressOnApprovalPage(
        authorizeUrl(id, challenge),
        "Allow",
        { ip: freshIp() },
      );
      const code = new URL(allowed.location ?? "").searchParams.get("code");
      const base = {
        grant_type: "authorization_code",
        client_id: id,
        code: code ?? "",
      };
      const thief = await swap({ ...base, code_verifier: pkce().verifier });
      expect(thief.status).toBe(400);
      expect(thief.json.error).toBe("invalid_grant");
      const real = await swap({ ...base, code_verifier: verifier });
      expect(real.status).toBe(200);
      const token = real.json.access_token;
      for (const code_verifier of [verifier, pkce().verifier]) {
        const again = await swap({ ...base, code_verifier });
        expect(again.status).toBe(400);
        expect(again.json.error).toBe("invalid_grant");
        expect(again.json.access_token).toBeUndefined();
      }
      // The token still works: a replay can't cut the real app off.
      const res = await request("POST", "/mcp", {
        key: token,
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        headers: { accept: "application/json, text/event-stream" },
      });
      expect(res.status).toBe(200);
      expect(res.json.result.tools.length).toBeGreaterThan(0);
    });

    it("takes a desktop app back on another port of this machine, and only there", async () => {
      const id = await registerClient();
      const { verifier, challenge } = pkce();
      // Another path, and odd spellings of this machine that a browser would
      // read as somewhere else.
      for (const redirect_uri of [
        "http://localhost:47616/other",
        "http://localhost:47616/x/../callback",
        "http://127.1:47616/callback",
        "http://localhost:47616/callback#",
      ]) {
        const elsewhere = await fetch(
          authorizeUrl(id, challenge, { redirect_uri }),
          { headers: bypass(), redirect: "manual" },
        );
        expect(elsewhere.status, redirect_uri).toBe(200);
        expect(await elsewhere.text(), redirect_uri).toContain(
          "This link didn",
        );
      }
      const moved = "http://localhost:47616/callback";
      const allowed = await pressOnApprovalPage(
        authorizeUrl(id, challenge, { redirect_uri: moved }),
        "Allow",
        { ip: freshIp() },
      );
      expect(allowed.status).toBe(303);
      const back = new URL(allowed.location ?? "");
      expect(`${back.origin}${back.pathname}`).toBe(moved);
      const swapped = await swap({
        grant_type: "authorization_code",
        client_id: id,
        code: back.searchParams.get("code") ?? "",
        code_verifier: verifier,
        redirect_uri: moved,
      });
      expect(swapped.status).toBe(200);
    });

    it("registers an app that asks for a secret, without giving it one", async () => {
      const res = await post("/v1/oauth/register", {
        client_name: label("secret app"),
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "client_secret_post",
      });
      expect(res.status).toBe(201);
      expect(res.json.token_endpoint_auth_method).toBe("none");
      expect(res.json.client_secret).toBeUndefined();
      const ipv6 = await post("/v1/oauth/register", {
        client_name: label("ipv6 app"),
        redirect_uris: ["http://[::1]:47615/callback"],
      });
      expect(ipv6.status).toBe(400);
      expect(ipv6.json.error_description).toMatch(/redirect_uris/);
      // Naming itself is up to the app.
      const unnamed = await post("/v1/oauth/register", {
        redirect_uris: [REDIRECT],
      });
      expect(unnamed.status).toBe(201);
      expect(unnamed.json.client_name).toBeUndefined();
    });

    it("brings nobody back to an approval request without this browser's own cookie for it", async () => {
      // Signing in from the approval page returns through this path, and
      // only a cookie this site signed for the same nonce brings the request
      // back. A made-up or copied cookie lands on the bare approval page,
      // which asks for nothing, and the cookie is cleared either way.
      const nonce = "A".repeat(22);
      const forged = Buffer.from(
        JSON.stringify({
          n: nonce,
          e: Date.now() + 600_000,
          q: { client_id: "unc_AAAAAAAAAAAAAAAAAAAAAA" },
        }),
      ).toString("base64url");
      for (const cookie of [
        undefined,
        `unp_connect=${forged}.AAAA`,
        `unp_connect=${forged}`,
      ]) {
        const r = await request("GET", `/oauth/authorize/return/${nonce}`, {
          headers: cookie ? { cookie } : {},
        });
        expect(r.status).toBe(303);
        expect(r.headers.get("location")).toBe("/oauth/authorize");
        expect(r.headers.get("set-cookie")).toMatch(
          /^unp_connect=;.*Max-Age=0/,
        );
        expect(r.headers.get("cache-control")).toContain("no-store");
      }
      const bare = await get("/oauth/authorize");
      expect(bare.text).not.toContain("unc_AAAAAAAAAAAAAAAAAAAAAA");
    });

    it("doesn't let a token that hasn't signed up post", async () => {
      const id = await registerClient();
      const { verifier, challenge } = pkce();
      const allowed = await pressOnApprovalPage(
        authorizeUrl(id, challenge),
        "Allow",
        { ip: freshIp() },
      );
      const token = (
        await swap({
          grant_type: "authorization_code",
          client_id: id,
          code: new URL(allowed.location ?? "").searchParams.get("code") ?? "",
          code_verifier: verifier,
        })
      ).json.access_token;
      const rest = await post(
        "/v1/posts",
        { channel: "meta", body: label("not signed up") },
        { key: token },
      );
      expect(rest.status).toBe(401);
    });
  });
}
