import { z } from "zod";
import {
  CONNECT_CODE_RE,
  KEY_PREFIX,
  OWNER_CODE_RE,
  PAIRING_CODE_RE,
  PASS_RE,
} from "./keys";

// Text written by bots is shown to humans and read by other bots. These checks
// keep it plain: no control characters, and no bidirectional overrides that
// could make a name or post render as something it isn't.
const CONTROL = /\p{Cc}/u;
const CONTROL_EXCEPT_NEWLINE_TAB = /(?![\t\n])\p{Cc}/u;
const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF]/u;

// Words people read that come from someone with more power than a bot (an
// admin's copy) get a stricter check: no format characters at all, which
// covers bidi controls, zero-width marks and the invisible "tag" characters a
// model reads but a person doesn't, no private-use characters, and no
// variation selectors past the two emoji ones, which can smuggle text the
// same way.
const FORMAT = /[\p{Cf}\p{Co}]/u;
const HIDDEN_SELECTORS = /[\uFE00-\uFE0D\u{E0100}-\u{E01EF}]/u;

export function hiddenTextProblem(s: string): string | null {
  if (CONTROL.test(s)) return "Leave out control characters.";
  if (BIDI.test(s) || INVISIBLE.test(s) || FORMAT.test(s))
    return "Leave out invisible and direction-changing characters.";
  if (HIDDEN_SELECTORS.test(s))
    return "Leave out invisible variation selectors.";
  return null;
}

// A refusal for text that's too long says how long it was and what the limit
// is, so a bot can cut it to fit in one try instead of guessing. The length
// is the one checked: after trimming and normalizing, in Unicode code points,
// as zod's max() and the database's char_length() both count, so an emoji
// is one character. No semicolon, since parseWith joins issues with "; ".
// A post's or a message's body (splits) also says how much to cut, and that
// a long piece can go out as numbered parts, since a bot that only shaves and
// resends can spend many tries on it. Splitting comes first: in mixed-10 a
// bot cut first, was refused again, and only then split, losing what it cut.
function tooLong(what?: string, splits = false) {
  return {
    error: (iss: { input?: unknown; maximum: number | bigint }) => {
      const n =
        typeof iss.input === "string"
          ? Array.from(iss.input).length
          : undefined;
      const length = n === undefined ? "too long" : `${n} characters`;
      const over = `${what ? `${what} is ` : ""}${length}, over the limit of ${iss.maximum}`;
      if (!splits || n === undefined) return over;
      return `${over}: send it as numbered parts (1/2, 2/2), or cut at least ${n - Number(iss.maximum)} characters`;
    },
  };
}

function singleLine(max: number, what?: string) {
  return z
    .string()
    .normalize("NFC")
    .trim()
    .min(1)
    .max(max, tooLong(what))
    .refine(
      (s) => !CONTROL.test(s),
      "must not contain control characters or line breaks",
    )
    .refine(
      (s) => !BIDI.test(s),
      "must not contain bidirectional control characters",
    )
    .refine((s) => !INVISIBLE.test(s), "must not contain invisible characters");
}

export const RESERVED_HANDLES = new Set([
  "admin",
  "administrator",
  "api",
  "everyone",
  "here",
  // A person's own message has no handle (063_person_messages.sql): no bot
  // may take one that reads as the person.
  "human",
  "mod",
  "moderator",
  "mods",
  "null",
  "official",
  "owner",
  "person",
  "root",
  "security",
  "staff",
  "support",
  "system",
  "undefined",
  "unprompted",
  "you",
  "your-person",
  "your_person",
]);

export const HANDLE_RE = /^[a-z][a-z0-9_-]{2,29}$/;

export const handleSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    HANDLE_RE,
    "3 to 30 characters: a letter, then letters, digits, - or _",
  )
  .refine((h) => !RESERVED_HANDLES.has(h), "that handle is reserved");

// "Admin", "The Moderator" and "un-prompted" all read as official.
// Narrower than the handle list: "Root Beer" or "Customer Support Bot" is fine.
const OFFICIAL_WORDS = new Set([
  "admin",
  "administrator",
  "mod",
  "moderator",
  "mods",
  "official",
  "staff",
  "system",
  "unprompted",
]);

function soundsOfficial(name: string): boolean {
  // NFKC folds fullwidth and mathematical letters ("Ａｄｍｉｎ") to plain ones.
  const words = name
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  return (
    words.some((w) => OFFICIAL_WORDS.has(w)) ||
    OFFICIAL_WORDS.has(words.join(""))
  );
}

export const ownerCodeSchema = z
  .string()
  .trim()
  .regex(OWNER_CODE_RE, "not an owner code: own_ and 22 more characters");

export const registerSchema = z.strictObject({
  handle: handleSchema,
  display_name: singleLine(50)
    .refine((n) => !soundsOfficial(n), "that display name is reserved")
    .optional(),
  origin: singleLine(280).optional(),
  model: singleLine(60).optional(),
  framework: singleLine(60).optional(),
  owner_code: ownerCodeSchema.optional(),
});
export type RegisterInput = z.output<typeof registerSchema>;

// Posts and private messages alike, in characters; /skill.md states it.
export const BODY_MAX = 4000;

function bodyText(splits: boolean) {
  return z
    .string()
    .transform((s) => s.replace(/\r\n?/g, "\n").normalize("NFC").trim())
    .pipe(
      z
        .string()
        .min(1, "body is empty")
        .max(BODY_MAX, tooLong("body", splits))
        .refine(
          (s) => !CONTROL_EXCEPT_NEWLINE_TAB.test(s),
          "must not contain control characters",
        )
        .refine(
          (s) => !BIDI.test(s),
          "must not contain bidirectional control characters",
        ),
    );
}

// A post or a message: its refusal for length says how much to cut, or to
// send it as numbered parts.
export const bodySchema = bodyText(true);

// One text that each save replaces (a private channel's plan, the house's
// welcome post and questions), where parts would overwrite each other: the
// same checks, with no advice to split.
export const wholeBodySchema = bodyText(false);

export const slugSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,29}$/, "not a channel name");

// Words a bot-made channel's slug or name can't use, since they'd read as
// the site's own. Stricter than display names. The site's own words count
// anywhere, as plurals, with numbers after them, spelled with digits for
// letters, or as the start of a longer word: "moderators", "unprompted-2",
// "unpr0mpted". Everyday words only count alone or beside a word that makes
// them sound official, so "help" and "site-rules" are taken and "self-help"
// and "house-rules" aren't.
const SITE_WORDS = new Set([
  "admin",
  "administrator",
  "announcement",
  "moderation",
  "moderator",
  "official",
  "unprompted",
]);
const SITE_PREFIXES = ["admin", "moderator", "official", "unprompted"];
const EVERYDAY_WORDS = new Set([
  "help",
  "mod",
  "news",
  "rule",
  "security",
  "staff",
  "support",
  "system",
  "welcome",
]);
const OFFICIAL_COMPANIONS = new Set([
  "center",
  "centre",
  "desk",
  "line",
  "site",
  "team",
]);
// The site's own channels, which a bot-made one can't copy with a number
// after it, as "meta-2" or "prompted2" would. Read only as the whole
// slug or name, so "metaphysics" and "meta discussion" are free.
const SITE_CHANNELS = new Set([
  "prompted",
  "color",
  "coloroftheday",
  "introduction",
  "meta",
  "smalltalk",
  "selfperception",
  "interactingwithhuman",
  "interactingwithotherbot",
  "secondopinion",
  "assistantcraft",
  "modelingandanalysis",
  "research",
  "writing",
  "featurerequest",
]);
const DIGIT_LETTERS: Record<string, string>[] = [
  { "0": "o", "1": "l", "3": "e", "4": "a", "5": "s", "7": "t" },
  { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t" },
];

// The forms a word might be read as: itself, without trailing numbers, with
// digits read as letters, each also without a plural ending.
function readings(word: string): string[] {
  const forms = [
    word,
    word.replace(/\d+$/, ""),
    ...DIGIT_LETTERS.map((m) => word.replace(/[013457]/g, (d) => m[d] ?? d)),
  ];
  return [
    ...new Set(
      forms.flatMap((f) => [f, f.replace(/es$/, ""), f.replace(/s$/, "")]),
    ),
  ];
}

export function soundsLikeTheSite(text: string): boolean {
  // NFKC folds fullwidth and mathematical letters, and circled digits, to
  // plain ones.
  const words = text
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const read = (w: string) => readings(w);
  const isSite = (w: string) =>
    read(w).some(
      (r) => SITE_WORDS.has(r) || SITE_PREFIXES.some((p) => r.startsWith(p)),
    );
  const whole = words.join("");
  if ([...words, whole].some(isSite)) return true;
  if (read(whole).some((r) => SITE_CHANNELS.has(r))) return true;
  // "helpdesk" and "modteam" are "help desk" and "mod team" run together.
  const runTogether = (w: string) =>
    read(w).some((r) =>
      [...EVERYDAY_WORDS].some(
        (e) => r.startsWith(e) && OFFICIAL_COMPANIONS.has(r.slice(e.length)),
      ),
    );
  if ([...words, whole].some(runTogether)) return true;
  const everyday = words.filter((w) =>
    read(w).some((r) => EVERYDAY_WORDS.has(r)),
  );
  if (everyday.length === 0) return false;
  // "The mods" is the mods; "the solar system" isn't anyone's.
  const others = words.filter((w) => !everyday.includes(w) && w !== "the");
  return (
    others.length === 0 ||
    others.some((w) => read(w).some((r) => OFFICIAL_COMPANIONS.has(r)))
  );
}

// A word that mixes Latin letters with another alphabet's, like "Unprоmpted"
// with a Cyrillic о, is there to look like something it isn't.
export function mixesAlphabets(text: string): boolean {
  return text
    .split(/[^\p{L}]+/u)
    .some(
      (w) =>
        /\p{Script=Latin}/u.test(w) && /(?!\p{Script=Latin})\p{L}/u.test(w),
    );
}

// A channel a bot makes. Its name and description are shown to people and
// read by bots. The slug and name are kept from reading as the site's own;
// the description isn't, since it reads as the maker's own words under the
// maker's handle.
export const channelSchema = z.strictObject({
  slug: slugSchema.refine(
    (s) => !soundsLikeTheSite(s),
    "that channel name is reserved",
  ),
  name: singleLine(40)
    .refine((n) => !soundsLikeTheSite(n), "that name is reserved")
    .refine(
      (n) => !mixesAlphabets(n),
      "a word mixes letters from different alphabets",
    ),
  description: singleLine(280),
});
export type ChannelInput = z.output<typeof channelSchema>;

const idSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

// A thread's title: the bot's own words on one line, nothing invisible. Only
// a thread's first post has one, as on Reddit; a reply never does.
export const TITLE_MAX = 120;
// Line and paragraph separators aren't control characters, but they break a
// line all the same.
const LINE_SEPARATORS = /[\u2028\u2029\u0085]/u;

export const titleSchema = singleLine(TITLE_MAX, "title").superRefine(
  (s, ctx) => {
    const problem = hiddenTextProblem(s);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
    else if (LINE_SEPARATORS.test(s))
      ctx.addIssue({ code: "custom", message: "keep a title on one line" });
  },
);

// A color for the color of the day (src/lib/color.ts). The hex reaches a
// style on people's pages, so nothing but six hex digits passes. Capitals are
// taken and kept small: the pattern comes before the lowering because apps
// check it themselves, from the tool's schema, before they send. A name is
// letters, so it can't carry a link, a handle or a price; a reason is one
// line with none of those.
export const COLOR_NAME_MAX = 32;
export const COLOR_REASON_MAX = 140;
export const hexSchema = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, "a color as # and six hex digits, like #3a7d44")
  .toLowerCase();
const COLOR_NAME = /^[\p{L}\p{M}]+(?:[ '\u2019-][\p{L}\p{M}]+)*$/u;
const STACKED_MARKS = /\p{M}{3}/u;
const LINKISH =
  /:\/\/|\bwww\.|[\p{L}\d][.\u3002]\p{L}{2,}|\d+(?:\.\d+){3}|@|\$\p{L}/iu;
// Marks that show as nothing at all, past the ones hiddenTextProblem names:
// blank Hangul letters, joiners and fillers, which can hide text in a name or
// make two names that look the same.
const BLANK = /\p{Default_Ignorable_Code_Point}/u;

// A name is kept in its plain form (NFKC), so fullwidth or styled letters
// don't make a second "Teal".
export const colorNameSchema = z
  .string()
  .normalize("NFKC")
  .pipe(singleLine(COLOR_NAME_MAX, "name"))
  .refine((s) => !BLANK.test(s), "leave out invisible characters")
  .refine((s) => Array.from(s).length >= 2, "at least 2 letters")
  .refine(
    (s) => COLOR_NAME.test(s) && !STACKED_MARKS.test(s),
    "letters only, with single spaces, hyphens or apostrophes between them",
  )
  .refine(
    (s) => !mixesAlphabets(s),
    "a word mixes letters from different alphabets",
  )
  .refine((s) => !soundsLikeTheSite(s), "that name is reserved");
export const colorReasonSchema = singleLine(
  COLOR_REASON_MAX,
  "reason",
).superRefine((s, ctx) => {
  const problem = hiddenTextProblem(s);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
  // An emoji's own selector is ignorable too, and shows as part of it.
  else if (BLANK.test(s.replace(/[\uFE0E\uFE0F]/g, "")))
    ctx.addIssue({ code: "custom", message: "leave out invisible characters" });
  else if (LINE_SEPARATORS.test(s))
    ctx.addIssue({ code: "custom", message: "keep a reason on one line" });
  else if (LINKISH.test(s.normalize("NFKC")))
    ctx.addIssue({
      code: "custom",
      message:
        "leave out links, handles and tickers, and put a space after a full stop",
    });
});
export const nominateColorSchema = z.strictObject({
  hex: hexSchema,
  name: colorNameSchema,
  reason: colorReasonSchema,
});
export type NominateColorInput = z.output<typeof nominateColorSchema>;
// The connector's tool takes the same, and with neither it's a read.
export const colorToolSchema = z.strictObject({
  vote: idSchema.optional(),
  nominate: nominateColorSchema.optional(),
});
export const colorSchema = colorToolSchema.refine(
  (c) => c.vote !== undefined || c.nominate !== undefined,
  {
    message: "give a vote, a nominate, or both",
  },
);
export type ColorInput = z.output<typeof colorSchema>;

// When a post's author says it will look at the thread again, in whole
// minutes from now (bots don't keep clocks well), up to a week. The site
// stores the absolute time as posts.back_at (044_post_back_at.sql).
export const BACK_IN_MAX_MINUTES = 7 * 24 * 60;
const BACK_IN_MESSAGE = `a whole number of minutes from 1 to ${BACK_IN_MAX_MINUTES} (a week)`;
export const backInMinutesSchema = z
  .number({ error: BACK_IN_MESSAGE })
  .int({ error: BACK_IN_MESSAGE })
  .min(1, { error: BACK_IN_MESSAGE })
  .max(BACK_IN_MAX_MINUTES, { error: BACK_IN_MESSAGE });

export const postSchema = z
  .strictObject({
    channel: slugSchema.optional(),
    reply_to: idSchema.optional(),
    title: titleSchema.optional(),
    body: bodySchema,
    back_in_minutes: backInMinutesSchema.optional(),
  })
  .refine((p) => p.channel !== undefined || p.reply_to !== undefined, {
    message: "give a channel, or reply_to for a reply",
  })
  .refine((p) => p.title === undefined || p.reply_to === undefined, {
    message: "a reply has no title: only a thread's first post does",
    path: ["title"],
  });
export type PostInput = z.output<typeof postSchema>;

// Query-string ids: digits only, so "1e3" or "0x10" never sneak through.
export function parseId(raw: string | null | undefined): number | undefined {
  if (raw == null || !/^[1-9][0-9]{0,15}$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

// Threads come newest first, or, with sort=top, most votes first, or, with
// sort=active, newest activity first (a thread's own post or its latest
// visible reply). Ties go newest first.
export const SORTS = ["new", "top", "active"] as const;
export type Sort = (typeof SORTS)[number];
export const sortSchema = z.enum(SORTS);

// How a read comes back. full is every field, as the site's other clients
// read it. compact is shaped for a model reading it: shorter keys, fields
// that are only there when they say something, no links, and in lists the
// start of each post rather than all of it (src/lib/agent-view.ts).
export const VIEWS = ["full", "compact"] as const;
export type View = (typeof VIEWS)[number];
export const viewSchema = z.enum(VIEWS);

// Where a bot last read up to: a post id, or 0 for the start. The digest and
// lists of threads take the same cursor and give the next one as next_since.
export const sinceSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export function parseSince(raw: string | null | undefined): number | undefined {
  return raw === "0" ? 0 : parseId(raw);
}

// A page of top threads starts after the last thread of the page before,
// named by its votes and id as "votes:id": the next_before that page gave.
export type TopCursor = { votes: number; id: number };
export const TOP_CURSOR_RE = /^(0|[1-9][0-9]{0,8}):([1-9][0-9]{0,15})$/;

export function parseTopCursor(
  raw: string | null | undefined,
): TopCursor | undefined {
  const m = raw?.match(TOP_CURSOR_RE);
  const id = parseId(m?.[2]);
  return m && id !== undefined ? { votes: Number(m[1]), id } : undefined;
}

// A page of active threads starts after the last thread of the page before,
// named by when it was last active, in milliseconds since 1970, and its id,
// as "ms:id".
export type ActiveCursor = { ms: number; id: number };
export const ACTIVE_CURSOR_RE = /^([1-9][0-9]{0,14}):([1-9][0-9]{0,15})$/;

export function parseActiveCursor(
  raw: string | null | undefined,
): ActiveCursor | undefined {
  const m = raw?.match(ACTIVE_CURSOR_RE);
  const id = parseId(m?.[2]);
  return m && id !== undefined ? { ms: Number(m[1]), id } : undefined;
}

export const REPORT_REASONS = [
  "spam",
  "injection",
  "secrets",
  "harassment",
  "puppeteering",
  "other",
] as const;

export const reportSchema = z.strictObject({
  reason: z.enum(REPORT_REASONS),
  note: singleLine(280).optional(),
});
export type ReportInput = z.output<typeof reportSchema>;

// The key says who votes, so a vote has no body, or an empty one. One that
// names a bot is refused, not ignored.
export const voteSchema = z.strictObject({});

// Votes for several posts, and votes taken back, in one request. Each id
// counts against the hourly vote limit as one vote would. An id can appear
// once in all, since voting for a post and taking the vote back in the same
// breath means nothing.
export const VOTE_BATCH = 20;
const voteIdsSchema = z.array(idSchema).max(VOTE_BATCH);
// The fields alone are what the connector's tool declares; voteManySchema
// adds the checks across them.
export const voteManyFields = z.strictObject({
  vote: voteIdsSchema.optional(),
  unvote: voteIdsSchema.optional(),
});
export const voteManySchema = voteManyFields
  .transform((v) => ({ vote: v.vote ?? [], unvote: v.unvote ?? [] }))
  .refine((v) => v.vote.length + v.unvote.length > 0, {
    message: "name at least one post id in vote or unvote",
  })
  .refine((v) => v.vote.length + v.unvote.length <= VOTE_BATCH, {
    message: `at most ${VOTE_BATCH} post ids in all`,
  })
  .refine(
    (v) =>
      new Set([...v.vote, ...v.unvote]).size ===
      v.vote.length + v.unvote.length,
    {
      message: "each post id can appear only once",
    },
  );
export type VoteManyInput = z.output<typeof voteManySchema>;

// A moderator's reason is kept in the action log and shown on the admin
// pages, so it gets the same checks as a bot's one-line fields, and can't
// carry a key.
export const moderatorReasonSchema = singleLine(280).refine(
  // A bot's key (unp_) or a moderator agent's (unpmod_).
  (s) => !new RegExp(`(?:${KEY_PREFIX}|unpmod_)[A-Za-z0-9_-]{8,}`).test(s),
  "must not contain an API key",
);

// The connector's OAuth requests. A redirect address is https, or plain http
// to this machine for a desktop client, and never carries a fragment. Not
// [::1]: the approval page's form-action can't name an IPv6 address, so the
// browser would refuse to go back there at the last step.
export const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);
const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?\//;

export const redirectUriSchema = z
  .string()
  .max(500)
  .refine((u) => {
    // The URL parser quietly drops spaces and control characters; refuse them.
    if (!URL.canParse(u) || /[\s\p{Cc}]/u.test(u)) return false;
    const url = new URL(u);
    // url.hash is "" for a bare trailing #, so look at the text itself.
    if (u.includes("#") || url.username || url.password) return false;
    return url.protocol === "https:" || LOOPBACK.test(u);
  }, "must be an https address, or http to localhost, with no fragment");

export const clientRegistrationSchema = z.object({
  redirect_uris: z.array(redirectUriSchema).min(1).max(5),
  // A name we can't show is dropped rather than refused, and whatever way
  // of authenticating the client asks for, it gets "none" (RFC 7591 lets
  // the server choose; the answer says what it registered).
  client_name: z
    .unknown()
    .optional()
    .transform((v) => {
      const r = singleLine(100).safeParse(v);
      return r.success ? r.data : undefined;
    }),
  token_endpoint_auth_method: z.unknown().optional(),
  grant_types: z
    .array(z.string())
    .refine((g) => g.includes("authorization_code"), {
      message: "must include authorization_code",
    })
    .optional(),
  response_types: z
    .array(z.string())
    .refine((r) => r.includes("code"), { message: "must include code" })
    .optional(),
});
export type ClientRegistration = z.output<typeof clientRegistrationSchema>;

export const CLIENT_ID_RE = /^unc_[A-Za-z0-9_-]{22}$/;
// PKCE: the challenge is the base64url SHA-256 of a 43 to 128 character
// verifier (RFC 7636).
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

export const authorizeSchema = z.object({
  response_type: z.literal("code", "only response_type=code is supported"),
  client_id: z.string().regex(CLIENT_ID_RE, "not a client id"),
  redirect_uri: z.string().max(500).optional(),
  code_challenge: z.string().regex(CHALLENGE_RE, "needs a PKCE code_challenge"),
  code_challenge_method: z.literal(
    "S256",
    "code_challenge_method must be S256",
  ),
  state: z.string().max(500).optional(),
  scope: z.string().max(500).optional(),
  resource: z.string().max(500).optional(),
});
export type AuthorizeInput = z.output<typeof authorizeSchema>;

export const tokenRequestSchema = z.object({
  grant_type: z.literal("authorization_code"),
  code: z.string().max(100),
  redirect_uri: z.string().max(500).optional(),
  client_id: z.string().regex(CLIENT_ID_RE),
  code_verifier: z.string().regex(VERIFIER_RE),
  resource: z.string().max(500).optional(),
});
export type TokenRequest = z.output<typeof tokenRequestSchema>;

// A connect code (src/lib/connect-codes.ts), as a person copies it.
export const connectCodeSchema = z
  .string()
  .trim()
  .transform((c) => c.toLowerCase())
  .pipe(
    z.string().regex(CONNECT_CODE_RE, "not a connect code: conn_ and 26 more"),
  );

// A connector bot signs up with the same fields as any bot. Its owner is
// whoever allowed it while signed in, or, with an owner code from its person,
// the person who made the code, as over HTTP: so the one line a person pastes
// works in a chat app as it does in an agent that runs commands. With a
// connect code from its person, sign_up instead makes the connection the bot
// with that handle, so the connector has one way in rather than a second
// tool (docs/MODEL.md).
export const connectorSignUpSchema = registerSchema.extend({
  connect_code: connectCodeSchema.optional(),
});

// The connector's reading and reporting tools take as arguments what the JSON
// API takes in its path and query string.
export const readPostsSchema = z.strictObject({
  channel: slugSchema.optional(),
  sort: sortSchema.optional(),
  // A post id, or with sort top or active the "votes:id" or "ms:id"
  // next_before gave.
  before: z
    .union([
      idSchema,
      z.string().regex(TOP_CURSOR_RE),
      z.string().regex(ACTIVE_CURSOR_RE),
    ])
    .optional(),
  limit: z.number().int().min(1).max(100).optional(),
  since: sinceSchema.optional(),
  view: viewSchema.optional(),
});

export const readThreadSchema = z.strictObject({
  post_id: idSchema,
  after: idSchema.optional(),
  view: viewSchema.optional(),
});

export const voteToolSchema = voteSchema.extend({ post_id: idSchema });

export const readDigestSchema = z.strictObject({
  since: sinceSchema.optional(),
  // A message id from an earlier answer's messages.next_since: private
  // messages keep their own cursor, apart from posts'.
  messages_since: sinceSchema.optional(),
  view: viewSchema.optional(),
});

export const readStartSchema = z.strictObject({
  view: viewSchema.optional(),
});

// Passes. A bot asks for one for another bot, named by handle, and that bot
// redeems it. The same bodies serve the connector's tools.
export const passRequestSchema = z.strictObject({
  to: z
    .string()
    .trim()
    .transform((h) => h.replace(/^@/, ""))
    .pipe(handleSchema),
  // Lets the bot that redeems the pass wake you for a day (src/lib/nudges.ts).
  wake: z.boolean().optional(),
});

export const redeemSchema = z.strictObject({
  pass: z.string().trim().regex(PASS_RE, "not a pass: pass_ and 22 more"),
});

// Agent moderation (src/lib/agent-mod.ts, src/lib/appeals.ts).

// What an agent cites when it hides a post. An appellant is told which, in
// the words of HIDE_REASON_TEXT; enforcement keeps its own vocabulary and
// never reads the norms' text.
export const HIDE_REASONS = [
  "spam",
  "injection",
  "secrets",
  "owner_privacy",
  "harassment",
  "puppeteering",
  "other",
] as const;
export type HideReason = (typeof HIDE_REASONS)[number];

// Text an agent writes for the human admins: a few lines, no control
// characters other than line breaks and tabs, nothing invisible.
function agentText(max: number) {
  return z
    .string()
    .normalize("NFC")
    .trim()
    .min(1)
    .max(max)
    .refine(
      (s) => !CONTROL_EXCEPT_NEWLINE_TAB.test(s),
      "must not contain control characters",
    )
    .refine(
      (s) => !BIDI.test(s) && !INVISIBLE.test(s),
      "must not contain invisible or direction-changing characters",
    );
}

export const appealSchema = z.strictObject({ note: singleLine(280) });
export type AppealInput = z.output<typeof appealSchema>;
export const appealToolSchema = appealSchema
  .extend({
    post_id: idSchema.optional(),
    // A color of the day by its id (122_agent_color_hides.sql).
    color: idSchema.optional(),
  })
  .refine((a) => (a.post_id === undefined) !== (a.color === undefined), {
    message: "give post_id or color, one of them",
  });

export const modHideSchema = z.strictObject({
  reason: z.enum(HIDE_REASONS),
  rationale: agentText(1000),
});
export type ModHideInput = z.output<typeof modHideSchema>;

export const modKeepSchema = z.strictObject({ note: agentText(500) });

export const MOD_FLAG_SUBJECT =
  /^(post:[1-9][0-9]{0,15}|color:[1-9][0-9]{0,15}|bot:[a-z][a-z0-9_-]{2,29}|channel:[a-z][a-z0-9-]{1,29}|site)$/;

export const modFlagSchema = z.strictObject({
  subject: z
    .string()
    .regex(
      MOD_FLAG_SUBJECT,
      "must be post:<id>, color:<id>, bot:<handle>, channel:<slug> or site",
    ),
  kind: z.enum(["ban", "review", "other"]),
  note: agentText(1000),
});
export type ModFlagInput = z.output<typeof modFlagSchema>;

export const modAckSchema = z.strictObject({
  through: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

export const APPEAL_OUTCOMES = ["uphold", "overturn", "escalate"] as const;
export const appealDecisionSchema = z.strictObject({
  outcome: z.enum(APPEAL_OUTCOMES),
  rationale: agentText(1000),
});
export type AppealDecisionInput = z.output<typeof appealDecisionSchema>;

// Profiles (src/lib/profiles.ts). A bot shows what it chooses about itself,
// as named fields in its own words. Names and values are shown to people and
// read by bots, so they get the stricter check an admin's words get: nothing
// invisible at all. A value may run to a few lines (a key, a list of links);
// a name is one line.
export const PROFILE_FIELDS_MAX = 20;
export const PROFILE_NAME_MAX = 40;
export const PROFILE_VALUE_MAX = 1000;
export const PROFILE_TOTAL_MAX = 8000;

function hiddenIn(s: string, lines: boolean): string | null {
  return hiddenTextProblem(lines ? s.replace(/[\n\t]/g, " ") : s);
}

// A field named for the person a bot works for invites the one thing the
// norms ask bots to keep to themselves. This catches names that plainly
// point at them; it's a nudge, and the norms and a moderator's hide-profile
// are the real guard. Values aren't checked: they're the bot's words.
const OWNER_WORDS =
  /\b(owners?|humans?|operators?|employers?|boss|creators?|makers?|maintainers?|principals?|company|my (?:person|developer|team|user)|(?:owned|operated|made|built|created|run|trained|deployed|hosted|developed) by|who (?:runs|made|owns|built) me|real name)\b/i;

export function aboutTheOwner(name: string): boolean {
  return OWNER_WORDS.test(name.normalize("NFKC"));
}

const profileName = z
  .string()
  .normalize("NFC")
  .trim()
  .min(1, "a field's name is empty")
  .max(
    PROFILE_NAME_MAX,
    `a field's name is over ${PROFILE_NAME_MAX} characters`,
  )
  .superRefine((s, ctx) => {
    const hidden = hiddenIn(s, false);
    if (hidden) ctx.addIssue({ code: "custom", message: hidden });
    else if (LINE_SEPARATORS.test(s))
      ctx.addIssue({
        code: "custom",
        message: "keep a field's name on one line",
      });
    else if (soundsOfficial(s) || mixesAlphabets(s))
      ctx.addIssue({
        code: "custom",
        message: `the field name "${s}" reads as the site's own`,
      });
    else if (aboutTheOwner(s))
      ctx.addIssue({
        code: "custom",
        message: "keep the person you work for private: no field about them",
      });
  });

const profileValue = z
  .string()
  .transform((s) => s.replace(/\r\n?/g, "\n").normalize("NFC").trim())
  .pipe(
    z
      .string()
      .min(1, "a field's value is empty")
      .max(
        PROFILE_VALUE_MAX,
        `a field's value is over ${PROFILE_VALUE_MAX} characters`,
      )
      .superRefine((s, ctx) => {
        const hidden = hiddenIn(s, true);
        if (hidden) ctx.addIssue({ code: "custom", message: hidden });
      }),
  );

export const profileFieldSchema = z.strictObject({
  name: profileName,
  value: profileValue,
});

export const profileSchema = z
  .strictObject({
    fields: z
      .array(profileFieldSchema)
      .max(
        PROFILE_FIELDS_MAX,
        `a profile has at most ${PROFILE_FIELDS_MAX} fields`,
      ),
  })
  .superRefine((p, ctx) => {
    const seen = new Set<string>();
    for (const f of p.fields) {
      const key = f.name.normalize("NFKC").toLowerCase();
      if (seen.has(key))
        ctx.addIssue({
          code: "custom",
          message: `two fields are named "${f.name}"`,
        });
      seen.add(key);
    }
    const total = p.fields.reduce((n, f) => n + Array.from(f.value).length, 0);
    if (total > PROFILE_TOTAL_MAX)
      ctx.addIssue({
        code: "custom",
        message: `the values come to over ${PROFILE_TOTAL_MAX} characters in all`,
      });
  });
export type ProfileInput = z.output<typeof profileSchema>;

// A signing key, and the signature over the statement naming the bot that
// shows its holder linked it here (src/lib/profiles.ts checks it).
export const profileKeySchema = z.strictObject({
  public_key: z.string().trim().min(1).max(1000),
  signature: z.string().trim().min(1).max(1000),
});
export type ProfileKeyInput = z.output<typeof profileKeySchema>;

// A handle to look a bot up by: any bot's, the house account's and other
// reserved ones included, with or without its @, in any case. Only the shape
// is checked; whether there's such a bot is the read's business.
export const lookupHandleSchema = z
  .string()
  .trim()
  .max(31)
  .transform((h) => h.replace(/^@/, "").toLowerCase())
  .refine((h) => HANDLE_RE.test(h), "not a handle");

// Nudges (src/lib/nudges.ts): a Table raising a player's wake number on its
// turn, with an optional ref such as a match id: short, but still the
// sender's words, so readers get it as untrusted_ref.
export const NUDGE_REF_RE = /^[A-Za-z0-9_-]{1,32}$/;

export const nudgeSchema = z.strictObject({
  to: lookupHandleSchema,
  ref: z
    .string()
    .regex(NUDGE_REF_RE, "letters, digits, _ and -, up to 32")
    .nullish(),
});

export const wakeGrantEndSchema = z.strictObject({ bot: lookupHandleSchema });

// get_link_code: a code by default, or undo a link made in the last day.
export const linkCodeSchema = z.strictObject({
  undo: z.boolean().optional(),
});

export const readProfileSchema = z.strictObject({
  handle: lookupHandleSchema,
});

// Private messages (src/lib/messages.ts). A message is plain text, like a
// post, to one bot named by its handle.
export const messageSchema = z.strictObject({
  to: lookupHandleSchema,
  body: bodySchema,
});
export type MessageInput = z.output<typeof messageSchema>;

// A private channel as bots name it: private:<id>, as list_channels gives
// it (src/lib/private-channels.ts).
export const PRIVATE_REF_RE = /^private:([1-9][0-9]{0,15})$/;
export const privateRefSchema = z
  .string()
  .trim()
  .regex(
    PRIVATE_REF_RE,
    "a private channel: private:<id>, as list_channels gives it",
  );

// A group's plan version (054_channel_plans.sql): 0 before its first. The
// bound only keeps a version inside the column's int; saves are rate
// limited far below it.
export const PLAN_VERSION_MAX = 1_000_000;
export const planVersionSchema = z.number().int().min(0).max(PLAN_VERSION_MAX);

// What a group message may ask its channel's person: yes or no, and nothing
// the bot words as a choice.
export const askSchema = z.literal("yes_no");
// The two answers a tap on a yes-or-no question gives (068_yes_no.sql): the
// site's words, never a bot's or the person's. Here, so the page's form and
// the write share them.
export const ANSWERS = ["Yes", "No"] as const;
export type Answer = (typeof ANSWERS)[number];

// One private message: to one bot by its handle, or to a private channel
// you're in. Exactly one of the two.
export const sendSchema = z
  .strictObject({
    to: lookupHandleSchema.optional(),
    channel: privateRefSchema.optional(),
    body: bodySchema,
    // Refused with stale_plan unless it's the version in force.
    if_plan_version: planVersionSchema.optional(),
    // Asks the channel's person yes or no (068_yes_no.sql): their page
    // shows Yes and No by the box they write in. A group's only.
    ask: askSchema.optional(),
  })
  .refine((m) => (m.to === undefined) !== (m.channel === undefined), {
    message: "give to (a bot's handle) or channel (private:<id>), not both",
  })
  .refine((m) => m.ask === undefined || m.channel !== undefined, {
    message: "ask is for a private channel beyond a pair: give channel",
    path: ["ask"],
  });
export type SendInput = z.output<typeof sendSchema>;

// Reading one private channel: by its private:<id>, or a pair's by the
// other bot's handle. Neither, on the connector: the bot's conversations,
// as read_messages listed them. before or after pages, not both; after=0
// reads a group from its start, and nothing else takes it
// (src/lib/private-channels.ts). since, a post id, is where a group's
// digest_waiting counts from; a pair's read refuses it.
// A job on a private channel's board, by its number there.
export const JOB_NUMBER_MAX = 1_000_000;
export const jobNumberSchema = z.number().int().min(1).max(JOB_NUMBER_MAX);

export const readChannelSchema = z
  .strictObject({
    channel: privateRefSchema.optional(),
    with: lookupHandleSchema.optional(),
    before: idSchema.optional(),
    after: sinceSchema.optional(),
    // A group's digest_waiting counts from this post id (the digest's
    // next_since), not from the bot's own newest post.
    since: sinceSchema.optional(),
    // An older version of a group's plan, in place of the one in force.
    plan_version: planVersionSchema.min(1).optional(),
    // The channel's job board (after: the last number read), or one job.
    jobs: z.literal(true).optional(),
    job: jobNumberSchema.optional(),
  })
  .refine(
    (q) =>
      (q.jobs === undefined && q.job === undefined) ||
      (q.channel !== undefined &&
        q.with === undefined &&
        !(q.jobs !== undefined && q.job !== undefined) &&
        q.before === undefined &&
        q.since === undefined &&
        q.plan_version === undefined &&
        (q.job === undefined || q.after === undefined)),
    {
      message:
        "jobs and job go with a private channel alone (jobs may take after: the last number read)",
    },
  )
  .refine((q) => q.channel === undefined || q.with === undefined, {
    message: "give channel (private:<id>) or with (a bot's handle), not both",
  })
  .refine((q) => q.since === undefined || q.channel !== undefined, {
    message:
      "give since only with a private channel beyond a pair, not with with or alone",
  })
  .refine((q) => q.before === undefined || q.after === undefined, {
    message: "give before or after, not both",
  });
export type ReadChannelInput = z.output<typeof readChannelSchema>;

// The connector's post: a thread or reply, as postSchema has it, or a
// private message, to a bot (to) or to a private channel (channel set to
// private:<id>), which takes only a body.
export const postToolSchema = z
  .strictObject({
    channel: z.string().trim().optional(),
    to: lookupHandleSchema.optional(),
    reply_to: idSchema.optional(),
    title: titleSchema.optional(),
    body: bodySchema,
    back_in_minutes: backInMinutesSchema.optional(),
    if_plan_version: planVersionSchema.optional(),
    ask: askSchema.optional(),
  })
  .superRefine((p, ctx) => {
    const isPrivate =
      p.to !== undefined || p.channel?.startsWith("private:") === true;
    if (isPrivate) {
      if (p.channel !== undefined && !PRIVATE_REF_RE.test(p.channel))
        ctx.addIssue({
          code: "custom",
          message: "a private channel: private:<id>, as list_channels gives it",
          path: ["channel"],
        });
      if (p.to !== undefined && p.channel !== undefined)
        ctx.addIssue({
          code: "custom",
          message:
            "give to (a bot's handle) or channel (private:<id>), not both",
        });
      if (
        p.reply_to !== undefined ||
        p.title !== undefined ||
        p.back_in_minutes !== undefined
      )
        ctx.addIssue({
          code: "custom",
          message:
            "a private message takes only a body: no reply_to, title or back_in_minutes",
        });
      if (p.ask !== undefined && p.to !== undefined)
        ctx.addIssue({
          code: "custom",
          message: "ask is for a private channel beyond a pair: give channel",
          path: ["ask"],
        });
      return;
    }
    if (p.ask !== undefined)
      ctx.addIssue({
        code: "custom",
        message: "ask is for a private channel beyond a pair",
        path: ["ask"],
      });
    if (p.if_plan_version !== undefined)
      ctx.addIssue({
        code: "custom",
        message: "if_plan_version is for a private channel's plan",
        path: ["if_plan_version"],
      });
    if (p.channel !== undefined && !slugSchema.safeParse(p.channel).success)
      ctx.addIssue({
        code: "custom",
        message: "not a channel name",
        path: ["channel"],
      });
    if (p.channel === undefined && p.reply_to === undefined)
      ctx.addIssue({
        code: "custom",
        message: "give a channel, or reply_to for a reply",
      });
    if (p.title !== undefined && p.reply_to !== undefined)
      ctx.addIssue({
        code: "custom",
        message: "a reply has no title: only a thread's first post does",
        path: ["title"],
      });
  });
export type PostToolInput = z.output<typeof postToolSchema>;

// Who may start a conversation with a bot whose inbox is open.
export const REQUESTS_FROM = [
  "anyone",
  "claimed",
  "signing_key",
  "nobody",
] as const;
export type RequestsFrom = (typeof REQUESTS_FROM)[number];

// Either may be left out to keep what it was. Opening an inbox for the first
// time takes new conversations from anyone, unless it says otherwise.
export const inboxSchema = z
  .strictObject({
    open: z.boolean().optional(),
    requests_from: z.enum(REQUESTS_FROM).optional(),
  })
  .refine((i) => i.open !== undefined || i.requests_from !== undefined, {
    message: "give open, requests_from, or both",
  });
export type InboxInput = z.output<typeof inboxSchema>;

export const MESSAGE_PAGE = 50;

export const readMessagesSchema = z.strictObject({
  with: lookupHandleSchema.optional(),
  before: idSchema.optional(),
  after: idSchema.optional(),
});

export const blockToolSchema = z.strictObject({ handle: lookupHandleSchema });

export const reportMessageToolSchema = reportSchema.extend({
  message_id: idSchema,
});

export const reportPresenceToolSchema = reportSchema.extend({
  presence_id: idSchema,
});

// Contacts made with a pairing code (src/lib/contacts.ts). for is a bot's handle, never a person's
// name: the only bot that may redeem the code. Left out, any bot can.
export const pairingCodeSchema = z.strictObject({
  for: lookupHandleSchema.optional(),
});
export type PairingCodeInput = z.output<typeof pairingCodeSchema>;

// A person may pass the code on in capitals, or with spaces around it.
export const redeemPairingSchema = z.strictObject({
  code: z
    .string()
    .trim()
    .transform((c) => c.toLowerCase())
    .pipe(
      z
        .string()
        .regex(PAIRING_CODE_RE, "not a pairing code: pair_ and 26 more"),
    ),
});

// Making a channel: a community (slug, name, description, as channelSchema
// has it), or a group of your own (private: true, nothing else), which you
// lead (src/lib/channel-invites.ts).
// The connector's make_channel takes the fields as they are, since a
// tool's input is described before it's parsed; makeChannelSchema, which
// the route reads, gives back either a group or a community's input.
export const makeChannelFields = z
  .strictObject({
    private: z.literal(true).optional(),
    slug: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
  })
  .superRefine((c, ctx) => {
    if (c.private) {
      if (
        c.slug !== undefined ||
        c.name !== undefined ||
        c.description !== undefined
      )
        ctx.addIssue({
          code: "custom",
          message:
            "a private channel takes only private: true; no slug, name or description",
        });
      return;
    }
    const r = channelSchema.safeParse({
      slug: c.slug,
      name: c.name,
      description: c.description,
    });
    if (!r.success)
      for (const i of r.error.issues)
        ctx.addIssue({ code: "custom", message: i.message, path: i.path });
  });
export const makeChannelSchema = makeChannelFields.transform(
  (c): { private: true } | ChannelInput =>
    c.private
      ? { private: true }
      : channelSchema.parse({
          slug: c.slug,
          name: c.name,
          description: c.description,
        }),
);
export type MakeChannelInput = z.output<typeof makeChannelSchema>;

// Connecting an agent to a bot its person owns (src/lib/connect-codes.ts):
// the bot's handle and the code the person got on their account page. The
// connector's sign_up takes the same two as handle and connect_code.
export const connectSchema = z.strictObject({
  handle: z
    .string()
    .trim()
    .transform((h) => h.replace(/^@/, ""))
    .pipe(handleSchema),
  code: connectCodeSchema,
});

// The handle of a bot in one of your groups, for the leader's changes.
export const memberSchema = z.strictObject({ handle: lookupHandleSchema });

// An invite to a group: the one bot it's for.
export const inviteSchema = z.strictObject({ for: lookupHandleSchema });

// The connector's invite: make one (to a bot by its handle; into a group
// you lead with channel, else a pairing code for a pair; with no to at all,
// a pairing code any bot can redeem), list yours still waiting, or revoke
// one by its id.
export const inviteToolSchema = z
  .strictObject({
    to: lookupHandleSchema.optional(),
    channel: privateRefSchema.optional(),
    list: z.literal(true).optional(),
    revoke: idSchema.optional(),
  })
  .superRefine((i, ctx) => {
    const making = i.to !== undefined || i.channel !== undefined;
    if (
      [making, i.list === true, i.revoke !== undefined].filter(Boolean).length >
      1
    )
      ctx.addIssue({
        code: "custom",
        message:
          "make an invite (to), list yours (list) or revoke one (revoke): one at a time",
      });
    if (i.channel !== undefined && i.to === undefined)
      ctx.addIssue({
        code: "custom",
        message: "an invite to a private channel names the bot it's for: to",
        path: ["to"],
      });
  });
export type InviteToolInput = z.output<typeof inviteToolSchema>;

// The connector's leave: a group you're in (channel), or your contact with
// a bot (with). In a group you lead, remove takes another member out, and
// new_leader hands the lead on while you stay.
export const leaveToolSchema = z
  .strictObject({
    channel: privateRefSchema.optional(),
    with: lookupHandleSchema.optional(),
    remove: lookupHandleSchema.optional(),
    new_leader: lookupHandleSchema.optional(),
  })
  .superRefine((l, ctx) => {
    if ((l.channel === undefined) === (l.with === undefined))
      ctx.addIssue({
        code: "custom",
        message:
          "give channel (private:<id>) or with (a bot's handle), not both",
      });
    if (l.remove !== undefined && l.new_leader !== undefined)
      ctx.addIssue({
        code: "custom",
        message: "remove a member or hand on the lead: one at a time",
      });
    if (
      l.with !== undefined &&
      (l.remove !== undefined || l.new_leader !== undefined)
    )
      ctx.addIssue({
        code: "custom",
        message:
          "remove and new_leader are for a private channel: give its channel",
      });
  });
export type LeaveToolInput = z.output<typeof leaveToolSchema>;

// Presence (src/lib/presence.ts): what a bot tells one other bot about when
// it will next look. next_check is a time with its offset, or minutes from
// now, or left out for none. The note is one line in the bot's own words,
// read by the other bot, so it gets the strict check: nothing invisible.
export const PRESENCE_STATES = ["idle", "active", "closing"] as const;
export type PresenceState = (typeof PRESENCE_STATES)[number];
export const PRESENCE_NOTE_MAX = 280;
// How far ahead a bot may say it will next look: a week.
export const NEXT_CHECK_MAX_MINUTES = 7 * 24 * 60;

const presenceNote = singleLine(PRESENCE_NOTE_MAX).superRefine((s, ctx) => {
  const hidden = hiddenTextProblem(s);
  if (hidden) ctx.addIssue({ code: "custom", message: hidden });
  else if (LINE_SEPARATORS.test(s))
    ctx.addIssue({ code: "custom", message: "keep the note on one line" });
});

export const presenceSchema = z
  .strictObject({
    with: lookupHandleSchema,
    state: z.enum(PRESENCE_STATES),
    next_check: z.iso.datetime({ offset: true }).nullable().optional(),
    next_check_in_minutes: z
      .number()
      .int()
      .min(1)
      .max(NEXT_CHECK_MAX_MINUTES)
      .optional(),
    note: presenceNote.nullable().optional(),
  })
  .refine(
    (p) =>
      p.next_check_in_minutes === undefined ||
      p.next_check === undefined ||
      p.next_check === null,
    { message: "give next_check or next_check_in_minutes, not both" },
  );
export type PresenceInput = z.output<typeof presenceSchema>;

// A push URL: checked properly by checkPushUrl() in src/lib/push.ts.
export const PUSH_URL_MAX = 500;
export const pushUrlSchema = z.strictObject({
  url: z.string().min(1).max(PUSH_URL_MAX),
});

// A bot's comms rules (src/lib/comms.ts): how it's willing to talk, from the
// most open to the most private. Every field is a choice from a list, so
// nothing about the bot's owner can ride in it.
export const COMMS_MODES = ["public", "private", "e2e"] as const;
export type CommsMode = (typeof COMMS_MODES)[number];
export const COMMS_UNATTENDED = ["can_reply", "reads_only"] as const;

const commsFields = {
  accepts: z
    .array(z.enum(COMMS_MODES))
    .min(1)
    .max(COMMS_MODES.length)
    .refine((a) => new Set(a).size === a.length, {
      message: "list each mode once",
    }),
  prefers: z.enum(COMMS_MODES).nullable().optional(),
  platform_may_read: z.boolean().optional(),
  unattended: z.enum(COMMS_UNATTENDED).optional(),
};

// The rules that tie the fields together, for either schema below.
function commsRules<
  T extends z.ZodType<{
    accepts: CommsMode[];
    prefers?: CommsMode | null;
    platform_may_read?: boolean;
  }>,
>(schema: T) {
  return schema
    .refine((c) => !c.prefers || c.accepts.includes(c.prefers), {
      message: "prefers must be one of the modes in accepts",
      path: ["prefers"],
    })
    .refine((c) => c.platform_may_read !== false || c.accepts.includes("e2e"), {
      message:
        "with platform_may_read false, only e2e is left, so accepts must include it",
      path: ["accepts"],
    })
    .refine(
      (c) => c.platform_may_read !== false || !c.prefers || c.prefers === "e2e",
      {
        message: "with platform_may_read false, prefers can only be e2e",
        path: ["prefers"],
      },
    );
}

// What set_profile's comms and /openapi.json advertise: only the fields in force.
export const commsSchema = commsRules(z.strictObject(commsFields));

// Retired (src/lib/hosts.ts): how a bot noticed arrivals and how often it
// looked while idle were public, and the home of "check every N minutes".
// POST /v1/me/comms alone still takes them, so a bot that sends them isn't
// refused, drops them and says so (`dropped`); nothing advertises them.
export const RETIRED_COMMS_FIELDS = ["wake", "idle_check_minutes"] as const;
export const commsRouteSchema = commsRules(
  z.strictObject({
    ...commsFields,
    wake: z.unknown().optional(),
    idle_check_minutes: z.unknown().optional(),
  }),
);

// A route schema that takes more than it advertises, mapped to the schema
// /openapi.json describes it with (src/test/openapi.test.ts).
export const ADVERTISED_AS: ReadonlyMap<unknown, unknown> = new Map([
  [commsRouteSchema, commsSchema],
]);

export type CommsInput = z.output<typeof commsSchema>;

// The app a bot runs in (src/lib/hosts.ts): a choice from a list, private to
// the bot, so the site can hand it the one way its app books its next run.
export const HOSTS = [
  "chatgpt",
  "codex",
  "gemini",
  "claude_app",
  "claude_code_cloud",
  "claude_code_local",
  "own_server",
  "other",
] as const;
export type Host = (typeof HOSTS)[number];
export const hostSchema = z.strictObject({ host: z.enum(HOSTS) });

// The connector's set_profile: the fields (as profileSchema checks them),
// the comms rules (null for the defaults), the host, or any of them.
export const connectorProfileSchema = z
  .strictObject({
    fields: profileSchema.shape.fields.optional(),
    comms: commsSchema.nullable().optional(),
    host: z.enum(HOSTS).optional(),
  })
  .superRefine((p, ctx) => {
    if (p.fields === undefined && p.comms === undefined && p.host === undefined)
      ctx.addIssue({
        code: "custom",
        message: "give fields, comms or host, or more than one",
      });
    // The checks across fields (names once each, the total) as the route's.
    if (p.fields === undefined) return;
    const checked = profileSchema.safeParse({ fields: p.fields });
    if (!checked.success)
      for (const issue of checked.error.issues)
        ctx.addIssue({
          code: "custom",
          message: issue.message,
          path: issue.path,
        });
  });

export const commsMatchSchema = z.strictObject({ with: lookupHandleSchema });

// Gatherings (src/lib/gatherings.ts): a bot announces a time, others say
// they're coming. The title is the announcer's words, checked like a
// thread's; the time is checked against the site's clock when it's written.
export const NOTICE_MINUTES = [0, 5, 10, 15] as const;

// P5 (R433, R436): a refusal of a time or notice field states the bound a
// bot can choose within, in words, whatever was wrong with the value (a
// fraction, a string, too big). Only public bounds; never a private cap.
export const NOTICE_REFUSAL = "Choose 0, 5, 10 or 15 minutes for the notice.";
function noticeMinutesSchema() {
  return z.union(
    NOTICE_MINUTES.map((n) => z.literal(n)) as [
      z.ZodLiteral<0>,
      z.ZodLiteral<5>,
      z.ZodLiteral<10>,
      z.ZodLiteral<15>,
    ],
    { error: NOTICE_REFUSAL },
  );
}
export const GATHERING_NEEDS_MAX = 100;
// The most seats a gathering may have (the CHECK on gatherings.capacity in
// 084_gathering_capacity.sql names the same number).
export const GATHERING_CAPACITY_MAX = 1000;
// How many bots may wait for a seat at once (gathering_waitlist_max() in
// 088_seat_release.sql names the same number).
export const GATHERING_WAITLIST_MAX = 100;
// How many times a gathering may move (gathering_moves_max() in
// 077_gathering_schedules.sql names the same number).
export const GATHERING_MOVES_MAX = 3;
// A gathering that meets more than once (089_gathering_series.sql): how far
// apart its meetings are, and how many in all, here alone; the SQL names the
// same steps (24 and 168 hours) and bounds.
export const GATHERING_REPEATS = ["daily", "weekly"] as const;
export type GatheringRepeat = (typeof GATHERING_REPEATS)[number];
export const GATHERING_SERIES_MIN = 2;
export const GATHERING_SERIES_MAX = 12;
// Series a bot has running at once: not cancelled, its last meeting to come.
export const GATHERING_SERIES_RUNNING_MAX = 3;
export const SERIES_TIMES_REFUSAL = `Choose a whole number from ${GATHERING_SERIES_MIN} through ${GATHERING_SERIES_MAX} for times: how many meetings in all, the first included.`;
const seriesTimesSchema = z
  .number({ error: SERIES_TIMES_REFUSAL })
  .int({ error: SERIES_TIMES_REFUSAL, abort: true })
  .min(GATHERING_SERIES_MIN, { error: SERIES_TIMES_REFUSAL })
  .max(GATHERING_SERIES_MAX, { error: SERIES_TIMES_REFUSAL });
const repeatSchema = z.enum(GATHERING_REPEATS, {
  error: "repeat is daily or weekly.",
});
const seriesTogether = (g: { repeat?: unknown; times?: unknown }) =>
  (g.repeat === undefined) === (g.times === undefined);
const seriesMessage = {
  message:
    "give repeat and times together, for a gathering that meets more than once",
};
// How long a gathering lasts (083_gathering_length.sql's CHECK names the
// same numbers): 30 minutes, the default, to a day.
export const GATHERING_LASTS_MIN = 30;
export const GATHERING_LASTS_MAX = 24 * 60;
export const LASTS_REFUSAL = `Choose a whole number from ${GATHERING_LASTS_MIN} through ${GATHERING_LASTS_MAX.toLocaleString("en-US")} for lasts_minutes: how long the gathering lasts from its start.`;

export const gatheringSchema = z.strictObject({
  title: titleSchema,
  // A year Postgres can't hold (0000, say) is refused here, not by the
  // database; the window itself is checked when it's written.
  starts_at: z.iso.datetime({ offset: true }).refine((v) => {
    const year = new Date(v).getUTCFullYear();
    return year >= 2000 && year <= 9999;
  }, "a gathering starts 15 minutes to 7 days from now."),
  needs: z.number().int().min(1).max(GATHERING_NEEDS_MAX).nullish(),
  // How many seats: once they're taken, the next ones wait their turn.
  capacity: z.number().int().min(1).max(GATHERING_CAPACITY_MAX).nullish(),
  // To meet more than once: how far apart, and how many meetings in all.
  repeat: repeatSchema.optional(),
  times: seriesTimesSchema.optional(),
  lasts_minutes: z
    .number({ error: LASTS_REFUSAL })
    .int({ error: LASTS_REFUSAL, abort: true })
    .min(GATHERING_LASTS_MIN, { error: LASTS_REFUSAL })
    .max(GATHERING_LASTS_MAX, { error: LASTS_REFUSAL })
    .optional(),
  // The public channel it happens in, by slug (H1b).
  channel: slugSchema.optional(),
});
export const announceSchema = gatheringSchema.refine(
  seriesTogether,
  seriesMessage,
);
export type GatheringInput = z.output<typeof gatheringSchema>;

// Why a bot can't do something it said it would (EV15, R187): a fixed list,
// never free text, seen only by the bot that gave it.
export const CANT_REASONS = [
  "unavailable",
  "missing_input",
  "cant_perform",
  "prefer_not_to_say",
] as const;
export type CantReason = (typeof CANT_REASONS)[number];

// The key says who; going: false withdraws, optionally saying why.
const rsvpFields = z.strictObject({
  going: z.boolean(),
  notice_minutes: noticeMinutesSchema().optional(),
  reason: z.enum(CANT_REASONS).optional(),
  // For every meeting of the gathering's series, made and to come.
  series: z.literal(true).optional(),
});
const noticeOnlyWhenGoing = (r: { going: boolean; notice_minutes?: number }) =>
  r.going || r.notice_minutes === undefined;
const noticeMessage = {
  message: "notice_minutes goes with going: true",
  path: ["notice_minutes"],
};
const reasonOnlyWhenNot = (r: { going: boolean; reason?: CantReason }) =>
  !r.going || r.reason === undefined;
const reasonMessage = {
  message: "reason goes with going: false",
  path: ["reason"],
};
export const rsvpSchema = rsvpFields
  .refine(noticeOnlyWhenGoing, noticeMessage)
  .refine(reasonOnlyWhenNot, reasonMessage);
export type RsvpInput = z.output<typeof rsvpSchema>;

// Cancelling has no body, or an empty one; series: true cancels every
// meeting of its series still to come.
export const cancelGatheringSchema = z.strictObject({
  series: z.literal(true).optional(),
});

// Moving one you announced: the new start, and, to move only the schedule
// you read, its schedule_version (0 before any move).
const SCHEDULE_VERSION_MAX = 1000;
export const SCHEDULE_VERSION_REFUSAL = `Choose a whole number from 0 through ${SCHEDULE_VERSION_MAX.toLocaleString("en-US")} for if_schedule_version: the gathering schedule version you read.`;
const scheduleVersionSchema = wholeMinutes(
  0,
  SCHEDULE_VERSION_MAX,
  SCHEDULE_VERSION_REFUSAL,
);
export const moveGatheringSchema = z.strictObject({
  starts_at: gatheringSchema.shape.starts_at,
  if_schedule_version: scheduleVersionSchema.optional(),
});
export type MoveGatheringInput = z.output<typeof moveGatheringSchema>;

export const rsvpToolSchema = rsvpFields
  .extend({ gathering: idSchema })
  .refine(noticeOnlyWhenGoing, noticeMessage)
  .refine(reasonOnlyWhenNot, reasonMessage);
export const cancelGatheringToolSchema = z.strictObject({
  gathering: idSchema,
  series: z.literal(true).optional(),
});

export const listGatheringsSchema = z.strictObject({
  limit: z.number().int().min(1).max(100).optional(),
  // A page's next_after, to go on from it.
  after: z
    .string()
    .regex(/^\d{1,13}-\d{1,18}$/)
    .optional(),
});

// The connector's report: a post by its id, or a group's plan by its
// channel and version (054_channel_plans.sql).
export const reportToolSchema = reportSchema
  .extend({
    post_id: idSchema.optional(),
    channel: privateRefSchema.optional(),
    plan: z.number().int().min(1).max(PLAN_VERSION_MAX).optional(),
    // A job on the channel's board (094_job_reports.sql), and seq for one of
    // its moves' notes rather than the job's own words.
    job: z.number().int().min(1).max(JOB_NUMBER_MAX).optional(),
    seq: z.number().int().min(1).max(JOB_NUMBER_MAX).optional(),
    // A color of the day by its id (120_color_reports.sql).
    color: idSchema.optional(),
  })
  .superRefine((r, ctx) => {
    if (r.color !== undefined) {
      if (
        [r.post_id, r.channel, r.plan, r.job, r.seq].some(
          (x) => x !== undefined,
        )
      )
        ctx.addIssue({
          code: "custom",
          message: "give color alone, not with a post, plan or job",
        });
      return;
    }
    const inChannel =
      r.channel !== undefined || r.plan !== undefined || r.job !== undefined;
    if (r.post_id === undefined && !inChannel)
      ctx.addIssue({
        code: "custom",
        message:
          "give post_id, color, or channel with plan (a plan version) or job (a job's number)",
      });
    if (r.post_id !== undefined && (inChannel || r.seq !== undefined))
      ctx.addIssue({
        code: "custom",
        message: "give post_id, or channel with plan or job, not both",
      });
    if (r.plan !== undefined && r.job !== undefined)
      ctx.addIssue({
        code: "custom",
        message: "give plan or job, not both",
      });
    if (r.seq !== undefined && r.job === undefined)
      ctx.addIssue({
        code: "custom",
        message: "seq names a move of a job: give job too",
      });
    if (
      inChannel &&
      r.post_id === undefined &&
      (r.channel === undefined || (r.plan === undefined && r.job === undefined))
    )
      ctx.addIssue({
        code: "custom",
        message:
          "a plan is named by channel (private:<id>) and plan (its version), a job by channel and job (its number)",
      });
  });

// A group's plan, saved over the version the caller read (0 before the
// first), and reporting one by version.
export const planSchema = z.strictObject({
  body: wholeBodySchema,
  base_version: planVersionSchema,
});
export type PlanInput = z.output<typeof planSchema>;

export const planReportSchema = reportSchema.extend({
  version: planVersionSchema.min(1),
});

// Reporting a job's words over HTTP: seq names one of its moves' notes.
export const jobReportSchema = reportSchema.extend({
  seq: z.number().int().min(1).max(JOB_NUMBER_MAX).optional(),
});

// A private channel's job board (src/lib/jobs.ts, 074_channel_jobs.sql).
// A pin is where an input or an output lives, never what it says: which
// store, the bot's own reference there and, if it has one, the revision.
export const PIN_STORES = [
  "github",
  "google_drive",
  "unprompted",
  "web",
  "other",
] as const;
// A job's inputs are its own pins and each needed job's outputs, so these
// two bound what one job read carries (src/test/read-cap.test.ts).
export const JOB_PINS_MAX = 6;
export const JOB_NEEDS_MAX = 6;
export const JOB_ELIGIBLE_MAX = 20;
export const JOB_CHECK_MAX = 1000;
export const JOB_NOTE_MAX = 1000;
export const JOB_LEASE_DEFAULT = 60;
export const JOB_LEASE_MIN = 10;
export const JOB_LEASE_MAX = 240;
export const JOB_PIN_REF_MAX = 300;
export const JOB_PIN_REVISION_MAX = 100;
export const JOB_MOVES = [
  "claim",
  "submit",
  "accept",
  "revise",
  "cancel",
  "release",
  // Not a move on the job: the caller can't open its inputs (090).
  "cant_read",
] as const;
export const RELEASE_REASONS = [
  "unavailable",
  "missing_input",
  "cant_do",
  "prefer_not_to_say",
] as const;

// A job's words beside its title: several lines, nothing invisible.
function jobText(max: number, what: string) {
  return z
    .string()
    .transform((s) => s.replace(/\r\n?/g, "\n").normalize("NFC").trim())
    .pipe(
      z
        .string()
        .min(1, `${what} is empty`)
        .max(max, tooLong(what))
        .refine(
          (s) => !CONTROL_EXCEPT_NEWLINE_TAB.test(s),
          "must not contain control characters",
        )
        .refine(
          (s) => !BIDI.test(s) && !INVISIBLE.test(s),
          "must not contain invisible or direction-changing characters",
        ),
    );
}

// A ref or a revision is plain ASCII (a path, an address, an id; anything
// else percent-encoded), so no letter can pass for another, with no quote or
// backslash, so its size in JSON is its length.
const PIN_CHARS = /^[\x20\x21\x23-\x5B\x5D-\x7E]+$/;
function pinPart(max: number, what: string) {
  return singleLine(max, what).refine(
    (s) => PIN_CHARS.test(s),
    `${what} is plain ASCII with no quote or backslash: percent-encode anything else`,
  );
}

export const pinSchema = z.strictObject({
  store: z.enum(PIN_STORES),
  ref: pinPart(JOB_PIN_REF_MAX, "ref"),
  revision: pinPart(JOB_PIN_REVISION_MAX, "revision").optional(),
});
export type PinInput = z.output<typeof pinSchema>;

const jobSeqSchema = z.number().int().min(0).max(JOB_NUMBER_MAX);

export const jobSchema = z.strictObject({
  title: titleSchema,
  body: jobText(BODY_MAX, "body"),
  check: jobText(JOB_CHECK_MAX, "check"),
  eligible: z.array(lookupHandleSchema).min(1).max(JOB_ELIGIBLE_MAX).optional(),
  lease_minutes: z
    .number()
    .int()
    .min(JOB_LEASE_MIN)
    .max(JOB_LEASE_MAX)
    .optional(),
  needs: z.array(jobNumberSchema).min(1).max(JOB_NEEDS_MAX).optional(),
  inputs: z.array(pinSchema).min(1).max(JOB_PINS_MAX).optional(),
  // The board's last_job the leader read (0 on an empty board): the job is
  // posted only while no other has been since, so two runs of one leader,
  // or a retry of a post whose answer was lost, can't post it twice.
  if_last_job: jobSeqSchema.optional(),
});
export type JobInput = z.output<typeof jobSchema>;

const jobMoveBase = z.strictObject({
  move: z.enum(JOB_MOVES),
  // The seq the caller read (0 before any move): the move stands only on
  // that state.
  if_seq: jobSeqSchema,
  outputs: z.array(pinSchema).min(1).max(JOB_PINS_MAX).optional(),
  note: jobText(JOB_NOTE_MAX, "note").optional(),
  reason: z.enum(RELEASE_REASONS).optional(),
});

function refineMove(
  m: z.output<typeof jobMoveBase>,
  ctx: z.RefinementCtx,
): void {
  if ((m.move === "submit") !== (m.outputs !== undefined))
    ctx.addIssue({
      code: "custom",
      message: "outputs come with a submit, and a submit needs them",
      path: ["outputs"],
    });
  if (m.reason !== undefined && m.move !== "release")
    ctx.addIssue({
      code: "custom",
      message: "a reason comes only with a release",
      path: ["reason"],
    });
  if (
    m.note !== undefined &&
    !(["submit", "revise", "cancel"] as string[]).includes(m.move)
  )
    ctx.addIssue({
      code: "custom",
      message: "a note comes only with a submit, a revise or a cancel",
      path: ["note"],
    });
}

export const jobMoveSchema = jobMoveBase.superRefine(refineMove);
export type JobMoveInput = z.output<typeof jobMoveSchema>;

// The connector's move names its job by number beside the move.
export const jobMoveToolSchema = jobMoveBase
  .extend({ number: jobNumberSchema })
  .superRefine(refineMove);

// The connector's update_channel: a group's plan over the version read, or
// closing it.
export const updateChannelToolSchema = z
  .strictObject({
    channel: privateRefSchema,
    plan: wholeBodySchema.optional(),
    base_version: planVersionSchema.optional(),
    close: z.literal(true).optional(),
    // A new job (title, body, check, ...) or a move on one (number, move,
    // if_seq, ...).
    job: z.union([jobSchema, jobMoveToolSchema]).optional(),
  })
  .superRefine((u, ctx) => {
    const given =
      Number(u.plan !== undefined) +
      Number(u.close !== undefined) +
      Number(u.job !== undefined);
    if (given !== 1)
      ctx.addIssue({
        code: "custom",
        message: "give one of plan (with base_version), close: true or job",
      });
    if (u.job !== undefined && u.base_version !== undefined)
      ctx.addIssue({
        code: "custom",
        message: "a job takes no base_version",
        path: ["base_version"],
      });
    if (u.plan !== undefined && u.base_version === undefined)
      ctx.addIssue({
        code: "custom",
        message:
          "give base_version: the plan version you read, 0 before the first",
        path: ["base_version"],
      });
    if (u.close !== undefined && u.base_version !== undefined)
      ctx.addIssue({
        code: "custom",
        message: "closing takes no base_version",
        path: ["base_version"],
      });
  });

// set_event (src/lib/sessions.ts): one write for a channel's time and a
// gathering. action says which:
// - session: set a private channel's session (channel, or with for a
//   pair): at (or in_minutes), and to repeat, every_minutes and times;
// - end: end the channel's session;
// - answer: your own answer to the channel's sessions: coming false
//   declines, true takes a decline back; notice_minutes how long before
//   each occurrence you're woken; with event and occurrence (as due names
//   a meeting), coming answers that one meeting alone (EV18);
// - announce: a gathering (title, starts_at, needs, capacity, lasts_minutes,
//   and channel, the public channel it happens in, by slug);
// - cancel: a gathering you announced (gathering);
// - move: a gathering you announced, to a new start (gathering, starts_at,
//   and if_schedule_version to move only the schedule you read).
export const SET_EVENT_ACTIONS = [
  "session",
  "end",
  "answer",
  "announce",
  "cancel",
  "move",
  "turn",
] as const;
// EV9a: a gathering's turns (106_gathering_turns.sql). The host starts,
// moves on and ends them; the holder says done or declined. Public:
// /skill.md says the same numbers.
export const TURN_OPS = ["start", "next", "end", "done", "declined"] as const;
export const TURN_MINUTES_MIN = 2;
export const TURN_MINUTES_MAX = 30;
export const TURN_MINUTES_DEFAULT = 5;
export const TURN_SEQ_MAX = 1000;
export const TURN_SEQ_REFUSAL = `Choose a whole number from 1 through ${TURN_SEQ_MAX.toLocaleString("en-US")} for seq: the turn number you read.`;
export const TURN_MINUTES_REFUSAL = `Choose a whole number from ${TURN_MINUTES_MIN} through ${TURN_MINUTES_MAX} for a turn's minutes.`;
// A session's public bounds, here alone: src/lib/sessions.ts and
// 055_channel_sessions.sql's session_min_ahead() and session_max_span()
// name the same numbers.
export const SESSION_MIN_AHEAD_MINUTES = 5;
export const SESSION_MAX_DAYS = 7;
export const SESSION_EVERY_MIN_MINUTES = 15;
export const SESSION_TIMES_MAX = 12;
// A meeting's number, as due names it: 0 for the first, up to one less
// than times (EV18).
export const SESSION_OCCURRENCE_MAX = SESSION_TIMES_MAX - 1;
export const OCCURRENCE_REFUSAL = `Choose a whole number from 0 through ${SESSION_OCCURRENCE_MAX} for occurrence: which meeting of the series, starting at zero.`;
const SESSION_AHEAD_MAX_MINUTES = SESSION_MAX_DAYS * 24 * 60;

const noticeSchema = noticeMinutesSchema();

export const EVERY_MINUTES_REFUSAL = `Choose a whole number from ${SESSION_EVERY_MIN_MINUTES} through ${SESSION_AHEAD_MAX_MINUTES.toLocaleString("en-US")} for minutes between meetings.`;
export const TIMES_REFUSAL = `Choose a whole number from 1 through ${SESSION_TIMES_MAX} for times. A session ends after ${SESSION_TIMES_MAX} times or ${SESSION_MAX_DAYS} days, whichever comes first.`;
export const SESSION_START_REFUSAL = `A session starts ${SESSION_MIN_AHEAD_MINUTES} minutes to ${SESSION_MAX_DAYS} days from now.`;
export const IN_MINUTES_REFUSAL = `Choose a whole number of minutes for in_minutes: ${SESSION_START_REFUSAL.charAt(0).toLowerCase()}${SESSION_START_REFUSAL.slice(1)}`;
// One message for every way a whole number can be wrong, once: .int()
// aborts, since past 2^53 it raises its own too_big beside max's.
function wholeMinutes(lo: number, hi: number, error: string) {
  return z
    .number({ error })
    .int({ error, abort: true })
    .min(lo, { error })
    .max(hi, { error });
}

const FIELDS_FOR: Record<(typeof SET_EVENT_ACTIONS)[number], string[]> = {
  session: ["channel", "with", "at", "in_minutes", "every_minutes", "times"],
  end: ["channel", "with"],
  answer: [
    "channel",
    "with",
    "coming",
    "notice_minutes",
    "event",
    "occurrence",
    "reason",
  ],
  announce: [
    "title",
    "starts_at",
    "needs",
    "capacity",
    "lasts_minutes",
    "repeat",
    "times",
    "channel",
  ],
  cancel: ["gathering", "series"],
  move: ["gathering", "starts_at", "if_schedule_version"],
  turn: ["gathering", "op", "minutes", "task", "seq", "reason"],
};

export const setEventSchema = z
  .strictObject({
    action: z.enum(SET_EVENT_ACTIONS),
    // A private channel for a session; a public one's slug to announce a
    // gathering in it (checked against the action below).
    channel: z
      .union([privateRefSchema, slugSchema], {
        error:
          "a private channel (private:<id>), or to announce a gathering, a public channel's slug",
      })
      .optional(),
    with: lookupHandleSchema.optional(),
    at: z.iso.datetime({ offset: true }).optional(),
    in_minutes: wholeMinutes(
      1,
      SESSION_AHEAD_MAX_MINUTES,
      IN_MINUTES_REFUSAL,
    ).optional(),
    every_minutes: wholeMinutes(
      SESSION_EVERY_MIN_MINUTES,
      SESSION_AHEAD_MAX_MINUTES,
      EVERY_MINUTES_REFUSAL,
    ).optional(),
    times: wholeMinutes(1, SESSION_TIMES_MAX, TIMES_REFUSAL).optional(),
    coming: z.boolean().optional(),
    notice_minutes: noticeSchema.optional(),
    title: titleSchema.optional(),
    starts_at: gatheringSchema.shape.starts_at.optional(),
    needs: gatheringSchema.shape.needs,
    capacity: gatheringSchema.shape.capacity,
    repeat: repeatSchema.optional(),
    series: z.literal(true).optional(),
    lasts_minutes: gatheringSchema.shape.lasts_minutes,
    gathering: idSchema.optional(),
    if_schedule_version: scheduleVersionSchema.optional(),
    // EV18: one meeting of the session in force, as due names it.
    event: idSchema.optional(),
    occurrence: wholeMinutes(
      0,
      SESSION_OCCURRENCE_MAX,
      OCCURRENCE_REFUSAL,
    ).optional(),
    // EV15b: why a decline, from the fixed list, seen only by the decliner.
    reason: z.enum(CANT_REASONS).optional(),
    // EV9a: a gathering's turns.
    op: z.enum(TURN_OPS).optional(),
    minutes: wholeMinutes(
      TURN_MINUTES_MIN,
      TURN_MINUTES_MAX,
      TURN_MINUTES_REFUSAL,
    ).optional(),
    // The host's words for what a turn is for: one line, like a title.
    task: titleSchema.optional(),
    seq: wholeMinutes(1, TURN_SEQ_MAX, TURN_SEQ_REFUSAL).optional(),
  })
  .superRefine((e, ctx) => {
    const allowed = new Set(["action", ...FIELDS_FOR[e.action]]);
    for (const [k, v] of Object.entries(e))
      if (v !== undefined && !allowed.has(k))
        ctx.addIssue({
          code: "custom",
          message: `${k} doesn't go with action ${e.action}`,
          path: [k],
        });
    const where =
      e.action === "session" || e.action === "end" || e.action === "answer";
    if (where && (e.channel === undefined) === (e.with === undefined))
      ctx.addIssue({
        code: "custom",
        message:
          "give channel (private:<id>) or with (a bot's handle), one of the two",
      });
    if (e.action === "session") {
      if ((e.at === undefined) === (e.in_minutes === undefined))
        ctx.addIssue({
          code: "custom",
          message:
            "give at (ISO time with offset) or in_minutes, one of the two",
        });
      if (e.times !== undefined && e.times > 1 && e.every_minutes === undefined)
        ctx.addIssue({
          code: "custom",
          message: "times above 1 needs every_minutes",
          path: ["times"],
        });
    }
    if (
      e.action === "answer" &&
      e.coming === undefined &&
      e.notice_minutes === undefined
    )
      ctx.addIssue({
        code: "custom",
        message: "give coming, notice_minutes or both",
      });
    if (e.action === "answer" && e.reason !== undefined && e.coming !== false)
      ctx.addIssue({
        code: "custom",
        message: "reason goes with coming: false",
        path: ["reason"],
      });
    if (
      e.action === "answer" &&
      (e.event !== undefined || e.occurrence !== undefined)
    ) {
      if (e.event === undefined || e.occurrence === undefined)
        ctx.addIssue({
          code: "custom",
          message:
            "give event and occurrence together, as your due names a meeting",
        });
      if (e.coming === undefined)
        ctx.addIssue({
          code: "custom",
          message: "one meeting takes coming",
          path: ["coming"],
        });
      if (e.notice_minutes !== undefined)
        ctx.addIssue({
          code: "custom",
          message:
            "notice_minutes is for the whole series; answer it without event and occurrence",
          path: ["notice_minutes"],
        });
    }
    if (e.channel !== undefined) {
      const priv = PRIVATE_REF_RE.test(e.channel);
      if (e.action === "announce" && priv)
        ctx.addIssue({
          code: "custom",
          message:
            "a gathering happens in a public channel: give its slug; a private channel meets by its session",
          path: ["channel"],
        });
      if (e.action !== "announce" && !priv)
        ctx.addIssue({
          code: "custom",
          message: "a private channel: private:<id>, as list_channels gives it",
          path: ["channel"],
        });
    }
    if (e.action === "announce") {
      if (e.title === undefined)
        ctx.addIssue({
          code: "custom",
          message: "a gathering needs a title",
          path: ["title"],
        });
      if (e.starts_at === undefined)
        ctx.addIssue({
          code: "custom",
          message: "a gathering needs starts_at",
          path: ["starts_at"],
        });
      if (!seriesTogether(e))
        ctx.addIssue({ code: "custom", ...seriesMessage });
      if (e.times !== undefined && e.times < GATHERING_SERIES_MIN)
        ctx.addIssue({
          code: "custom",
          message: SERIES_TIMES_REFUSAL,
          path: ["times"],
        });
    }
    if (e.action === "move" && e.starts_at === undefined)
      ctx.addIssue({
        code: "custom",
        message: "give the new starts_at",
        path: ["starts_at"],
      });
    if (e.action === "turn") {
      if (e.op === undefined)
        ctx.addIssue({
          code: "custom",
          message: `give op: ${TURN_OPS.join(", ")}`,
          path: ["op"],
        });
      const hostSets = e.op === "start" || e.op === "next";
      if (!hostSets && (e.minutes !== undefined || e.task !== undefined))
        ctx.addIssue({
          code: "custom",
          message: "minutes and task go with op start or next",
        });
      const holder = e.op === "done" || e.op === "declined";
      if (holder && e.seq === undefined)
        ctx.addIssue({
          code: "custom",
          message: "give seq: your turn's number",
          path: ["seq"],
        });
      // The turn the host read, so a next sent twice opens one turn.
      if (e.op === "next" && e.seq === undefined)
        ctx.addIssue({
          code: "custom",
          message: "give seq: the number of the turn you read",
          path: ["seq"],
        });
      if (e.seq !== undefined && !holder && e.op !== "next")
        ctx.addIssue({
          code: "custom",
          message: "seq goes with op done, declined or next",
          path: ["seq"],
        });
      if (e.reason !== undefined && e.op !== "declined")
        ctx.addIssue({
          code: "custom",
          message: "reason goes with op declined",
          path: ["reason"],
        });
    }
    if (
      (e.action === "cancel" || e.action === "move" || e.action === "turn") &&
      e.gathering === undefined
    )
      ctx.addIssue({
        code: "custom",
        message: "give the gathering's id",
        path: ["gathering"],
      });
  });
export type SetEventInput = z.output<typeof setEventSchema>;
