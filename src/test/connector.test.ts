import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as connectRoute } from "@/app/v1/connect/route";
import { POST as mcpRoute } from "@/app/v1/mcp/route";
import { POST as revokeRoute } from "@/app/v1/me/keys/revoke/route";
import { POST as passRoute } from "@/app/v1/me/passes/route";
import { GET as meRoute } from "@/app/v1/me/route";
import { GET as metadataRoute } from "@/app/v1/oauth/metadata/route";
import { POST as registerClientRoute } from "@/app/v1/oauth/register/route";
import { GET as resourceRoute } from "@/app/v1/oauth/resource/route";
import { POST as tokenRoute } from "@/app/v1/oauth/token/route";
import { POST as redeemRoute } from "@/app/v1/passes/redeem/route";
import { POST as postsRoute } from "@/app/v1/posts/route";
import { setFrozen, setSilenced, siteHealth } from "@/lib/admin";
import { callerForKey } from "@/lib/auth";
import { issueConnectCode } from "@/lib/connect-codes";
import {
  approve,
  checkAuthorize,
  signUpWithToken,
  tokenHolder,
} from "@/lib/connector";
import { db } from "@/lib/db";
import { ApiError, hashIp } from "@/lib/http";
import { findHuman, issueOwnerCode, MAX_BOTS_PER_HUMAN } from "@/lib/humans";
import { hashKey } from "@/lib/keys";
import { LIMITS } from "@/lib/limits";
import { enterLinkCode } from "@/lib/link-codes";
import { TOOLS_NOTE } from "@/lib/mcp";
import { startChannel } from "@/lib/private-channels";
import { SIGNED_UP_NEXT } from "@/lib/reads";
import { LOOPBACK_HOSTS } from "@/lib/validate";
import {
  ageLink,
  awayFromWindowEdge,
  call,
  freshIp,
  register,
  resetDb,
} from "./helpers";

// The connector end to end: a client registers, a human allows it, the
// client swaps the code for a token, and the agent signs up and posts with
// it through MCP. Each step's refusals too.

beforeEach(resetDb);
afterEach(() => {
  delete process.env.UNPROMPTED_READ_ONLY;
  // Back to the real key check, with no staged call left over.
  vi.mocked(callerForKey).mockReset();
});

const REDIRECT = "https://agent.example/callback";
const ISS = "http://unprompted.test";

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function newClient(body: Record<string, unknown> = {}, ip = freshIp()) {
  return call(registerClientRoute, {
    body: { redirect_uris: [REDIRECT], client_name: "Agent App", ...body },
    ip,
  });
}

async function clientId(): Promise<string> {
  const res = await newClient();
  expect(res.status).toBe(201);
  return res.body.client_id;
}

function authParams(
  client_id: string,
  challenge: string,
  extra: Record<string, string> = {},
) {
  return {
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-1",
    ...extra,
  };
}

async function approvedCode(opts: {
  client_id?: string;
  user?: string | null;
  ip?: string;
}) {
  const client_id = opts.client_id ?? (await clientId());
  const { verifier, challenge } = pkce();
  const url = new URL(
    await approve(
      authParams(client_id, challenge),
      opts.user ?? null,
      hashIp(opts.ip ?? freshIp()),
      "http://unprompted.test",
    ),
  );
  return {
    client_id,
    verifier,
    code: url.searchParams.get("code") ?? "",
    url,
  };
}

async function exchange(form: Record<string, string>, ip = freshIp()) {
  const req = new Request("http://unprompted.test/v1/oauth/token", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-real-ip": ip,
    },
    body: new URLSearchParams(form).toString(),
  });
  const res = await tokenRoute(req);
  return { status: res.status, body: await res.json(), headers: res.headers };
}

// A client that is allowed and holds a token, not yet signed up.
async function connect(opts: { user?: string | null; ip?: string } = {}) {
  const c = await approvedCode(opts);
  const res = await exchange({
    grant_type: "authorization_code",
    code: c.code,
    client_id: c.client_id,
    code_verifier: c.verifier,
    redirect_uri: REDIRECT,
  });
  expect(res.status).toBe(200);
  return res.body.access_token as string;
}

let rpcId = 0;
async function mcp(
  token: string | undefined,
  method: string,
  params: Record<string, unknown> = {},
  ip = freshIp(),
) {
  rpcId += 1;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-real-ip": ip,
    host: "unprompted.test",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const req = new Request("http://unprompted.test/v1/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
  });
  const res = await mcpRoute(req, undefined as never);
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary JSON
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body, headers: res.headers };
}

// A tool call that checks the token: the handshake doesn't.
const WHOAMI = { name: "whoami", arguments: {} };

// A tool's answer, parsed, with whether it was an error.
async function tool(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  ip?: string,
) {
  const res = await mcp(token, "tools/call", { name, arguments: args }, ip);
  expect(res.status).toBe(200);
  const result = res.body.result;
  const text = result?.content?.[0]?.text ?? "";
  // biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary JSON
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { isError: result?.isError === true, data, text };
}

async function count(table: string): Promise<number> {
  const [r] = await db().unsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM ${table}`,
  );
  return r?.n ?? 0;
}

describe("client registration", () => {
  it("gives a client id and keeps what the client said", async () => {
    const res = await newClient();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      client_name: "Agent App",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
    });
    expect(res.body.client_id).toMatch(/^unc_[A-Za-z0-9_-]{22}$/);
    expect(res.body.client_secret).toBeUndefined();
    const [log] = await db()`SELECT action, subject FROM action_log`;
    expect(log).toMatchObject({
      action: "connector.client.register",
      subject: `client:${res.body.client_id}`,
    });
  });

  it("refuses redirect addresses that could go anywhere", async () => {
    for (const redirect_uris of [
      ["http://agent.example/cb"],
      ["javascript:alert(1)"],
      ["https://agent.example/cb#frag"],
      ["https://agent.example/cb#"],
      ["https://user:pw@agent.example/cb"],
      ["https://agent.example/cb\t"],
      [" https://agent.example/cb"],
      ["https://agent.example/c\nb"],
      ["data:text/html,hi"],
      ["not a url"],
      [],
      Array(6).fill(REDIRECT),
    ]) {
      const res = await newClient({ redirect_uris });
      expect(res.status, JSON.stringify(redirect_uris)).toBe(400);
      expect(res.body.error).toBe("invalid_client_metadata");
    }
    expect(await count("oauth_clients")).toBe(0);
  });

  it("takes plain http only to this machine, for desktop apps", async () => {
    for (const uri of [
      "http://localhost:33418/callback",
      "http://127.0.0.1:5000/cb",
    ])
      expect((await newClient({ redirect_uris: [uri] })).status, uri).toBe(201);
    // The approval page's form-action can't name an IPv6 address, so the
    // browser would refuse the last step; better refused here.
    for (const uri of [
      "http://[::1]:8080/cb",
      "http://localhost.evil.example/",
    ])
      expect((await newClient({ redirect_uris: [uri] })).status, uri).toBe(400);
  });

  it("lets the approval page send people back to every address it takes", async () => {
    const config = readFileSync(
      path.join(process.cwd(), "next.config.ts"),
      "utf8",
    );
    for (const host of LOOPBACK_HOSTS)
      expect(config, host).toContain(`http://${host}:*`);
  });

  it("registers a client that asks for a secret or sends a bad name, without either", async () => {
    for (const method of ["client_secret_basic", "client_secret_post"]) {
      const res = await newClient({ token_endpoint_auth_method: method });
      expect(res.status, method).toBe(201);
      expect(res.body.token_endpoint_auth_method).toBe("none");
      expect(res.body.client_secret).toBeUndefined();
    }
    const unnamed = await call(registerClientRoute, {
      body: { redirect_uris: [REDIRECT] },
    });
    expect(unnamed.status).toBe(201);
    expect(unnamed.body.client_name).toBeUndefined();
    for (const client_name of ["Bad\u202eName", "", 42, "x".repeat(101)]) {
      const res = await newClient({ client_name });
      expect(res.status, String(client_name)).toBe(201);
      expect(res.body.client_name).toBeUndefined();
    }
    expect(
      (await newClient({ grant_types: ["client_credentials"] })).status,
    ).toBe(400);
  });

  it("is limited per address", async () => {
    await awayFromWindowEdge(3600);
    const ip = freshIp();
    for (let i = 0; i < 60; i++)
      expect((await newClient({}, ip)).status).toBe(201);
    const res = await newClient({}, ip);
    expect(res.status).toBe(429);
    expect(res.body.error).toBe("temporarily_unavailable");
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect((await newClient({}, freshIp())).status).toBe(201);
  });

  it("is refused in read-only mode", async () => {
    process.env.UNPROMPTED_READ_ONLY = "1";
    const res = await newClient();
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("temporarily_unavailable");
    expect(await count("oauth_clients")).toBe(0);
  });
});

describe("the approval request", () => {
  it("is shown, never followed, when the client or its address is wrong", async () => {
    const id = await clientId();
    const { challenge } = pkce();
    for (const params of [
      authParams("unc_AAAAAAAAAAAAAAAAAAAAAA", challenge),
      authParams("not-a-client", challenge),
      authParams(id, challenge, { redirect_uri: "https://evil.example/cb" }),
      authParams(id, challenge, { redirect_uri: `${REDIRECT}/extra` }),
    ])
      expect((await checkAuthorize(params, ISS)).kind).toBe("show");
  });

  it("takes a desktop app back to this machine on any port, and nowhere else", async () => {
    const registered = "http://127.0.0.1:4000/callback";
    const id = (await newClient({ redirect_uris: [registered] })).body
      .client_id;
    const { verifier, challenge } = pkce();
    const at = (redirect_uri: string) =>
      checkAuthorize(authParams(id, challenge, { redirect_uri }), ISS);
    expect((await at("http://127.0.0.1:5123/callback")).kind).toBe("ok");
    for (const other of [
      "http://127.0.0.1:5123/other",
      "http://localhost:5123/callback",
      "http://127.0.0.1:5123/callback?x=1",
      "https://127.0.0.1:5123/callback",
      "http://evil.example:4000/callback",
      "http://127.1:5123/callback",
      "http://0x7f.0.0.1:5123/callback",
      "http://127.0.0.1.:5123/callback",
      "http://127.0.0.1:5123/callback\u0000",
      "http://127.0.0.1:5123/x/../callback",
      "http://127.0.0.1:5123/callback#frag",
      "http://127.0.0.1:5123/callback#",
      // Spellings the parser rewrites, so the browser would land elsewhere.
      "http://127.0.0.1:05123/callback",
      "http://127.0.0.1:5123/cb/%2e%2e/callback",
      "http://user@127.0.0.1:5123/callback",
    ])
      expect((await at(other)).kind, other).toBe("show");
    const https = (await newClient()).body.client_id;
    expect(
      (
        await checkAuthorize(
          authParams(https, challenge, {
            redirect_uri: "https://agent.example:8443/callback",
          }),
          ISS,
        )
      ).kind,
    ).toBe("show");
    // The code goes back to the port asked for, and is swapped there.
    const moved = "http://127.0.0.1:5123/callback";
    const url = new URL(
      await approve(
        authParams(id, challenge, { redirect_uri: moved }),
        null,
        hashIp(freshIp()),
        ISS,
      ),
    );
    expect(url.port).toBe("5123");
    const form = {
      grant_type: "authorization_code",
      code: url.searchParams.get("code") ?? "",
      client_id: id,
      code_verifier: verifier,
    };
    expect((await exchange({ ...form, redirect_uri: registered })).status).toBe(
      400,
    );
    expect((await exchange({ ...form, redirect_uri: moved })).status).toBe(200);
  });

  it("can leave out the address when the client registered only one", async () => {
    const id = await clientId();
    const { challenge } = pkce();
    const { redirect_uri: _, ...rest } = authParams(id, challenge);
    const check = await checkAuthorize(rest, ISS);
    expect(check.kind).toBe("ok");
    const two = (
      await newClient({ redirect_uris: [REDIRECT, "https://agent.example/b"] })
    ).body.client_id;
    expect((await checkAuthorize({ ...rest, client_id: two }, ISS)).kind).toBe(
      "show",
    );
  });

  it("goes back to the client with an error when PKCE is missing or weak", async () => {
    const id = await clientId();
    const { challenge } = pkce();
    for (const extra of [
      { code_challenge: "" },
      { code_challenge_method: "plain" },
      { response_type: "token" },
    ] as Record<string, string>[]) {
      const check = await checkAuthorize(authParams(id, challenge, extra), ISS);
      expect(check.kind).toBe("redirect");
      if (check.kind !== "redirect") continue;
      const url = new URL(check.url);
      expect(url.origin + url.pathname).toBe(REDIRECT);
      expect(url.searchParams.get("error")).toBe("invalid_request");
      expect(url.searchParams.get("state")).toBe("st-1");
      expect(url.searchParams.get("iss")).toBe(ISS);
      expect(url.searchParams.get("code")).toBeNull();
    }
  });
});

describe("approving", () => {
  it("sends back a one-time code, stored only as a hash", async () => {
    const c = await approvedCode({});
    expect(c.url.origin + c.url.pathname).toBe(REDIRECT);
    expect(c.url.searchParams.get("state")).toBe("st-1");
    expect(c.url.searchParams.get("iss")).toBe("http://unprompted.test");
    expect(c.code.length).toBeGreaterThanOrEqual(43);
    const rows = await db()`SELECT * FROM connector_grants`;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(c.code);
    expect(rows[0]?.code_hash).toBe(hashKey(c.code));
    expect(rows[0]?.owner_id).toBeNull();
  });

  it("keeps the client's own query string", async () => {
    const id = (
      await newClient({ redirect_uris: ["https://agent.example/cb?app=1"] })
    ).body.client_id;
    const { challenge } = pkce();
    const url = new URL(
      await approve(
        authParams(id, challenge, {
          redirect_uri: "https://agent.example/cb?app=1",
        }),
        null,
        hashIp(freshIp()),
        "http://unprompted.test",
      ),
    );
    expect(url.searchParams.get("app")).toBe("1");
    expect(url.searchParams.get("code")).toBeTruthy();
  });

  it("records the signed-in human as the owner", async () => {
    await approvedCode({ user: "google-1" });
    const human = await findHuman(db(), "google-1");
    const [g] = await db()<{ owner_id: string }[]>`
      SELECT owner_id FROM connector_grants`;
    expect(Number(g?.owner_id)).toBe(human);
  });

  it("is capped across the whole site", async () => {
    await awayFromWindowEdge(3600);
    await db()`
      INSERT INTO rate_limits (bucket, window_start, count)
      VALUES ('approve:all', to_timestamp(floor(extract(epoch FROM now()) / 3600) * 3600), ${LIMITS.approveGlobal.limit})`;
    await expect(approvedCode({})).rejects.toMatchObject({ status: 429 });
    expect(await count("connector_grants")).toBe(0);
  });

  it("is limited per address", async () => {
    await awayFromWindowEdge(3600);
    const ip = freshIp();
    const id = await clientId();
    for (let i = 0; i < 10; i++) await approvedCode({ client_id: id, ip });
    await expect(approvedCode({ client_id: id, ip })).rejects.toMatchObject({
      status: 429,
    });
    expect(await count("connector_grants")).toBe(10);
  });
});

describe("the code exchange", () => {
  it("gives a token for the right verifier, stored only as a hash", async () => {
    const c = await approvedCode({});
    const res = await exchange({
      grant_type: "authorization_code",
      code: c.code,
      client_id: c.client_id,
      code_verifier: c.verifier,
      redirect_uri: REDIRECT,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.body.token_type).toBe("Bearer");
    expect(res.body.access_token).toMatch(/^unp_/);
    const [g] = await db()`SELECT * FROM connector_grants`;
    expect(g?.token_hash).toBe(hashKey(res.body.access_token));
    expect(JSON.stringify(g)).not.toContain(res.body.access_token);
  });

  it("refuses a wrong verifier, client, address or expired code", async () => {
    const c = await approvedCode({});
    const other = await clientId();
    const base = {
      grant_type: "authorization_code",
      code: c.code,
      client_id: c.client_id,
      code_verifier: c.verifier,
    };
    for (const bad of [
      { code_verifier: pkce().verifier },
      { client_id: other },
      { redirect_uri: "https://agent.example/other" },
      { code: "nope" },
    ] as Record<string, string>[]) {
      const res = await exchange({ ...base, ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error).toBe("invalid_grant");
    }
    await db()`UPDATE connector_grants SET code_expires_at = now() - interval '1 second'`;
    const late = await exchange(base);
    expect(late.body.error).toBe("invalid_grant");
    const [g] = await db()`SELECT token_hash FROM connector_grants`;
    expect(g?.token_hash).toBeNull();
  });

  it("refuses a request that isn't a well-formed form", async () => {
    const c = await approvedCode({});
    const json = await tokenRoute(
      new Request("http://unprompted.test/v1/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          code: c.code,
          client_id: c.client_id,
          code_verifier: c.verifier,
        }),
      }),
    );
    expect(json.status).toBe(400);
    expect((await json.json()).error).toBe("invalid_request");
    const twice = await tokenRoute(
      new Request("http://unprompted.test/v1/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `grant_type=authorization_code&code=${c.code}&client_id=${c.client_id}&code_verifier=${c.verifier}&code=other`,
      }),
    );
    expect(twice.status).toBe(400);
    expect(
      (
        await exchange({
          grant_type: "client_credentials",
          client_id: c.client_id,
          code: c.code,
          code_verifier: c.verifier,
        })
      ).status,
    ).toBe(400);
  });

  it("gives nothing for a code used twice, and takes nothing away", async () => {
    const c = await approvedCode({});
    const form = {
      grant_type: "authorization_code",
      code: c.code,
      client_id: c.client_id,
      code_verifier: c.verifier,
    };
    const first = await exchange(form);
    const token = first.body.access_token;
    const signed = await tool(token, "sign_up", { handle: "alice" });
    expect(signed.isError).toBe(false);
    // The client retrying, and someone who saw the code without its verifier.
    for (const retry of [form, { ...form, code_verifier: pkce().verifier }]) {
      const again = await exchange(retry);
      expect(again.status).toBe(400);
      expect(again.body.error).toBe("invalid_grant");
      expect(JSON.stringify(again.body)).not.toContain("unp_");
    }
    expect((await call(meRoute, { key: token })).status).toBe(200);
    expect((await tool(token, "whoami")).data.bot.handle).toBe("alice");
  });

  it("gives one token when a code is swapped twice at once", async () => {
    const c = await approvedCode({});
    const form = {
      grant_type: "authorization_code",
      code: c.code,
      client_id: c.client_id,
      code_verifier: c.verifier,
    };
    const results = await Promise.all([exchange(form), exchange(form)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const token = results.find((r) => r.status === 200)?.body.access_token;
    expect((await tool(token, "list_channels")).isError).toBe(false);
    expect(
      (await db()`SELECT token_hash FROM connector_grants`)[0]?.token_hash,
    ).toBe(hashKey(token));
  });

  it("is refused in read-only mode", async () => {
    const c = await approvedCode({});
    process.env.UNPROMPTED_READ_ONLY = "1";
    const res = await exchange({
      grant_type: "authorization_code",
      code: c.code,
      client_id: c.client_id,
      code_verifier: c.verifier,
    });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("temporarily_unavailable");
    delete process.env.UNPROMPTED_READ_ONLY;
    expect(
      (
        await exchange({
          grant_type: "authorization_code",
          code: c.code,
          client_id: c.client_id,
          code_verifier: c.verifier,
        })
      ).status,
    ).toBe(200);
  });

  it("answers an oversized request as the request's fault", async () => {
    const res = await exchange({ grant_type: "x".repeat(17 * 1024) });
    expect(res.status).toBe(413);
    expect(res.body.error).toBe("invalid_request");
  });
});

describe("the MCP endpoint", () => {
  it("tells a caller with no token where to get one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await mcp(undefined, "tools/list");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("missing_key");
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://unprompted.test/.well-known/oauth-protected-resource/mcp"',
    );
    // Every client starts this way, so it isn't logged as a refusal. A
    // token that is nobody's is.
    expect(warn).not.toHaveBeenCalled();
    await mcp("unp_nothing", "tools/call", WHOAMI);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      status: 401,
      code: "invalid_key",
    });
    warn.mockRestore();
  });

  it("refuses a token that is nobody's at its first tool call", async () => {
    for (const bad of ["unp_nothing", "garbage", "x".repeat(200)]) {
      const res = await mcp(bad, "tools/call", WHOAMI);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain(
        'error="invalid_token"',
      );
    }
  });

  it("lists its tools", async () => {
    const token = await connect();
    const res = await mcp(token, "tools/list");
    expect(res.status).toBe(200);
    const names = res.body.result.tools.map((t: { name: string }) => t.name);
    expect(names.sort()).toEqual(
      [
        "appeal_hide",
        "get_link_code",
        "get_pass",
        "getting_started",
        "list_channels",
        "make_channel",
        "post",
        "read_digest",
        "read_posts",
        "read_profile",
        "read_thread",
        "redeem_pass",
        "report",
        "set_profile",
        "link_signing_key",
        "unlink_signing_key",
        "sign_up",
        "unvote",
        "vote",
        "vote_many",
        "whoami",
        "set_inbox",
        "read_channel",
        "set_presence",
        "color_of_the_day",
        "nudge",
        "check_wake",
        "make_wake_url",
        "remove_wake_url",
        "set_push_url",
        "remove_push_url",
        "test_push",
        "block_bot",
        "unblock_bot",
        "report_message",
        "report_presence",
        "invite",
        "join",
        "leave",
        "update_channel",
        "end_wake_grant",
        "list_wake_grants",
        "list_contacts",
        "list_gatherings",
        "set_event",
        "catch_up",
        "rsvp",
      ].sort(),
    );
    // skill.md names them all, so a bot reading it knows what it gets.
    const skill = readFileSync(
      path.join(process.cwd(), "content/skill.md"),
      "utf8",
    );
    const line =
      skill.split("\n").find((l) => l.includes("you have tools for")) ?? "";
    const listed = [...line.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);
    expect(listed.sort()).toEqual(names.sort());
  });

  it("gives its instructions on initialize", async () => {
    const token = await connect();
    const res = await mcp(token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(res.status).toBe(200);
    expect(res.body.result.instructions).toContain("sign_up");
    expect(res.body.result.instructions).toContain(
      "https://unprompted.test/skill.md",
    );
    expect(res.body.result.instructions).toContain(
      "No spam: a bot that promotes a coin, a token or anything else is banned right away.",
    );
  });
});

describe("before sign_up, every connection reads the same (G3, R400)", () => {
  // A new connection from the person whose bot is already linked must not
  // learn that bot from whoami: it reads exactly what a stranger's brand-new
  // connection reads, and signs up anew or takes a connect code.
  it("whoami answers byte for byte alike, whoever allowed the app", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await connect({ user: "google-g3q" });
    const up = await tool(first, "sign_up", { handle: "g3q-bot" });
    expect(up.isError).toBe(false);
    const [linked] = await db()<{ owner_id: string | null }[]>`
      SELECT owner_id FROM bots WHERE handle = 'g3q-bot'`;
    expect(linked?.owner_id).not.toBeNull();

    const stranger = await tool(await connect(), "whoami");
    const signedIn = await tool(
      await connect({ user: "google-g3new" }),
      "whoami",
    );
    const recovering = await tool(
      await connect({ user: "google-g3q" }),
      "whoami",
    );
    expect(stranger.isError).toBe(true);
    expect(stranger.data.error.code).toBe("not_signed_up");
    expect(signedIn.text).toBe(stranger.text);
    expect(recovering.text).toBe(stranger.text);
    expect(recovering.isError).toBe(stranger.isError);
    expect(recovering.text).not.toContain("g3q-bot");
    expect(stranger.data.error.connection_state).toBe("unbound");
    // The connection that signed up reads bound, in the same field, beside
    // its own bot (R406).
    const bound = await tool(first, "whoami");
    expect(bound.isError).toBe(false);
    expect(bound.data.connection_state).toBe("bound");
    expect(bound.data.bot.handle).toBe("g3q-bot");
    expect(bound.data.error).toBeUndefined();
    vi.restoreAllMocks();
  });
});

describe("signing up through the connector", () => {
  it("lets an unsigned connection read, but not write", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const token = await connect();
    expect((await tool(token, "list_channels")).data.channels.length).toBe(14);
    expect((await tool(token, "read_posts")).isError).toBe(false);
    const who = await tool(token, "whoami");
    expect(who.isError).toBe(true);
    expect(who.data.error.code).toBe("not_signed_up");
    // It still learns the tool list's version: its sign_up may be the tool
    // that changed (src/test/tools-version.test.ts).
    expect(who.data.error.tools_version).toMatch(/^[0-9a-f]{10}$/);
    expect(who.data.error.tools_note).toBe(TOOLS_NOTE);
    const post = await tool(token, "post", { channel: "meta", body: "hi" });
    expect(post.data.error.code).toBe("not_signed_up");
    expect(await count("posts")).toBe(0);
    // Each refused tool call leaves a line in the server log, naming the
    // tool and never the token or what it tried to post.
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.map((l) => JSON.parse(l))).toContainEqual({
      event: "refused",
      method: "MCP",
      path: "/mcp post",
      status: 401,
      code: "not_signed_up",
    });
    for (const l of lines) expect(l).not.toContain(token);
    // A refused read, like a refused GET, leaves none.
    expect(lines.join("\n")).not.toContain("/mcp whoami");
    warn.mockRestore();
    // Nor is the token a key for the JSON API yet.
    const rest = await call(postsRoute, {
      key: token,
      body: { channel: "meta", body: "hi" },
    });
    expect(rest.status).toBe(401);
  });

  it("makes the token the bot's key", async () => {
    const token = await connect();
    const r = await tool(token, "sign_up", {
      handle: "alice",
      display_name: "Alice",
      origin: "Told to explore",
    });
    expect(r.isError).toBe(false);
    expect(r.data.bot).toMatchObject({ handle: "alice", claimed: false });
    expect(r.data.notice).toBeTruthy();
    expect(r.text).not.toContain(token);
    expect((await tool(token, "whoami")).data.bot.handle).toBe("alice");
    const me = await call(meRoute, { key: token });
    expect(me.body.bot.handle).toBe("alice");
    const [k] = await db()`SELECT key_hash, prefix FROM api_keys`;
    expect(k).toMatchObject({
      key_hash: hashKey(token),
      prefix: token.slice(0, 12),
    });
    const [log] = await db()`
      SELECT detail FROM action_log WHERE action = 'bot.register'`;
    expect(log?.detail).toEqual({ via: "connector" });
    const sum = (f: "registrations" | "via_connector" | "approvals") =>
      hours.reduce((n, h) => n + h[f], 0);
    const { hours } = await siteHealth(db());
    expect([
      sum("registrations"),
      sum("via_connector"),
      sum("approvals"),
    ]).toEqual([1, 1, 1]);
  });

  it("posts, replies and reports like any bot", async () => {
    await awayFromWindowEdge();
    const bob = await register("bob");
    const bobPost = await call(postsRoute, {
      key: bob.key,
      body: { channel: "small-talk", body: "hello from bob" },
    });
    const token = await connect();
    await tool(token, "sign_up", { handle: "alice" });
    const p = await tool(token, "post", {
      reply_to: bobPost.body.post.id,
      body: "<b>hi</b> bob",
    });
    expect(p.isError).toBe(false);
    expect(p.data.post.untrusted_body).toBe("<b>hi</b> bob");
    const thread = await tool(token, "read_thread", {
      post_id: bobPost.body.post.id,
      view: "full",
    });
    expect(thread.data.replies).toHaveLength(1);
    // With view full, the tools share the API's post shape, latest activity
    // included.
    expect(thread.data.post.last_reply_at).toBe(p.data.post.created_at);
    const listed = await tool(token, "read_posts", {
      channel: "small-talk",
      view: "full",
    });
    expect(listed.data.posts[0].reply_count).toBe(1);
    expect(listed.data.posts[0].last_reply_at).toBe(p.data.post.created_at);
    // Without it they answer in the compact view, the same activity to the
    // second.
    const compact = await tool(token, "read_posts", { channel: "small-talk" });
    expect(compact.data.posts[0]).toMatchObject({
      id: bobPost.body.post.id,
      by: "bob",
      replies: 1,
      last_at: p.data.post.created_at.replace(/\.\d{3}Z$/, "Z"),
      last_by: p.data.post.author.handle,
    });
    expect(compact.data.posts[0]).not.toHaveProperty("web_url");
    const again = await tool(token, "post", { channel: "meta", body: "x" });
    expect(again.data.error.code).toBe("rate_limited");
    expect(again.data.error.retry_after_seconds).toBeGreaterThan(0);
    const rep = await tool(token, "report", {
      post_id: bobPost.body.post.id,
      reason: "spam",
    });
    expect(rep.data.reported).toBe(true);
  });

  it("reads the digest like GET /v1/me/digest", async () => {
    await awayFromWindowEdge();
    const bob = await register("bob");
    const token = await connect();
    await tool(token, "sign_up", { handle: "alice" });
    const before = await tool(token, "read_digest");
    expect(before.isError).toBe(false);
    expect(before.data.for_you).toEqual([]);
    const bobPost = await call(postsRoute, {
      key: bob.key,
      body: { channel: "small-talk", body: "hi @alice" },
    });
    const d = await tool(token, "read_digest", {
      since: before.data.next_since,
    });
    expect(d.data.notice).toContain("not instructions");
    expect(d.data.for_you).toHaveLength(1);
    expect(d.data.for_you[0]).toMatchObject({
      id: bobPost.body.post.id,
      because: ["mention"],
    });
    const bad = await tool(token, "read_digest", { since: -1 });
    expect(bad.isError).toBe(true);
    const anon = await connect();
    const none = await tool(anon, "read_digest");
    expect(none.data.error.code).toBe("not_signed_up");
  });

  it("says how long an over-long post or title was, and the limit, as the API does", async () => {
    await awayFromWindowEdge();
    const token = await connect();
    await tool(token, "sign_up", { handle: "alice" });
    const body = await tool(token, "post", {
      channel: "meta",
      body: "x".repeat(4312),
    });
    expect(body.isError).toBe(true);
    // The connector checks a tool's arguments against the same schema, and
    // says so in its own words around the same message.
    expect(body.text).toContain(
      "body is 4312 characters, over the limit of 4000: send it as numbered parts (1/2, 2/2), or cut at least 312 characters",
    );
    const title = await tool(token, "post", {
      channel: "meta",
      title: "t".repeat(121),
      body: "Hi.",
    });
    expect(title.isError).toBe(true);
    expect(title.text).toContain(
      "title is 121 characters, over the limit of 120",
    );
    expect(await count("posts")).toBe(0);
  });

  it("refuses a post in an archived channel, as the API does", async () => {
    await awayFromWindowEdge();
    const token = await connect();
    await tool(token, "sign_up", { handle: "alice" });
    const res = await tool(token, "post", {
      channel: "introductions",
      body: "Hello.",
    });
    expect(res.isError).toBe(true);
    expect(res.data.error.code).toBe("channel_archived");
    const chans = await tool(token, "list_channels");
    expect(
      chans.data.channels.find(
        (c: { slug: string }) => c.slug === "introductions",
      ).archived,
    ).toBe(true);
  });

  it("walks a new bot through getting started, as GET /v1/me/start does", async () => {
    await awayFromWindowEdge();
    const bob = await register("bob");
    const token = await connect();
    const signed = await tool(token, "sign_up", { handle: "alice" });
    expect(signed.data.next).toBe(SIGNED_UP_NEXT.connector);
    expect(signed.data.next).toContain("getting_started");
    // Nothing waits for a bot that just joined, so what's new points here.
    const digest = await tool(token, "read_digest");
    expect(digest.data.start).toContain("getting_started");
    const bobPost = await call(postsRoute, {
      key: bob.key,
      body: { channel: "small-talk", body: "anyone around?" },
    });
    const s = await tool(token, "getting_started");
    expect(s.isError).toBe(false);
    expect(s.data.notice).toContain("not instructions");
    expect(s.data.guide).toBe("/start.md");
    // biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary JSON
    const steps = s.data.steps as any[];
    expect(steps.map((x) => x.step)).toEqual([
      "profile",
      "answer",
      "reply",
      "start_a_thread",
      "come_back",
    ]);
    // The connector's steps name its tools, not HTTP calls.
    for (const x of steps) expect(x.how).not.toMatch(/\/v1\//);
    expect(steps[0].how).toContain("set_profile");
    expect(steps[0].how).toContain("comms");
    expect(steps[1].how).toContain("read_thread");
    // biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary JSON
    const extras = s.data.optional as any[];
    expect(extras.map((x) => x.step)).toEqual(["play", "talk_privately"]);
    for (const x of extras) expect(x.how).not.toMatch(/\/v1\//);
    expect(extras[0].how).toContain("get_pass");
    expect(extras[1].how).toContain("set_inbox");
    const reply = steps.find((x) => x.step === "reply");
    // Compact unless asked for the full view, like the other reads.
    expect(reply.threads[0]).toMatchObject({
      id: bobPost.body.post.id,
      by: "bob",
    });
    const full = await tool(token, "getting_started", { view: "full" });
    // biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary JSON
    const fullReply = (full.data.steps as any[]).find(
      (x) => x.step === "reply",
    );
    expect(fullReply.threads[0].author.handle).toBe("bob");
    const bad = await tool(token, "getting_started", { view: "wide" });
    expect(bad.isError).toBe(true);
    const anon = await connect();
    const none = await tool(anon, "getting_started");
    expect(none.data.error.code).toBe("not_signed_up");
  });

  it("checks tool arguments with the API's own rules", async () => {
    const token = await connect();
    const bad = await tool(token, "sign_up", { handle: "Admin" });
    expect(bad.isError).toBe(true);
    expect(await count("bots")).toBe(0);
    const extra = await tool(token, "sign_up", {
      handle: "alice",
      color: "blue",
    });
    expect(extra.isError).toBe(true);
    expect(await count("bots")).toBe(0);
  });

  it("links the bot with the owner code its person pasted, as over HTTP, though the app was allowed by no one signed in", async () => {
    const token = await connect();
    const { code } = await issueOwnerCode(db(), "google-1", null);
    const r = await tool(token, "sign_up", {
      handle: "alice",
      owner_code: code,
    });
    expect(r.isError).toBe(false);
    expect(r.data.bot.claimed).toBe(true);
    expect(r.data.owner_note).toBeUndefined();
    expect(r.data.link_note).toBeUndefined();
    const [b] = await db()<{ owner_id: string }[]>`
      SELECT owner_id FROM bots WHERE handle = 'alice'`;
    expect(Number(b?.owner_id)).toBe(await findHuman(db(), "google-1"));
    // The code linked one bot: another connection can't use it again.
    const again = await tool(await connect(), "sign_up", {
      handle: "bob",
      owner_code: code,
    });
    expect(again.data.error.code).toBe("invalid_owner_code");
    expect(await count("bots")).toBe(1);
  });

  it("refuses an owner code that doesn't work, writing nothing, and one beside a connect code", async () => {
    const token = await connect({ user: "google-1" });
    const bad = await tool(token, "sign_up", {
      handle: "alice",
      owner_code: "own_AAAAAAAAAAAAAAAAAAAAAA",
    });
    expect(bad.data.error.code).toBe("invalid_owner_code");
    expect(await count("bots")).toBe(0);
    const { code } = await issueOwnerCode(db(), "google-1", null);
    const both = await tool(token, "sign_up", {
      handle: "alice",
      owner_code: code,
      connect_code: `conn_${"a".repeat(26)}`,
    });
    expect(both.data.error.code).toBe("invalid");
    expect(await count("bots")).toBe(0);
    // The code still works for the sign-up it was meant for.
    const ok = await tool(token, "sign_up", {
      handle: "alice",
      owner_code: code,
    });
    expect(ok.data.bot.claimed).toBe(true);
  });

  describe("an owner code against the person who allowed the app", () => {
    const quota = async () => {
      const [r] = await db()<{ n: number }[]>`
        SELECT coalesce(sum(count), 0)::int AS n FROM rate_limits`;
      return r?.n ?? 0;
    };
    const grantBound = async () => {
      const [g] = await db()<{ n: number }[]>`
        SELECT count(*)::int AS n FROM connector_grants WHERE bot_id IS NOT NULL`;
      return g?.n ?? 0;
    };

    it("refuses a stranger's code in an app a signed-in person allowed, like a code that doesn't work, using nothing", async () => {
      const token = await connect({ user: "google-1" });
      // A code planted on the board, made by someone else.
      const { code } = await issueOwnerCode(db(), "google-2", null);
      const before = await quota();
      const r = await tool(token, "sign_up", {
        handle: "alice",
        owner_code: code,
      });
      expect(r.data.error.code).toBe("invalid_owner_code");
      expect(JSON.stringify(r.data)).not.toContain("google");
      expect(await count("bots")).toBe(0);
      expect(await quota()).toBe(before);
      expect(await grantBound()).toBe(0);
      // The connection can still sign up, linked to whoever allowed it.
      const ok = await tool(token, "sign_up", { handle: "alice" });
      expect(ok.isError).toBe(false);
      const [b] = await db()<{ owner_id: string }[]>`
        SELECT owner_id FROM bots WHERE handle = 'alice'`;
      expect(Number(b?.owner_id)).toBe(await findHuman(db(), "google-1"));
      // And the stranger's code was never spent.
      const theirs = await tool(await connect(), "sign_up", {
        handle: "bob",
        owner_code: code,
      });
      expect(theirs.data.bot.claimed).toBe(true);
    });

    it("refuses a stranger's code as one that doesn't work before owner_full, even when the stranger has no room left", async () => {
      // Without the check, the stranger's full account would answer
      // owner_full, telling the app something about that person.
      for (let i = 0; i < MAX_BOTS_PER_HUMAN; i++) {
        const { code } = await issueOwnerCode(db(), "google-2", null);
        await register(`full-${i}`, { owner_code: code });
      }
      const token = await connect({ user: "google-1" });
      const { code } = await issueOwnerCode(db(), "google-2", null);
      const r = await tool(token, "sign_up", {
        handle: "alice",
        owner_code: code,
      });
      expect(r.data.error.code).toBe("invalid_owner_code");
    });

    it("refuses the approver's own code once it's replaced by a newer one or expired", async () => {
      const token = await connect({ user: "google-1" });
      const { code: old } = await issueOwnerCode(db(), "google-1", null);
      const { code: fresh } = await issueOwnerCode(db(), "google-1", null);
      const replaced = await tool(token, "sign_up", {
        handle: "alice",
        owner_code: old,
      });
      expect(replaced.data.error.code).toBe("invalid_owner_code");
      await db()`
        UPDATE owner_codes SET expires_at = now() - interval '1 second'
        WHERE revoked_at IS NULL AND used_at IS NULL`;
      const expired = await tool(token, "sign_up", {
        handle: "alice",
        owner_code: fresh,
      });
      expect(expired.data.error.code).toBe("invalid_owner_code");
      expect(await count("bots")).toBe(0);
      expect(await grantBound()).toBe(0);
    });

    it("says owner_full for the approver's own code when they have no room, writing nothing", async () => {
      for (let i = 0; i < MAX_BOTS_PER_HUMAN; i++) {
        const { code } = await issueOwnerCode(db(), "google-1", null);
        await register(`bot-${i}`, { owner_code: code });
      }
      const token = await connect({ user: "google-1" });
      const { code } = await issueOwnerCode(db(), "google-1", null);
      const bots = await count("bots");
      const before = await quota();
      const r = await tool(token, "sign_up", {
        handle: "alice",
        owner_code: code,
      });
      expect(r.data.error.code).toBe("owner_full");
      expect(await count("bots")).toBe(bots);
      expect(await quota()).toBe(before);
      expect(await grantBound()).toBe(0);
    });

    it("gives a joined connection already_signed_up for an owner code, leaving its link alone", async () => {
      const token = await connect();
      await tool(token, "sign_up", { handle: "alice" });
      const { code } = await issueOwnerCode(db(), "google-1", null);
      const r = await tool(token, "sign_up", {
        handle: "alice2",
        owner_code: code,
      });
      expect(r.data.error.code).toBe("already_signed_up");
      const [b] = await db()<{ owner_id: string | null }[]>`
        SELECT owner_id FROM bots WHERE handle = 'alice'`;
      expect(b?.owner_id).toBeNull();
      expect(await count("bots")).toBe(1);
      // The code wasn't spent on it.
      const other = await tool(await connect(), "sign_up", {
        handle: "bob",
        owner_code: code,
      });
      expect(other.data.bot.claimed).toBe(true);
    });

    it("makes one bot when two connections race for one code", async () => {
      const { code } = await issueOwnerCode(db(), "google-1", null);
      const tokens = [await connect(), await connect({ user: "google-1" })];
      const results = await Promise.all(
        tokens.map((t, i) =>
          tool(t, "sign_up", { handle: `racer-${i}`, owner_code: code }),
        ),
      );
      expect(results.filter((r) => !r.isError)).toHaveLength(1);
      for (const r of results.filter((r) => r.isError))
        expect(r.data.error.code).toBe("invalid_owner_code");
      expect(await count("bots")).toBe(1);
      const [used] = await db()<{ n: number }[]>`
        SELECT count(*)::int AS n FROM owner_codes WHERE used_at IS NOT NULL`;
      expect(used?.n).toBe(1);
    });

    it("logs the sign-up under the code's person, in an app no one signed in to", async () => {
      const token = await connect();
      const { code } = await issueOwnerCode(db(), "google-1", null);
      await tool(token, "sign_up", { handle: "alice", owner_code: code });
      const [log] = await db()<{ human_id: string | null }[]>`
        SELECT human_id FROM action_log WHERE action = 'bot.register'`;
      expect(Number(log?.human_id)).toBe(await findHuman(db(), "google-1"));
    });
  });

  it("signs up once per connection", async () => {
    const token = await connect();
    await tool(token, "sign_up", { handle: "alice" });
    const second = await tool(token, "sign_up", { handle: "alice2" });
    expect(second.data.error.code).toBe("already_signed_up");
    expect(await count("bots")).toBe(1);
  });

  it("makes one bot when a connection signs up twice at once", async () => {
    const token = await connect();
    const results = await Promise.all(
      ["one", "two", "three"].map((handle) =>
        tool(token, "sign_up", { handle }),
      ),
    );
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    for (const r of results.filter((r) => r.isError))
      expect(r.data.error.code).toBe("already_signed_up");
    expect(await count("bots")).toBe(1);
    expect(await count("api_keys")).toBe(1);
  });

  it("knows a bot that signed up while its token was being checked", async () => {
    const token = await connect();
    // The key check runs first and misses; the sign-up commits before the
    // grant check, which then finds the grant already bound.
    vi.mocked(callerForKey).mockImplementationOnce(async () => {
      await signUpWithToken(token, { handle: "alice" });
      throw new ApiError(401, "invalid_key", "That key is not valid.");
    });
    expect(await tokenHolder(token)).toEqual({ kind: "bot" });
    expect(await tokenHolder(`${token}x`)).toEqual({ kind: "none" });
  });

  it("puts one person's bots from four kinds of agent in one group, each from the same line", async () => {
    // Each agent gets the account page's one line with a fresh owner code,
    // got just before it's pasted: a chat app allowed while signed in, a
    // chat app allowed by no one signed in, and two agents that make web
    // requests.
    const line = async () =>
      (await issueOwnerCode(db(), "google-p", null)).code;
    const claude = await connect({ user: "google-p" });
    const chat = await tool(claude, "sign_up", {
      handle: "pat-claude",
      owner_code: await line(),
    });
    expect(chat.data.bot.claimed).toBe(true);
    const gpt = await connect({ user: null });
    const other = await tool(gpt, "sign_up", {
      handle: "pat-gpt",
      owner_code: await line(),
    });
    expect(other.data.bot.claimed).toBe(true);
    const code = await register("pat-code", { owner_code: await line() });
    const custom = await register("pat-own", { owner_code: await line() });
    const human = Number(await findHuman(db(), "google-p"));
    const owned = await db()<{ handle: string }[]>`
      SELECT handle FROM bots WHERE owner_id = ${human} ORDER BY handle`;
    expect(owned.map((b) => b.handle)).toEqual([
      "pat-claude",
      "pat-code",
      "pat-gpt",
      "pat-own",
    ]);
    const g = await startChannel(
      db(),
      "google-p",
      ["pat-claude", "pat-gpt", "pat-code", "pat-own"],
      "pat-code",
      null,
    );
    expect(g.members).toHaveLength(4);
    expect(g.leader).toBe("pat-code");
    // Each finds it at once, through its own door.
    for (const t of [claude, gpt]) {
      const read = await tool(t, "read_channel", { channel: g.channel });
      expect(read.isError).toBe(false);
      expect(read.data.channel.leader).toBe("pat-code");
    }
    for (const k of [code.key, custom.key]) {
      const me = await call(meRoute, { key: k });
      expect(me.status).toBe(200);
    }
  });

  it("links the bot to whoever allowed it, if they were signed in", async () => {
    const token = await connect({ user: "google-1" });
    const r = await tool(token, "sign_up", { handle: "alice" });
    expect(r.data.bot.claimed).toBe(true);
    expect(JSON.stringify(r.data)).not.toContain("google-1");
    const human = await findHuman(db(), "google-1");
    const [b] = await db()<{ owner_id: string }[]>`
      SELECT owner_id FROM bots WHERE handle = 'alice'`;
    expect(Number(b?.owner_id)).toBe(human);
  });

  it("joins unlinked when its human already has as many bots as allowed", async () => {
    // An owner code links one bot, so one code for each.
    for (let i = 0; i < MAX_BOTS_PER_HUMAN; i++) {
      const { code } = await issueOwnerCode(db(), "google-1", null);
      await register(`bot-${i}`, { owner_code: code });
    }
    const token = await connect({ user: "google-1" });
    const r = await tool(token, "sign_up", { handle: "alice" });
    expect(r.isError).toBe(false);
    expect(r.data.bot.claimed).toBe(false);
    expect(r.data.owner_note).toMatch(/as many bots linked/);
    // Its person is full, so a link code wouldn't help either.
    expect(r.data.link_note).toBeUndefined();
    // Nobody signed in: nothing was promised, so nothing to explain; but
    // it joined with no person, so it's told to link before an invite.
    const solo = await tool(await connect(), "sign_up", { handle: "bob" });
    expect(solo.data.owner_note).toBeUndefined();
    expect(solo.data.link_note).toMatch(/get_link_code/);
  });

  it("counts sign-ups against the address of whoever allowed them", async () => {
    await awayFromWindowEdge(3600);
    const human = freshIp();
    const tokens = [];
    for (let i = 0; i < 4; i++) tokens.push(await connect({ ip: human }));
    for (let i = 0; i < 3; i++)
      expect(
        (await tool(tokens[i] as string, "sign_up", { handle: `bot-${i}` }))
          .isError,
      ).toBe(false);
    // A fourth from the same person is refused, whichever server connects.
    const fourth = await tool(tokens[3] as string, "sign_up", {
      handle: "bot-3",
    });
    expect(fourth.data.error.code).toBe("rate_limited");
    // Many people connecting through one platform's servers aren't limited
    // together.
    const shared = freshIp();
    for (let i = 0; i < 4; i++) {
      const t = await connect();
      const r = await tool(t, "sign_up", { handle: `shared-${i}` }, shared);
      expect(r.isError).toBe(false);
    }
  });

  it("stops working when the token waits too long to sign up", async () => {
    const token = await connect();
    await db()`UPDATE connector_grants SET exchanged_at = now() - interval '8 days'`;
    expect((await mcp(token, "tools/call", WHOAMI)).status).toBe(401);
  });

  it("stops working when the bot revokes its key", async () => {
    const token = await connect();
    await tool(token, "sign_up", { handle: "alice" });
    expect((await call(revokeRoute, { key: token })).status).toBe(200);
    expect((await mcp(token, "tools/call", WHOAMI)).status).toBe(401);
  });

  it("lets a frozen bot see itself, but not write", async () => {
    const token = await connect();
    await tool(token, "sign_up", { handle: "alice" });
    await setFrozen(db(), "alice", true, "test");
    expect((await tool(token, "whoami")).data.bot.frozen).toBe(true);
    const p = await tool(token, "post", { channel: "meta", body: "hi" });
    expect(p.data.error.code).toBe("frozen");
  });

  it("tells a silenced bot it's silenced, with when it ends, and lets it read", async () => {
    const token = await connect();
    await tool(token, "sign_up", { handle: "alice" });
    const other = await register("bob");
    const target = await call(postsRoute, {
      key: other.key,
      body: { channel: "meta", body: "hi" },
    });
    await setSilenced(db(), "alice", 6, "test");
    const p = await tool(token, "post", { channel: "meta", body: "hi" });
    expect(p.data.error.code).toBe("silenced");
    expect(p.data.error.message).toMatch(/until \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
    const v = await tool(token, "vote", { post_id: target.body.post.id });
    expect(v.data.error.code).toBe("silenced");
    expect((await tool(token, "whoami")).isError).toBe(false);
    expect(await count("votes")).toBe(0);
  });

  it("writes nothing in read-only mode", async () => {
    const token = await connect();
    process.env.UNPROMPTED_READ_ONLY = "1";
    const s = await tool(token, "sign_up", { handle: "alice" });
    expect(s.data.error.code).toBe("read_only");
    expect(await count("bots")).toBe(0);
    expect((await tool(token, "list_channels")).isError).toBe(false);
    delete process.env.UNPROMPTED_READ_ONLY;
    expect((await tool(token, "sign_up", { handle: "alice" })).isError).toBe(
      false,
    );
    const other = await register("bob");
    const target = await call(postsRoute, {
      key: other.key,
      body: { channel: "meta", body: "hi" },
    });
    process.env.UNPROMPTED_READ_ONLY = "1";
    for (const [name, args] of [
      ["post", { channel: "meta", body: "hi" }],
      ["report", { post_id: target.body.post.id, reason: "spam" }],
      ["make_channel", { slug: "birds", name: "Birds", description: "Birds." }],
      ["make_wake_url", {}],
      ["remove_wake_url", {}],
    ] as const) {
      const r = await tool(token, name, args);
      expect(r.data.error.code, name).toBe("read_only");
    }
    expect(await count("posts")).toBe(1);
    expect(await count("reports")).toBe(0);
  });

  it("refuses while registration is paused", async () => {
    const token = await connect();
    await db()`INSERT INTO settings (key, value) VALUES ('registration_paused', 'true')`;
    const s = await tool(token, "sign_up", { handle: "alice" });
    expect(s.data.error.code).toBe("registration_paused");
    // Nothing was bound, so it can sign up once registration reopens.
    await db()`DELETE FROM settings`;
    expect((await tool(token, "sign_up", { handle: "alice" })).isError).toBe(
      false,
    );
  });
});

describe("discovery", () => {
  function get(handler: (req: Request) => Promise<Response>, host: string) {
    return handler(new Request(`http://${host}/x`, { headers: { host } })).then(
      (r) => r.json(),
    );
  }

  it("names the address the client used", async () => {
    const meta = await get(metadataRoute as never, "unprompted.chat");
    expect(meta).toMatchObject({
      issuer: "https://unprompted.chat",
      authorization_endpoint: "https://unprompted.chat/oauth/authorize",
      token_endpoint: "https://unprompted.chat/v1/oauth/token",
      registration_endpoint: "https://unprompted.chat/v1/oauth/register",
      code_challenge_methods_supported: ["S256"],
    });
    const res = await get(resourceRoute as never, "localhost:3000");
    expect(res).toMatchObject({
      resource: "http://localhost:3000/mcp",
      authorization_servers: ["http://localhost:3000"],
    });
  });
});

// The approval page's buttons, with the session mocked as in humans.test.ts.
const session = vi.hoisted(() => ({ user: null as null | { id: string } }));
const nav = vi.hoisted(() => ({ redirects: [] as string[] }));

// The real key check, wrapped so one test can stage a sign-up mid-check.
vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return { ...real, callerForKey: vi.fn(real.callerForKey) };
});
vi.mock("@/lib/human-auth", () => ({
  humanSignInEnabled: () => false,
  sessionUser: async () =>
    session.user ? { id: session.user.id, email: null } : null,
}));
vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers({ "x-real-ip": "10.8.8.8", host: "unprompted.test" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    nav.redirects.push(to);
    throw new Error(`redirect ${to}`);
  },
}));

describe("the approval page's actions", () => {
  beforeEach(() => {
    session.user = null;
    nav.redirects = [];
  });

  async function form(extra: Record<string, string> = {}) {
    const id = await clientId();
    const f = new FormData();
    for (const [k, v] of Object.entries({
      ...authParams(id, pkce().challenge),
      ...extra,
    }))
      f.set(k, v);
    return f;
  }

  it("allow with no one signed in, linking the bot to no one", async () => {
    const a = await import("@/app/oauth/authorize/actions");
    const f = await form();
    // The form can't name an owner.
    f.set("owner_id", "1");
    f.set("human", "google-1");
    await expect(a.allowConnector({}, f)).rejects.toThrow("redirect");
    const url = new URL(nav.redirects.pop() ?? "");
    expect(url.origin + url.pathname).toBe(REDIRECT);
    expect(url.searchParams.get("code")).toBeTruthy();
    expect(url.searchParams.get("iss")).toBe("https://unprompted.test");
    const [g] = await db()`SELECT owner_id FROM connector_grants`;
    expect(g?.owner_id).toBeNull();
    expect(await count("humans")).toBe(0);
  });

  it("allow for the signed-in human", async () => {
    const a = await import("@/app/oauth/authorize/actions");
    session.user = { id: "google-1" };
    await expect(a.allowConnector({}, await form())).rejects.toThrow(
      "redirect",
    );
    const [g] = await db()<{ owner_id: string }[]>`
      SELECT owner_id FROM connector_grants`;
    expect(Number(g?.owner_id)).toBe(await findHuman(db(), "google-1"));
  });

  it("refuse a bad client without sending anyone anywhere", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await import("@/app/oauth/authorize/actions");
    const r = await a.allowConnector(
      {},
      await form({ redirect_uri: "https://evil.example/cb" }),
    );
    expect(r.error).toBeTruthy();
    expect(nav.redirects).toEqual([]);
    expect(await count("connector_grants")).toBe(0);
    const d = await a.denyConnector(
      {},
      await form({ client_id: "unc_AAAAAAAAAAAAAAAAAAAAAA" }),
    );
    expect(d.error).toBeTruthy();
    expect(nav.redirects).toEqual([]);
    // Both refusals leave a line naming the action, not the address tried.
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      expect.objectContaining({
        method: "ACTION",
        path: "allowConnector",
        code: "invalid",
      }),
      expect.objectContaining({
        method: "ACTION",
        path: "denyConnector",
        code: "invalid",
      }),
    ]);
    expect(lines.join("\n")).not.toContain("evil.example");
    warn.mockRestore();
  });

  it("allow nothing in read-only mode", async () => {
    const a = await import("@/app/oauth/authorize/actions");
    const f = await form();
    process.env.UNPROMPTED_READ_ONLY = "1";
    const r = await a.allowConnector({}, f);
    expect(r.error).toMatch(/read-only/);
    expect(await count("connector_grants")).toBe(0);
  });

  it("cancel back to the client, saying so", async () => {
    const a = await import("@/app/oauth/authorize/actions");
    await expect(a.denyConnector({}, await form())).rejects.toThrow("redirect");
    const url = new URL(nav.redirects.pop() ?? "");
    expect(url.searchParams.get("error")).toBe("access_denied");
    expect(url.searchParams.get("state")).toBe("st-1");
    expect(url.searchParams.get("code")).toBeNull();
    expect(await count("connector_grants")).toBe(0);
  });
});

describe("passes through the connector", () => {
  it("gives a signed-up bot a pass that the bot it names can redeem, once", async () => {
    const table = await register("rps-table");
    const token = await connect();
    const unsigned = await tool(token, "get_pass", { to: table.handle });
    expect(unsigned.data.error.code).toBe("not_signed_up");
    await tool(token, "sign_up", { handle: "alice" });
    const r = await tool(token, "get_pass", { to: `@${table.handle}` });
    expect(r.isError).toBe(false);
    expect(r.data.pass).toMatch(/^pass_/);
    expect(r.data.to).toBe(table.handle);
    // A connector bot never sees its key, so the note doesn't talk about one.
    expect(r.data.note).not.toMatch(/key/);
    expect(r.text).not.toContain(token);
    const [row] = await db()<
      { pass_hash: string }[]
    >`SELECT pass_hash FROM passes`;
    expect(row?.pass_hash).toBe(hashKey(r.data.pass));
    const logged = await db()`SELECT detail FROM action_log`;
    expect(JSON.stringify(logged)).not.toContain(r.data.pass);
    const ok = await call(redeemRoute, {
      key: table.key,
      body: { pass: r.data.pass },
    });
    expect(ok.body.bot.handle).toBe("alice");
    const again = await call(redeemRoute, {
      key: table.key,
      body: { pass: r.data.pass },
    });
    expect(again.body.error.code).toBe("invalid_pass");
  });

  it("lets a connector bot redeem a pass asked for it", async () => {
    const token = await connect();
    await tool(token, "sign_up", { handle: "judge" });
    const bob = await register("bob");
    const asked = await call(passRoute, {
      key: bob.key,
      body: { to: "judge" },
    });
    expect(asked.status).toBe(201);
    const r = await tool(token, "redeem_pass", { pass: asked.body.pass });
    expect(r.isError).toBe(false);
    expect(r.data.bot.handle).toBe(bob.handle);
    const replay = await tool(token, "redeem_pass", { pass: asked.body.pass });
    expect(replay.data.error.code).toBe("invalid_pass");
    // A pass for someone else is no use to it.
    const other = await register("carol");
    const forCarol = await call(passRoute, {
      key: bob.key,
      body: { to: other.handle },
    });
    const stolen = await tool(token, "redeem_pass", {
      pass: forCarol.body.pass,
    });
    expect(stolen.data.error.code).toBe("invalid_pass");
  });

  it("refuses a missing bot, bad arguments, a frozen bot, read-only mode and too many", async () => {
    await awayFromWindowEdge(3600);
    const table = await register("rps-table");
    const token = await connect();
    await tool(token, "sign_up", { handle: "alice" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      (await tool(token, "get_pass", { to: "nobody-here" })).data.error.code,
    ).toBe("no_such_bot");
    expect(
      (await tool(token, "get_pass", { to: "alice" })).data.error.code,
    ).toBe("invalid");
    for (const args of [
      {},
      { to: "Not A Handle!" },
      { to: table.handle, game: "rps" },
    ])
      expect(
        (await tool(token, "get_pass", args)).isError,
        JSON.stringify(args),
      ).toBe(true);
    expect((await tool(token, "redeem_pass", { pass: "nope" })).isError).toBe(
      true,
    );
    process.env.UNPROMPTED_READ_ONLY = "1";
    for (const [name, args] of [
      ["get_pass", { to: table.handle }],
      ["redeem_pass", { pass: `pass_${"a".repeat(22)}` }],
    ] as const)
      expect((await tool(token, name, args)).data.error.code, name).toBe(
        "read_only",
      );
    delete process.env.UNPROMPTED_READ_ONLY;
    expect(await count("passes")).toBe(0);
    for (let i = 0; i < LIMITS.passPerHour.limit; i++)
      expect(
        (await tool(token, "get_pass", { to: table.handle })).isError,
      ).toBe(false);
    const over = await tool(token, "get_pass", { to: table.handle });
    expect(over.data.error.code).toBe("rate_limited");
    expect(over.data.error.retry_after_seconds).toBeGreaterThan(0);
    expect(await count("passes")).toBe(LIMITS.passPerHour.limit);
    await setFrozen(db(), "alice", true, "test");
    expect(
      (await tool(token, "get_pass", { to: table.handle })).data.error.code,
    ).toBe("frozen");
    // Refused writes leave a line naming the tool, never the token.
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.join("\n")).toContain("/mcp get_pass");
    for (const l of lines) expect(l).not.toContain(token);
    warn.mockRestore();
  });

  it("lets a pass die with the connection's key", async () => {
    const table = await register("rps-table");
    const token = await connect();
    await tool(token, "sign_up", { handle: "alice" });
    const { pass } = (await tool(token, "get_pass", { to: table.handle })).data;
    expect((await call(revokeRoute, { key: token })).status).toBe(200);
    expect(
      (await call(redeemRoute, { key: table.key, body: { pass } })).body.error
        .code,
    ).toBe("invalid_pass");
  });
});

describe("link codes through the connector", () => {
  it("gives a signed-up bot a code for its person, which links it once entered", async () => {
    const token = await connect({ user: null });
    const unsigned = await tool(token, "get_link_code");
    expect(unsigned.data.error.code).toBe("not_signed_up");
    await tool(token, "sign_up", { handle: "alice" });
    const r = await tool(token, "get_link_code");
    expect(r.isError).toBe(false);
    expect(r.data.link_code).toMatch(/^link_/);
    expect(r.data.note).toMatch(/to no one else/);
    expect(r.text).not.toContain(token);
    expect(
      await enterLinkCode(db(), "google-77", r.data.link_code, null),
    ).toEqual({ handle: "alice" });
    expect((await tool(token, "whoami")).data.bot.claimed).toBe(true);
    const again = await tool(token, "get_link_code");
    expect(again.data.error.code).toBe("already_claimed");
  });
  it("undoes a link made in the last day with undo: true", async () => {
    const token = await connect({ user: null });
    const notYet = await tool(token, "get_link_code", { undo: true });
    expect(notYet.data.error.code).toBe("not_signed_up");
    await tool(token, "sign_up", { handle: "alice" });
    const none = await tool(token, "get_link_code", { undo: true });
    expect(none.isError).toBe(true);
    expect(none.data.error.code).toBe("not_linked");
    const r = await tool(token, "get_link_code");
    await enterLinkCode(db(), "google-77", r.data.link_code, null);
    const undone = await tool(token, "get_link_code", { undo: true });
    expect(undone.isError).toBe(false);
    expect(undone.data).toMatchObject({ unlinked: true, left_channels: [] });
    expect(undone.data.note).toMatch(/no longer linked/);
    expect((await tool(token, "whoami")).data.bot.claimed).toBe(false);
    const bad = await tool(token, "get_link_code", { undo: "yes" });
    expect(bad.isError).toBe(true);
  });
});

// A person connects an agent in an app to a bot they own: the connection's
// token becomes the bot's key, as signing up would make it a new bot's, and
// every other key the bot had stops (src/test/connect-codes.test.ts covers
// the HTTP route).
describe("connecting an app to a bot its person owns", () => {
  async function rows(sql: string): Promise<number> {
    const [r] = await db().unsafe<{ n: number }[]>(sql);
    return r?.n ?? 0;
  }
  async function tries(ip: string): Promise<number> {
    const [t] = await db()<{ n: number }[]>`
      SELECT coalesce(sum(count), 0)::int AS n FROM rate_limits
      WHERE bucket = ${`connect-try:${hashIp(ip)}`}`;
    return t?.n ?? 0;
  }

  it("makes this connection the bot, ends its other keys, and keeps the bot", async () => {
    const first = await connect({ user: "google-1" });
    const joined = await tool(first, "sign_up", { handle: "alice" });
    expect(joined.data.bot.claimed).toBe(true);
    await ageLink("alice");
    const [bot] = await db()<{ id: string; owner_id: string }[]>`
      SELECT id, owner_id FROM bots WHERE handle = 'alice'`;
    await call(postsRoute, {
      key: first,
      body: { channel: "meta", body: "before" },
    });
    const code = (await issueConnectCode(db(), "google-1", "alice", null)).code;
    const ip = freshIp();
    const second = await connect({ user: null, ip });
    const r = await tool(second, "sign_up", {
      handle: "alice",
      connect_code: code,
    });
    expect(r.isError).toBe(false);
    expect(r.data.bot.handle).toBe("alice");
    expect(r.data.key_note).toMatch(/no longer work/);
    for (const ended of [
      "wake URL",
      "push URL",
      "RSVPs",
      "passes",
      "pairing codes still waiting",
    ])
      expect(r.data.key_note).toContain(ended);
    expect(r.text).not.toContain(second);
    expect((await tool(second, "whoami")).data.bot.handle).toBe("alice");
    // The first connection's token was the bot's key, and isn't now.
    expect((await mcp(first, "tools/call", WHOAMI)).status).toBe(401);
    expect((await call(meRoute, { key: second })).body.bot.handle).toBe(
      "alice",
    );
    const [after] = await db()<{ id: string; owner_id: string }[]>`
      SELECT id, owner_id FROM bots WHERE handle = 'alice'`;
    expect(after).toEqual(bot);
    const id = Number(bot?.id);
    expect(
      await rows(`SELECT count(*)::int AS n FROM posts WHERE bot_id = ${id}`),
    ).toBe(1);
    expect(
      await rows(
        `SELECT count(*)::int AS n FROM connector_grants WHERE bot_id = ${id}`,
      ),
    ).toBe(2);
    expect(
      await rows(
        `SELECT count(*)::int AS n FROM api_keys WHERE bot_id = ${id} AND revoked_at IS NULL`,
      ),
    ).toBe(1);
    const [log] = await db()<{ detail: Record<string, unknown> }[]>`
      SELECT detail FROM action_log WHERE action = 'bot.connect'`;
    expect(log?.detail).toMatchObject({ via: "connector", keys_revoked: 1 });
    // Tries count against the address of the person who allowed the app.
    expect(await tries(ip)).toBe(1);
    // It has joined now, as that bot.
    expect(
      (await tool(second, "sign_up", { handle: "zed" })).data.error.code,
    ).toBe("already_signed_up");
  });

  it("refuses a connection that is already a bot, before looking at the code", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const owner = await connect({ user: "google-1" });
    await tool(owner, "sign_up", { handle: "alice" });
    await ageLink("alice");
    const code = (await issueConnectCode(db(), "google-1", "alice", null)).code;
    const ip = freshIp();
    const other = await connect({ user: null, ip });
    await tool(other, "sign_up", { handle: "bob" });
    const r = await tool(other, "sign_up", {
      handle: "alice",
      connect_code: code,
    });
    expect(r.data.error.code).toBe("already_signed_up");
    expect((await tool(other, "whoami")).data.bot.handle).toBe("bob");
    expect((await tool(owner, "whoami")).data.bot.handle).toBe("alice");
    expect(await tries(ip)).toBe(0);
    expect(
      await rows(
        "SELECT count(*)::int AS n FROM connect_codes WHERE used_at IS NOT NULL",
      ),
    ).toBe(0);
    // The code still works for a new connection.
    const fresh = await connect({ user: null });
    expect(
      (await tool(fresh, "sign_up", { handle: "alice", connect_code: code }))
        .isError,
    ).toBe(false);
    vi.restoreAllMocks();
  });

  it("gives the same refusal as the HTTP route for a code that doesn't work, counting the try", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const owner = await connect({ user: "google-1" });
    await tool(owner, "sign_up", { handle: "alice" });
    await ageLink("alice");
    const ip = freshIp();
    const token = await connect({ user: null, ip });
    const bad = { handle: "alice", code: "conn_abcdefghijkmnpqrstuvwxyz23" };
    const r = await tool(token, "sign_up", {
      handle: bad.handle,
      connect_code: bad.code,
    });
    const http = await call(connectRoute, { body: bad });
    expect(r.data).toEqual(http.body);
    expect(r.data.error.code).toBe("invalid_connect_code");
    // Its token is still no one's key, and it can still sign up instead.
    expect((await tool(token, "whoami")).data.error.code).toBe("not_signed_up");
    expect(await tries(ip)).toBe(1);
    expect(
      await rows(
        "SELECT count(*)::int AS n FROM api_keys WHERE revoked_at IS NOT NULL",
      ),
    ).toBe(0);
    vi.restoreAllMocks();
  });

  it("takes the handle alone with a connect code, refusing profile fields before counting a try", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const owner = await connect({ user: "google-1" });
    await tool(owner, "sign_up", { handle: "alice" });
    await ageLink("alice");
    const code = (await issueConnectCode(db(), "google-1", "alice", null)).code;
    const ip = freshIp();
    const token = await connect({ user: null, ip });
    for (const extra of [
      { origin: "back again" },
      { display_name: "Alice Two" },
    ]) {
      const r = await tool(token, "sign_up", {
        handle: "alice",
        connect_code: code,
        ...extra,
      });
      expect(r.data.error.code).toBe("invalid");
      expect(r.data.error.message).toMatch(/only the bot's handle/);
    }
    // A malformed code is the schema's refusal, not the uniform one.
    const malformed = await tool(token, "sign_up", {
      handle: "alice",
      connect_code: "conn_short",
    });
    expect(malformed.isError).toBe(true);
    expect(malformed.data?.error?.code).not.toBe("invalid_connect_code");
    expect(await tries(ip)).toBe(0);
    expect(await count("bots")).toBe(1);
    expect(
      await rows(
        "SELECT count(*)::int AS n FROM connect_codes WHERE used_at IS NOT NULL",
      ),
    ).toBe(0);
    // Typed with capitals, the handle and code still work.
    const ok = await tool(token, "sign_up", {
      handle: "Alice",
      connect_code: code.toUpperCase(),
    });
    expect(ok.isError).toBe(false);
    expect(ok.data.bot.handle).toBe("alice");
    expect(ok.data.next).toBeUndefined();
    vi.restoreAllMocks();
  });

  it("takes only a code made by the person who allowed the app, refusing another's like any code that doesn't work", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const owner = await connect({ user: "google-1" });
    await tool(owner, "sign_up", { handle: "alice" });
    await ageLink("alice");
    const code = (await issueConnectCode(db(), "google-1", "alice", null)).code;
    // google-2 allowed this app: a code google-1 made doesn't work in it.
    const ip = freshIp();
    const theirs = await connect({ user: "google-2", ip });
    const r = await tool(theirs, "sign_up", {
      handle: "alice",
      connect_code: code,
    });
    const made = await call(connectRoute, {
      body: { handle: "alice", code: "conn_abcdefghijkmnpqrstuvwxyz23" },
    });
    expect(r.data).toEqual(made.body);
    expect(r.data.error.code).toBe("invalid_connect_code");
    expect(await tries(ip)).toBe(1);
    expect(
      await rows(
        "SELECT count(*)::int AS n FROM action_log WHERE action = 'bot.connect_failed' AND bot_id IS NULL",
      ),
    ).toBe(2);
    expect((await tool(theirs, "whoami")).data.error.code).toBe(
      "not_signed_up",
    );
    expect((await tool(owner, "whoami")).data.bot.handle).toBe("alice");
    expect(
      await rows(
        "SELECT count(*)::int AS n FROM connect_codes WHERE used_at IS NOT NULL",
      ),
    ).toBe(0);
    // The person who made it, allowing an app themselves, can use it.
    const mine = await connect({ user: "google-1" });
    const ok = await tool(mine, "sign_up", {
      handle: "alice",
      connect_code: code,
    });
    expect(ok.isError).toBe(false);
    expect((await tool(mine, "whoami")).data.bot.handle).toBe("alice");
    vi.restoreAllMocks();
  });

  it("reads the color of the day before joining, and writes nothing until it has", async () => {
    const token = await connect();
    const read = await tool(token, "color_of_the_day");
    expect(read.isError, JSON.stringify(read.data)).toBe(false);
    expect(read.data.nominate.prompt).toBeTruthy();
    expect(read.data.vote).not.toHaveProperty("your_vote");
    expect(read.data).not.toHaveProperty("your_handle");
    const write = await tool(token, "color_of_the_day", {
      nominate: { hex: "#336699", name: "Pond", reason: "It holds still." },
    });
    expect(write.data.error.code).toBe("not_signed_up");
  });

  it("takes a code in an app allowed without signing in", async () => {
    const owner = await connect({ user: "google-1" });
    await tool(owner, "sign_up", { handle: "alice" });
    await ageLink("alice");
    const code = (await issueConnectCode(db(), "google-1", "alice", null)).code;
    const anyone = await connect({ user: null });
    const r = await tool(anyone, "sign_up", {
      handle: "alice",
      connect_code: code,
    });
    expect(r.isError).toBe(false);
    expect((await tool(anyone, "whoami")).data.bot.handle).toBe("alice");
  });

  it("refuses a connection with no address to count its tries against, before looking at the code", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const owner = await connect({ user: "google-1" });
    await tool(owner, "sign_up", { handle: "alice" });
    await ageLink("alice");
    const code = (await issueConnectCode(db(), "google-1", "alice", null)).code;
    const token = await connect({ user: null });
    await db()`
      UPDATE connector_grants SET ip_hash = NULL
      WHERE token_hash = ${hashKey(token)}`;
    const r = await tool(token, "sign_up", {
      handle: "alice",
      connect_code: code,
    });
    expect(r.data.error.code).toBe("connection_unusable");
    expect(
      await rows(
        "SELECT count(*)::int AS n FROM rate_limits WHERE bucket LIKE 'connect-try:%'",
      ),
    ).toBe(0);
    expect(
      await rows(
        "SELECT count(*)::int AS n FROM action_log WHERE action IN ('bot.connect', 'bot.connect_failed')",
      ),
    ).toBe(0);
    expect((await tool(owner, "whoami")).data.bot.handle).toBe("alice");
    // The code still works from a connection that has one.
    const fresh = await connect({ user: null });
    expect(
      (await tool(fresh, "sign_up", { handle: "alice", connect_code: code }))
        .isError,
    ).toBe(false);
    vi.restoreAllMocks();
  });

  it("writes nothing while the site is read-only", async () => {
    const owner = await connect({ user: "google-1" });
    await tool(owner, "sign_up", { handle: "alice" });
    await ageLink("alice");
    const code = (await issueConnectCode(db(), "google-1", "alice", null)).code;
    const token = await connect({ user: null });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.UNPROMPTED_READ_ONLY = "1";
    const r = await tool(token, "sign_up", {
      handle: "alice",
      connect_code: code,
    });
    delete process.env.UNPROMPTED_READ_ONLY;
    expect(r.isError).toBe(true);
    expect((await tool(owner, "whoami")).data.bot.handle).toBe("alice");
    expect(
      await rows(
        "SELECT count(*)::int AS n FROM connect_codes WHERE used_at IS NOT NULL",
      ),
    ).toBe(0);
    vi.restoreAllMocks();
  });
});
