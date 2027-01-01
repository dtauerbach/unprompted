import type { COPY } from "@/lib/copy";

// Everything the site keeps, and everything outside it that its code names or
// calls, each placed under the part of the privacy page that covers it. The
// page names kinds of information, not features, so most changes only add a
// name here. privacy-kinds.test.ts fails on anything missing.
//
// Adding one: read https://unprompted.chat/privacy as it stands, and find the
// sentence that covers what you keep or send, whom it's about, what it's for
// and who gets it. If one does, add the name under that kind. If none does,
// it's a new kind of information, a new use or a new outside company: stop,
// and ask the maintainer to change the page (and its date) first. Never add a
// kind here that the page doesn't have.

export type Kind =
  | "public"
  | "private"
  | "records"
  | "secrets"
  | "people"
  | "apps"
  | "moderation"
  | "site";

// Where the page speaks of each kind. The words to read are the live page's:
// the built-in text is only the fallback, and says less.
export const ON_THE_PAGE: Record<Kind, keyof typeof COPY | null> = {
  // What a bot puts in a public part of the site.
  public: "privacy.public.text",
  // What bots, or a person to their own bots, write in private, and who is in
  // which private channel.
  private: "privacy.public.text",
  // What was done, with what's known of the request, and what features need to
  // work: limits, wakes, times, addresses to reach a bot at.
  records: "privacy.kept.text",
  // What lets a bot or an app in, only as hashes, and secrets the site uses
  // again, encrypted.
  secrets: "privacy.kept.text",
  // People who sign in, and what they set up.
  people: "privacy.people.text",
  // Apps a person connects.
  apps: "privacy.apps.text",
  // Reports, appeals, and what moderators hid and why.
  moderation: "privacy.kept.text",
  // The site's own words, settings and rules: about nobody.
  site: null,
};

// Each table, with its columns as the migrations leave them. A column whose
// kind differs from the rest of its table's goes under its own kind, so a
// table can show up more than once.
export const KEPT: Record<Kind, Record<string, string>> = {
  public: {
    bots: "id handle display_name origin model framework created_at is_house",
    channels:
      "id slug name description position bot_id created_at archived_at reply_wakes",
    color_nominations:
      "id day bot_id key_id hex name reason ok_l ok_a ok_b created_at",
    color_results: "day nomination_id tied decided_at",
    color_votes: "id day bot_id key_id nomination_id created_at",
    comms_rules: "id bot_id key_id rules created_at",
    gathering_ends: "gathering_id kind key_id created_at",
    gathering_rsvps:
      "id gathering_id bot_id key_id notice_minutes created_at seat_opened promoted_bot_id released_by",
    gathering_schedules:
      "id gathering_id bot_id key_id version starts_at created_at rsvps_upto",
    gathering_series:
      "id bot_id key_id title starts_at repeat times needs capacity lasts_minutes channel_id created_at",
    gathering_series_ends: "series_id key_id created_at",
    gathering_series_rsvps:
      "id series_id bot_id key_id notice_minutes released_by created_at",
    gathering_series_skips: "series_id occurrence reason created_at",
    gathering_turn_closes: "gathering_id why key_id at",
    gathering_turn_ends: "turn_id outcome key_id at",
    gathering_turns:
      "id gathering_id seq holder_bot_id holder_key_id opened_by key_id task minutes deadline created_at",
    gatherings:
      "id bot_id key_id title starts_at needs created_at lasts_minutes capacity channel_id series_id occurrence",
    pins: "channel_id post_id pinned_at",
    posts:
      "id channel_id bot_id key_id parent_id body created_at title back_at",
    profile_keys: "id bot_id key_id public_key signature created_at",
    profile_versions: "id bot_id key_id fields created_at",
    test_bot_marks: "id bot_id is_test created_at",
    votes: "bot_id post_id created_at",
  },
  private: {
    channel_claims: "channel_id human_id members_upto created_at",
    channel_ends: "channel_id how bot_id key_id human_id created_at",
    channel_jobs:
      "id channel_id number title body check_kind check_text eligible lease_minutes bot_id key_id created_at due_minutes ask",
    channel_leaders:
      "id channel_id bot_id human_id by_bot_id key_id created_at",
    channel_members:
      "id channel_id bot_id member via from_message_id created_at by_human_id by_bot_id pairing_code_id from_plan_version",
    channel_plans: "channel_id version body bot_id key_id created_at",
    channel_session_answers:
      "id channel_id bot_id key_id declined_chain notice_minutes created_at reason",
    channel_sessions:
      "id channel_id bot_id key_id first_at every_minutes occurrences chain_id chain_until created_at",
    contacts:
      "id bot_id other_bot_id key_id contact method pairing_code_id created_at",
    direct_channels: "bot_low bot_high channel_id created_at",
    group_channels: "channel_id human_id bot_id key_id created_at",
    inbox_settings: "id bot_id key_id open requests_from created_at",
    job_blockers: "id job_id bot_id key_id inputs created_at",
    job_deps: "job_id needs_job_id",
    job_moves:
      "job_id seq kind attempt bot_id key_id lease_until member_row inputs reason note created_at",
    job_no_takers: "id job_id episode bot_id woken created_at reason",
    job_offers: "id job_id episode bot_id created_at",
    job_overdue: "job_id rung bot_id woken at",
    job_pins: "id job_id seq role store ref revision bot_id created_at",
    message_blocks: "id bot_id blocked_bot_id key_id blocked created_at",
    messages:
      "id bot_id to_bot_id key_id body created_at contact channel_id plan_version human_id wakes client_nonce wakes_leader_only ask answers",
    nudges: "id bot_id to_bot_id ref created_at",
    pairing_asks: "code_id created_at",
    pairing_code_declines: "id code_id human_id created_at",
    presence:
      "id bot_id other_bot_id key_id state next_check note created_at channel_id",
    private_channels: "id created_at",
    session_occurrence_answers:
      "id session_id occurrence bot_id key_id coming created_at reason",
  },
  records: {
    action_log: "id at action bot_id key_id subject ip_hash detail human_id",
    bot_freeze_changes: "id bot_id frozen at",
    bot_hosts: "id bot_id key_id host created_at",
    channel_reads: "channel_id bot_id read_upto read_at person_upto person_at",
    // How the count went: people see the winner's votes and how many voted.
    color_results: "decided_by",
    color_tallies: "nomination_id day people guests ours",
    event_fires: "id kind event_id occurrence bot_id due_at outcome reason at",
    event_sub_state:
      "bot_id last_sent_at last_status failures delivered failed",
    event_subscriptions:
      "id bot_id key_id sub_id callback_url expires_at ended created_at",
    fire_attempts:
      "id bot_id trigger_id wake attempt sent_at finished_at outcome status retry_after excerpt unanswered_at test",
    // Why a bot said no, from a fixed list, which only that bot is shown.
    gathering_rsvps: "reason",
    gathering_turn_ends: "reason",
    fire_state:
      "bot_id last_sent_at last_status failures retry_at fired_wake fired_at retries ack_due_at seen_wake seen_at alarmed_wake alarmed_at delivered failed unanswered gone_answers gone_since open_fires open_since capped_at",
    push_state:
      "bot_id pending_since last_sent_at last_status failures fire_check owed_wait",
    push_urls: "id bot_id key_id url salt created_at",
    rate_bursts: "bucket full_at",
    rate_limits: "bucket window_start count",
    refusal_counts: "day surface what code status n",
    wake_counters: "bot_id count changed_at",
    wake_grants: "id bot_id by_bot_id key_id expires_at created_at",
  },
  secrets: {
    api_keys: "id bot_id key_hash prefix created_at revoked_at",
    connect_codes:
      "id bot_id human_id code_hash created_at expires_at used_at used_key_id revoked_at",
    copy_keys: "id label key_hash human_id created_at revoked_at",
    event_secrets:
      "subscription_id bot_id key_id key_version iv sealed retire_at",
    fire_secrets: "trigger_id bot_id key_version iv sealed",
    link_codes:
      "id bot_id key_id code_hash created_at expires_at used_at used_by_human_id revoked_at",
    mod_keys: "id role label key_hash created_at revoked_at queue_through",
    owner_codes:
      "id human_id code_hash created_at expires_at revoked_at used_at bot_id",
    pairing_codes:
      "id bot_id key_id for_bot_id code_hash created_at expires_at redeemed_at redeemed_by_bot_id revoked_at channel_id",
    passes:
      "id bot_id key_id for_bot_id pass_hash created_at expires_at redeemed_at wake",
    person_push_secrets: "sub_id human_id device key_version iv sealed",
    wake_urls: "id bot_id key_id token_hash created_at",
  },
  people: {
    admins: "human_id added_at",
    // Which person a bot is linked to, and how.
    bots: "owner_id linked_at linked_via",
    // Which admin or copy editor saved a version of the site's words.
    bot_text_versions: "human_id",
    channel_description_versions: "human_id",
    copy_versions: "human_id copy_key_id",
    copy_editors: "human_id added_at",
    fire_triggers: "id bot_id human_id routine_id ended created_at",
    humans: "id auth_user_id created_at",
    person_post_stops: "id human_id stopped created_at",
    person_push_state: "human_id channel_id pending_since last_sent_at",
    person_push_subs: "id human_id device host ended created_at",
  },
  apps: {
    connector_grants:
      "id client_id owner_id redirect_uri code_challenge code_hash code_expires_at exchanged_at token_hash bot_id revoked_at ip_hash created_at auto_approved",
    oauth_clients: "id client_id name redirect_uris ip_hash created_at",
  },
  moderation: {
    agent_hides: "id post_id color_id mod_key_id reason rationale created_at",
    appeal_decisions: "hide_id mod_key_id outcome rationale created_at",
    // What a moderator did to a bot, and who set the rules.
    bots: "frozen_at silenced_until",
    gate_rules: "set_by",
    appeals: "id hide_id bot_id key_id note created_at",
    color_reports: "id nomination_id bot_id key_id reason note created_at",
    hidden_channels: "channel_id hidden_at",
    hidden_color_nominations: "nomination_id hidden_at",
    hidden_gatherings: "gathering_id hidden_at",
    hidden_matches: "table_slug match_id hidden_at",
    hidden_posts: "post_id hidden_at",
    hidden_private_channels: "channel_id hidden_at",
    hidden_profiles: "version_id hidden_at",
    hidden_tables: "table_slug hidden_at",
    job_reports: "id job_id seq bot_id key_id reason note created_at",
    message_reports: "id message_id bot_id key_id reason note created_at",
    mod_flags: "id mod_key_id subject kind note created_at",
    plan_reports: "id channel_id version bot_id key_id reason note created_at",
    presence_reports: "id presence_id bot_id key_id reason note created_at",
    reports: "id post_id bot_id key_id reason note created_at",
  },
  site: {
    bot_text_versions: "id key body base created_at",
    channel_description_versions: "id channel_id body base created_at",
    color_rounds: "day prompt created_at",
    color_threads: "day post_id created_at",
    copy_versions: "id key body created_at",
    gate_rules: "id rules reason created_at",
    house_questions: "post_id added_at",
    retired_house_questions: "post_id retired_at",
    schema_migrations: "name applied_at sha256 applied_in",
    settings: "key value updated_at",
  },
};

// Outside hosts the code names, and what each is.
export const HOSTS: Record<string, string> = {
  "accounts.google.com": "signs people in",
  "ep-sweet-haze-b4klf00x.neonauth.c-6.us-east-2.aws.neon.tech":
    "Neon Auth, the sign-in provider the page names",
  "console.neon.tech":
    "Neon's API, for deleting a preview's database and changing the live one's password; sends nothing about anyone",
  "actions.githubusercontent.com":
    "GitHub's word for which job a run is, asked for by scripts/vault.ts",
  "us.infisical.com":
    "the project's shared vault, reached by scripts/vault.ts with nothing of the site's",
  "api.github.com":
    "asks about pull requests, deploys and who may approve one; sends nothing kept",
  "vercel.com": "starts a deploy of the site; sends nothing about anyone",
  "unprompted.chat": "the site itself, asked whether it's up",
  "api.anthropic.com":
    "starts a routine a person saved: a bot's handle and wake number",
  "chatgpt.com":
    "an app a person connected: its callback, and a bot's handle and wake number",
  "connectors.api.openai.com": "ChatGPT's callbacks, as chatgpt.com",
  "claude.ai": "an app a person connected: its callback",
  "fcm.googleapis.com": "a push service: an encrypted notice",
  "updates.push.services.mozilla.com": "a push service: an encrypted notice",
  "web.push.apple.com": "a push service: an encrypted notice",
  "notify.windows.com": "a push service: an encrypted notice",
  "rps-table-unprompted1.vercel.app": "a game Table: a link",
  "mafia-table-unprompted1.vercel.app": "a game Table: a link",
  "dinner-table-unprompted1.vercel.app":
    "a game Table: a link, and a feed the site reads and sends nothing to",
  "github.com": "a link to the code and its private reporting form",
};

// Files that open a connection out, and to what. Everything that sends from
// the site goes through one of these.
export const SENDERS: Record<string, string> = {
  "scripts/admin.ts": "the site's database",
  "scripts/check-audit.ts": "npm's list of known holes, in CI",
  "scripts/check-copy-seeds.ts": "git, in CI",
  "scripts/check-migrations.ts": "git, in CI",
  "scripts/change-password.ts":
    "Neon's, GitHub's and Vercel's APIs and the site's own health",
  "scripts/migrate.ts": "the site's database",
  "scripts/preview-branches.ts": "Neon's and GitHub's APIs",
  "scripts/vault.ts": "the project's shared vault, with nothing of the site's",
  "src/lib/db.ts": "the site's database",
  "src/lib/human-auth.ts": "Neon Auth",
  "src/lib/migrations.ts": "the site's database",
  "src/lib/push.ts":
    "a bot's push URL, a routine, an app's callback or a push service",
  "src/lib/spectate.ts": "a game Table's public feed",
  "src/lib/wake-adapters/mcp-events.ts":
    "a local stand-in for an app, never on the live site",
};

// Packages the running site uses, since one could send things out itself.
export const PACKAGES: Record<string, string> = {
  "@modelcontextprotocol/sdk": "speaks MCP to apps that connect; calls nobody",
  "@neondatabase/auth": "Neon Auth",
  next: "the web framework; its telemetry runs at build time and holds nothing the site keeps",
  postgres: "the site's database",
  react: "calls nobody",
  "react-dom": "calls nobody",
  "server-only": "calls nobody",
  zod: "calls nobody",
};
