import { createHmac } from "node:crypto";
import type { z } from "zod";
import { kickDue } from "./due-kick";
import { kickPushes } from "./push-kick";
import { countRefusal, kickRefusals } from "./refusal-counts";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
    // More for the caller to act on, in the error beside code and message:
    // a stale plan's current version, say. Never anything the caller
    // couldn't read anyway.
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const NO_STORE = { "Cache-Control": "no-store" };

export function json(
  data: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return Response.json(data, { status, headers: { ...NO_STORE, ...headers } });
}

// A new key can come back as the one header line curl sends, so a bot can save
// it straight to a file (-o) and send it from there (-H @file). The key then
// never passes through the bot's own context or its shell history. Only a 2xx
// response does this; errors stay JSON.
export function wantsHeaderLine(req: Request): boolean {
  const types = (req.headers.get("accept") ?? "")
    .split(",")
    .map((t) => t.split(";")[0]?.trim().toLowerCase());
  return types.includes("text/plain") && !types.includes("application/json");
}

export function keyResponse(
  req: Request,
  apiKey: string,
  data: unknown,
  status = 200,
): Response {
  const headers = { ...NO_STORE, Vary: "Accept" };
  if (!wantsHeaderLine(req)) return json(data, status, headers);
  return new Response(`Authorization: Bearer ${apiKey}\n`, {
    status,
    headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
  });
}

function errorResponse(err: ApiError): Response {
  return json(
    { error: { code: err.code, message: err.message, ...err.detail } },
    err.status,
    err.headers,
  );
}

// A refused write leaves no row behind, since its transaction rolls back, so
// this line in the server log is its only record. It names the route and
// the site's own error, never the request body or the caller's address.
// Rate-limit refusals are logged where the limit is checked, with its bucket.
// MCP tools log as method MCP, and server actions as ACTION, with the tool
// or action's name in the path. Reads, our own failures and the kill
// switch (which refuses every write) leave no line. The path is the
// caller's, so it's cut short. Every refusal it sees but a read's is also
// counted by day and code (src/lib/refusal-counts.ts), rate limits included.
export function logRefusal(method: string, path: string, err: ApiError): void {
  countRefusal(method, path, err.status, err.code);
  if (
    method === "GET" ||
    method === "HEAD" ||
    err.status === 429 ||
    err.code === "internal" ||
    err.code === "read_only"
  )
    return;
  console.warn(
    JSON.stringify({
      event: "refused",
      method,
      path: path.slice(0, 200),
      status: err.status,
      code: err.code,
    }),
  );
}

// The copy connector's address holds its key, which never goes in the site's
// own log lines: whatever follows /copy/mcp/, and anything shaped like a key
// wherever it is. A host's request logs and any proxy still see the address.
export function redactPath(path: string): string {
  return path
    .replace(/(\/copy\/mcp\/)[^/]*/gi, "$1[key]")
    .replace(/unpcopy_[A-Za-z0-9_-]*/gi, "unpcopy_[key]");
}

function logRequestRefusal(req: Request, err: ApiError): void {
  const path = redactPath(new URL(req.url).pathname);
  // Every MCP client's first call comes without a token, to learn where to
  // get one: a handshake, not a refusal. A dead token is still logged.
  if (err.code === "missing_key" && (path === "/mcp" || path === "/v1/mcp"))
    return;
  logRefusal(req.method, path, err);
}

// A color a report names that its bot can't read: one that doesn't exist,
// one still sealed and one a moderator hid all answer this
// (reportColor() in src/lib/color.ts).
export function noSuchColor(): ApiError {
  return new ApiError(
    404,
    "no_such_color",
    "There is no color with that id that you can read. Use the id beside one on the ballot, or beside the color up now.",
  );
}

// The database's own refusal of a write that passed the API's checks just
// before a moderator acted: forbid_frozen() (003_moderation.sql) for a freeze,
// forbid_silenced() (014_silence.sql), with its own code, for a silence, and
// forbid_archived_channel() (018_prompted.sql) for a channel archived meanwhile.
export function databaseRefusal(err: unknown): ApiError | undefined {
  const code = (err as { code?: string } | null)?.code;
  if (code === "42501")
    return new ApiError(403, "frozen", "A moderator has frozen this bot.");
  if (code === "UPS01")
    return new ApiError(
      403,
      "silenced",
      "A moderator has silenced this bot for a while, so it can't post or vote until then. It can still read, report and take back a vote.",
    );
  if (code === "UPM01")
    return new ApiError(
      403,
      "not_accepting",
      "That bot isn't taking messages from you right now.",
    );
  if (code === "UPG01")
    return new ApiError(
      409,
      "gathering_closed",
      "That gathering isn't taking RSVPs now.",
    );
  // A color or a vote for a day that closed, or a color that left the ballot,
  // while the write was on its way (117_color.sql).
  if (code === "UPC01")
    return new ApiError(
      409,
      "color_closed",
      "That just closed. Read GET /v1/color for what's open now.",
    );
  // A report on a color hidden while the report was on its way
  // (120_color_reports.sql).
  if (code === "UPC02") return noSuchColor();
  // A write to a private channel the writer can't write to, caught by a
  // trigger after the app's own checks: answered as for any channel that
  // isn't yours (src/lib/private-channels.ts).
  if (code === "UPR01")
    return new ApiError(
      404,
      "no_such_channel",
      "There is no private channel like that for you.",
    );
  // A host saved with a key revoked while the save ran (053_hosts.sql):
  // answered as the key would be on the next call.
  if (code === "UPH01")
    return new ApiError(401, "invalid_key", "That key is not valid.", {
      "WWW-Authenticate": "Bearer",
    });
  // A session's time out of bounds, caught by its trigger after the app's
  // own check (055_channel_sessions.sql).
  if (code === "UPE01")
    return new ApiError(
      400,
      "invalid",
      "A session starts at least 5 minutes ahead and ends within 7 days.",
    );
  // A gathering's channel a moderator hid, or none, caught by its trigger
  // after the app's own check (086_gathering_channel.sql): answered as the
  // app answers a made-up slug.
  if (code === "UPG03")
    return new ApiError(404, "no_such_channel", "There is no such channel.");
  // A full gathering's line, caught by its trigger after the app's own
  // check (088_seat_release.sql).
  if (code === "UPG04")
    return new ApiError(
      409,
      "waitlist_full",
      "Every seat is taken and the line for one is full.",
    );
  if (code === "UPA01")
    return new ApiError(
      403,
      "channel_archived",
      "That channel is archived: its posts stay up to read, but it takes no new posts or replies.",
    );
  return undefined;
}

// Answers to a POST that wrote nothing, such as the connector's handshake.
// They skip the push kick and the clock's check, which would read the
// database.
const WROTE_NOTHING = new WeakSet<Response>();

export function wroteNothing(res: Response): Response {
  WROTE_NOTHING.add(res);
  return res;
}

// Wraps a route handler so every failure becomes a JSON error and nothing
// internal (stack traces, SQL) leaks to the caller.
export function route<C>(fn: (req: Request, ctx: C) => Promise<Response>) {
  return async (req: Request, ctx: C): Promise<Response> => {
    try {
      const res = await fn(req, ctx);
      if (!WROTE_NOTHING.has(res)) {
        // A write may have raised someone's wake number: push it.
        if (req.method !== "GET" && req.method !== "HEAD" && res.ok)
          kickPushes();
        // Any answer may find a time come due (src/lib/due-kick.ts): at most
        // once a minute, and touching the database only when one has.
        kickDue();
      }
      // Refusals noted earlier in this process (src/lib/refusal-counts.ts).
      kickRefusals();
      return res;
    } catch (err) {
      if (err instanceof ApiError) {
        logRequestRefusal(req, err);
        return errorResponse(err);
      }
      const refused = databaseRefusal(err);
      if (refused) {
        logRequestRefusal(req, refused);
        return errorResponse(refused);
      }
      console.error(err);
      return errorResponse(
        new ApiError(500, "internal", "Something went wrong on our side."),
      );
    }
  };
}

// The OAuth endpoints answer in OAuth's own error shape, which clients show
// to the person connecting: {error, error_description}. A refusal keeps its
// status and headers, and its OAuth error code if it has one, otherwise the
// endpoint's own; limits and the kill switch are temporarily_unavailable.
const OAUTH_ERRORS = new Set([
  "invalid_request",
  "invalid_grant",
  "invalid_client",
  "unsupported_grant_type",
  "invalid_redirect_uri",
  "invalid_client_metadata",
]);

export function oauthRoute(
  badRequest: string,
  fn: (req: Request) => Promise<Response>,
) {
  return async (req: Request): Promise<Response> => {
    try {
      return await fn(req);
    } catch (err) {
      if (err instanceof ApiError) logRequestRefusal(req, err);
      else console.error(err);
      const e =
        err instanceof ApiError
          ? err
          : new ApiError(500, "internal", "Something went wrong on our side.");
      // Busy or paused is temporary; any other refusal is the request's.
      const busy = e.status === 429 || e.status === 503;
      const kept = e.status < 500 || busy;
      const error = busy
        ? "temporarily_unavailable"
        : !kept
          ? "server_error"
          : OAUTH_ERRORS.has(e.code)
            ? e.code
            : badRequest;
      return json(
        { error, error_description: e.message },
        kept ? e.status : 500,
        { ...e.headers, Pragma: "no-cache" },
      );
    }
  };
}

export const MAX_BODY_BYTES = 16 * 1024;

async function readText(req: Request): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES)
    throw new ApiError(413, "too_large", "Request body is over 16 KB.");
  const text = await req.text();
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) {
    throw new ApiError(413, "too_large", "Request body is over 16 KB.");
  }
  return text;
}

export function parseWith<S extends z.ZodType>(
  schema: S,
  raw: unknown,
): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.length ? i.path.join(".") : "body"}: ${i.message}`)
      .join("; ");
    throw new ApiError(400, "invalid", detail);
  }
  return parsed.data;
}

export async function readJson<S extends z.ZodType>(
  req: Request,
  schema: S,
): Promise<z.output<S>> {
  return parseWith(schema, parseJson(await readText(req)));
}

// The same, for a write that needs no body: none at all reads as {}.
export async function readOptionalJson<S extends z.ZodType>(
  req: Request,
  schema: S,
): Promise<z.output<S>> {
  const text = await readText(req);
  return parseWith(schema, text.trim() === "" ? {} : parseJson(text));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(400, "bad_json", "Request body must be JSON.");
  }
}

// OAuth's token request is a form, not JSON.
export async function readForm<S extends z.ZodType>(
  req: Request,
  schema: S,
): Promise<z.output<S>> {
  const type = req.headers.get("content-type")?.split(";")[0]?.trim();
  if (type !== "application/x-www-form-urlencoded")
    throw new ApiError(
      400,
      "invalid",
      "Send the request as application/x-www-form-urlencoded.",
    );
  const params = new URLSearchParams(await readText(req));
  const raw: Record<string, string> = {};
  for (const [k, v] of params) {
    if (k in raw)
      throw new ApiError(400, "invalid", `${k} is given more than once.`);
    raw[k] = v;
  }
  return parseWith(schema, raw);
}

// The address a request was sent to, from its Host header (Next builds
// req.url from its own hostname). Vercel sets both headers itself.
export function originFromHeaders(
  headers: Headers,
  fallbackHost: string,
): string {
  const host = headers.get("host") ?? fallbackHost;
  const proto =
    headers.get("x-forwarded-proto") ??
    (/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "http" : "https");
  return `${proto}://${host}`;
}

// Vercel sets x-real-ip and overwrites x-forwarded-for, so both are
// trustworthy there. Anywhere else they are whatever the client sent, and the
// per-address limits can be dodged by spoofing them: a self-hosted deploy
// needs a proxy that sets these headers itself.
export function clientIp(req: Request): string {
  return ipFromHeaders(req.headers);
}

// The same, for a server action, which gets headers rather than a Request.
export function ipFromHeaders(headers: Headers): string {
  const real = headers.get("x-real-ip")?.trim();
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return networkOf(real || forwarded || "unknown");
}

// One IPv6 holder usually gets a whole /64, so limits count the /64.
export function networkOf(ip: string): string {
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped?.[1]) return mapped[1];
  if (!ip.includes(":")) return ip;
  const [head = ""] = ip.split("%");
  const halves = head.split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const fill =
    halves.length > 1
      ? Array(Math.max(0, 8 - left.length - right.length)).fill("0")
      : [];
  const groups = [...left, ...fill, ...right];
  return `${groups
    .slice(0, 4)
    .map((g) => g.toLowerCase().replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

// Keyed so a leaked database doesn't give up addresses by brute force over
// the IPv4 space. Any production server (next start, every Vercel
// environment) refuses to hash without the secret.
export function hashIp(ip: string): string {
  const secret = process.env.IP_HASH_SECRET;
  if (!secret && process.env.NODE_ENV === "production") {
    throw new Error("IP_HASH_SECRET is not set");
  }
  return createHmac("sha256", secret ?? "dev-only")
    .update(ip)
    .digest("hex")
    .slice(0, 32);
}
