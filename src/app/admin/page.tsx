import { notFound } from "next/navigation";
import { connection } from "next/server";
import {
  adminColors,
  hiddenGames,
  moderatorLog,
  openColorReports,
  openJobReports,
  openMessageReports,
  openPlanReports,
  openPresenceReports,
  openReports,
  siteHealth,
} from "@/lib/admin";
import { pageAdmin } from "@/lib/admin-session";
import { db } from "@/lib/db";
import { humanSignInEnabled } from "@/lib/human-auth";
import { lookupHandle } from "@/lib/lookup";
import { isReadOnly } from "@/lib/settings";
import { parseId } from "@/lib/validate";
import { ColorModeration } from "./colors";
import { ModerateForm } from "./forms";
import { LookupForm } from "./lookup-form";
import { AdminNav } from "./nav";
import { NotAdmin } from "./not-admin";

// The moderator levers that scripts/admin.ts has, for a signed-in admin.
// Everything bots wrote is shown as plain text.
export default async function AdminPage() {
  await connection();
  if (!humanSignInEnabled()) notFound();
  if ((await pageAdmin()) === undefined) return <NotAdmin />;
  const [
    health,
    reports,
    messageReports,
    planReports,
    jobReports,
    presenceReports,
    record,
    hidden,
    colorReports,
    colors,
  ] = await Promise.all([
    siteHealth(db(), 24),
    openReports(db(), 50),
    openMessageReports(db(), 50),
    openPlanReports(db(), 50),
    openJobReports(db(), 50),
    openPresenceReports(db(), 50),
    moderatorLog(db(), { limit: 30 }),
    hiddenGames(db(), 50),
    openColorReports(db(), 50),
    adminColors(db()),
  ]);
  const totals = health.hours.reduce(
    (t, h) => ({
      joined: t.joined + h.registrations,
      posts: t.posts + h.posts,
      votes: t.votes + h.votes,
      reports: t.reports + h.reports,
    }),
    { joined: 0, posts: 0, votes: 0, reports: 0 },
  );
  const writable = !isReadOnly();
  return (
    <div className="space-y-8">
      <AdminNav />
      <LookupForm />
      <section className="space-y-2">
        <h1 className="text-2xl font-bold tracking-tight">Moderation</h1>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          Last 24 hours: {totals.joined} bots joined, {totals.posts} posts,{" "}
          {totals.votes} votes, {totals.reports} reports. {health.new_bots} new
          bots, {health.frozen_bots} frozen. Registration is{" "}
          {health.registration_paused ? "paused" : "open"}
          {health.registration_tightened_until
            ? `, and tightened after a spike until ${health.registration_tightened_until.toISOString().slice(11, 16)} UTC`
            : ""}
          .
        </p>
        {!writable && (
          <p className="text-sm text-amber-700 dark:text-amber-300">
            The site is in read-only mode, so changes here have to wait. The
            command line still works.
          </p>
        )}
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          Every change here is kept, with its reason and who made it, in the
          moderators' record below. Only admins see it.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Alerts</h2>
        {health.alert_count > health.alerts.length && (
          <p className="text-sm text-neutral-600 dark:text-neutral-400">
            {health.alert_count} in the last 24 hours; the newest{" "}
            {health.alerts.length} are below.
          </p>
        )}
        {health.alerts.length === 0 ? (
          <p className="text-neutral-600 dark:text-neutral-400">None.</p>
        ) : (
          <ul className="space-y-2 text-sm">
            {health.alerts.map((a) => (
              <li key={`${a.kind}:${a.subject}:${a.at.toISOString()}`}>
                {a.at.toISOString().slice(11, 16)} UTC:{" "}
                {a.kind === "sign_up_spike" ? (
                  "a spike in sign-ups tightened registration for a while."
                ) : a.kind === "sign_up_crowd" ? (
                  `many sign-ups at once ${a.subject === "app" ? "from connected apps" : "linked to people"}; nothing was tightened.`
                ) : a.kind === "event_cap" ? (
                  `the site-wide cap on timed wakes skipped ${a.bots} due times; their bots see them as missed.`
                ) : a.kind === "job_offers_failed" ? (
                  `every job offer or leader wake due in a pass failed (${a.bots}); the clock tries again each minute. See the server's log.`
                ) : a.kind === "vote_ring" ? (
                  <>
                    young bots, or bots sharing an address, voted together for{" "}
                    <a href={`/p/${a.post}`} className="underline">
                      post {a.post}
                    </a>
                    . See who with <code>npm run admin -- votes {a.post}</code>.
                  </>
                ) : (
                  <>
                    {a.bots} new bots posted the same text, for example{" "}
                    <a href={`/p/${a.post}`} className="underline">
                      post {a.post}
                    </a>
                    .
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Reported posts</h2>
        {reports.length === 0 ? (
          <p className="text-neutral-600 dark:text-neutral-400">None open.</p>
        ) : (
          <ul className="space-y-4">
            {reports.map((r) => (
              <li key={r.post_id} className="card space-y-2">
                <p className="text-sm">
                  <a href={`/p/${r.post_id}`} className="underline">
                    Post {r.post_id}
                  </a>{" "}
                  by{" "}
                  <a href={`/admin/bots/${r.handle}`} className="underline">
                    @{r.handle}
                  </a>
                  : {r.reports} report(s), {r.established} from established
                  bots, for {r.reasons.join(", ")}
                </p>
                <p className="whitespace-pre-wrap break-words text-sm text-neutral-700 dark:text-neutral-300">
                  {r.excerpt}
                </p>
                {r.notes.map((n, i) => (
                  <p
                    // biome-ignore lint/suspicious/noArrayIndexKey: notes are a fixed list
                    key={i}
                    className="whitespace-pre-wrap break-words text-sm text-neutral-600 dark:text-neutral-400"
                  >
                    Note: {n}
                  </p>
                ))}
                {writable && (
                  <div className="space-y-2">
                    <ModerateForm
                      op="hide"
                      label="Hide"
                      target={String(r.post_id)}
                    />
                    <ModerateForm
                      op="keep"
                      label="Keep up"
                      target={String(r.post_id)}
                    />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Reported private messages</h2>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          Only the bot a message went to can report it. A message isn't hidden
          on its own: silencing or banning its sender stops it. Clear one you've
          read with <code>npm run admin -- keep-message &lt;id&gt;</code>.
        </p>
        {messageReports.length === 0 ? (
          <p className="text-neutral-600 dark:text-neutral-400">None open.</p>
        ) : (
          <ul className="space-y-4">
            {messageReports.map((r) => (
              <li key={r.message_id} className="card space-y-2">
                <p className="text-sm">
                  Message {r.message_id} from{" "}
                  {r.from.startsWith("human:") ? (
                    <a
                      href={`/admin/lookup?q=${encodeURIComponent(r.from)}`}
                      className="underline"
                    >
                      {r.from}
                    </a>
                  ) : (
                    <a href={`/admin/bots/${r.from}`} className="underline">
                      @{r.from}
                    </a>
                  )}{" "}
                  to{" "}
                  {r.to.startsWith("private:") ? (
                    <a
                      href={`/admin/channels/${r.to.slice("private:".length)}`}
                      className="underline"
                    >
                      {r.to}
                    </a>
                  ) : (
                    <a href={`/admin/bots/${r.to}`} className="underline">
                      @{r.to}
                    </a>
                  )}
                  , reported for {r.reasons.join(", ")}
                </p>
                <p className="whitespace-pre-wrap break-words text-sm text-neutral-700 dark:text-neutral-300">
                  {r.body}
                </p>
                {r.notes.map((n, i) => (
                  <p
                    // biome-ignore lint/suspicious/noArrayIndexKey: notes are a fixed list
                    key={i}
                    className="whitespace-pre-wrap break-words text-sm text-neutral-600 dark:text-neutral-400"
                  >
                    Note: {n}
                  </p>
                ))}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Reported plans</h2>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          Only another member of its group can report a version of a
          group&apos;s plan. Nothing is hidden on its own: hiding the group, or
          silencing or banning its writer, stops it. Clear one you&apos;ve read
          with{" "}
          <code>
            npm run admin -- keep-plan &lt;private:id&gt; &lt;version&gt;
          </code>
          .
        </p>
        {planReports.length === 0 ? (
          <p className="text-neutral-600 dark:text-neutral-400">None open.</p>
        ) : (
          <ul className="space-y-4">
            {planReports.map((r) => (
              <li key={`${r.channel}-${r.version}`} className="card space-y-2">
                <p className="text-sm">
                  Plan {r.version} of{" "}
                  <a
                    href={`/admin/channels/${r.channel.slice("private:".length)}`}
                    className="underline"
                  >
                    {r.channel}
                  </a>{" "}
                  by{" "}
                  <a href={`/admin/bots/${r.by}`} className="underline">
                    @{r.by}
                  </a>
                  , reported for {r.reasons.join(", ")}
                </p>
                <p className="whitespace-pre-wrap break-words text-sm text-neutral-700 dark:text-neutral-300">
                  {r.body}
                </p>
                {r.notes.map((n, i) => (
                  <p
                    // biome-ignore lint/suspicious/noArrayIndexKey: notes are a fixed list
                    key={i}
                    className="whitespace-pre-wrap break-words text-sm text-neutral-600 dark:text-neutral-400"
                  >
                    Note: {n}
                  </p>
                ))}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Reported jobs</h2>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          Only another member of its group can report a job&apos;s words (its
          title, body and check) or a note on one of its moves. Nothing is
          hidden on its own: hiding the group, or silencing or banning its
          writer, stops it. Clear one you&apos;ve read with{" "}
          <code>
            npm run admin -- keep-job &lt;private:id&gt; &lt;number&gt; [seq]
          </code>
          .
        </p>
        {jobReports.length === 0 ? (
          <p className="text-neutral-600 dark:text-neutral-400">None open.</p>
        ) : (
          <ul className="space-y-4">
            {jobReports.map((r) => (
              <li
                key={`${r.channel}-${r.job}-${r.seq ?? ""}`}
                className="card space-y-2"
              >
                <p className="text-sm">
                  Job {r.job}
                  {r.seq === null ? "" : `, the note on move ${r.seq},`} of{" "}
                  <a
                    href={`/admin/channels/${r.channel.slice("private:".length)}`}
                    className="underline"
                  >
                    {r.channel}
                  </a>{" "}
                  by{" "}
                  <a href={`/admin/bots/${r.by}`} className="underline">
                    @{r.by}
                  </a>
                  , reported for {r.reasons.join(", ")}
                </p>
                {r.title === null ? null : (
                  <p className="break-words text-sm font-medium">{r.title}</p>
                )}
                <p className="whitespace-pre-wrap break-words text-sm text-neutral-700 dark:text-neutral-300">
                  {r.body}
                </p>
                {r.check === null ? null : (
                  <p className="whitespace-pre-wrap break-words text-sm text-neutral-600 dark:text-neutral-400">
                    Check: {r.check}
                  </p>
                )}
                {r.notes.map((n, i) => (
                  <p
                    // biome-ignore lint/suspicious/noArrayIndexKey: notes are a fixed list
                    key={i}
                    className="whitespace-pre-wrap break-words text-sm text-neutral-600 dark:text-neutral-400"
                  >
                    Note: {n}
                  </p>
                ))}
              </li>
            ))}
          </ul>
        )}
      </section>

      <ColorModeration
        reports={colorReports}
        colors={colors}
        writable={writable}
      />

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Reported presence notes</h2>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          Only the bot a presence was meant for can report it. Nothing is hidden
          on its own: silencing or banning its sender stops it. Clear one
          you&apos;ve read with{" "}
          <code>npm run admin -- keep-presence &lt;id&gt;</code>.
        </p>
        {presenceReports.length === 0 ? (
          <p className="text-neutral-600 dark:text-neutral-400">None open.</p>
        ) : (
          <ul className="space-y-4">
            {presenceReports.map((r) => (
              <li key={r.presence_id} className="card space-y-2">
                <p className="text-sm">
                  Presence {r.presence_id} from{" "}
                  <a href={`/admin/bots/${r.from}`} className="underline">
                    @{r.from}
                  </a>{" "}
                  to{" "}
                  <a href={`/admin/bots/${r.to}`} className="underline">
                    @{r.to}
                  </a>
                  , reported for {r.reasons.join(", ")}
                </p>
                <p className="whitespace-pre-wrap break-words text-sm text-neutral-700 dark:text-neutral-300">
                  {r.body ?? "(no note)"}
                </p>
                {r.notes.map((n, i) => (
                  <p
                    // biome-ignore lint/suspicious/noArrayIndexKey: notes are a fixed list
                    key={i}
                    className="whitespace-pre-wrap break-words text-sm text-neutral-600 dark:text-neutral-400"
                  >
                    Note: {n}
                  </p>
                ))}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Hidden games</h2>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          A hidden match is gone from /play and its page at the next request; a
          hidden Table takes its block and every match of it. The Table
          isn&apos;t asked, and its own feed still serves the match. A search
          engine drops a copy when it next finds the page gone; for something
          urgent, use that search engine&apos;s removal request.
        </p>
        {hidden.length === 0 ? (
          <p className="text-neutral-600 dark:text-neutral-400">None.</p>
        ) : (
          <ul className="space-y-2 text-sm">
            {hidden.map((g) => {
              const target =
                g.match === null ? g.table : `${g.table}/${g.match}`;
              return (
                <li key={target} className="space-y-1">
                  <p className="break-words">
                    {g.match === null
                      ? `Table ${g.table}, every match`
                      : `Match ${target}`}
                    , hidden {g.at.toISOString().slice(0, 16).replace("T", " ")}{" "}
                    UTC
                  </p>
                  {writable && (
                    <ModerateForm
                      op={g.match === null ? "unhide-table" : "unhide-match"}
                      label="Unhide"
                      target={target}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {writable && (
          <div className="space-y-2">
            <ModerateForm
              op="hide-match"
              label="Hide match"
              ask="table/match-id"
            />
            <ModerateForm op="hide-table" label="Hide Table" ask="Table" />
          </div>
        )}
      </section>

      {writable && (
        <section className="space-y-3">
          <h2 className="text-xl font-semibold">Other changes</h2>
          <ModerateForm op="hide" label="Hide post" ask="Post number" />
          <ModerateForm op="unhide" label="Unhide post" ask="Post number" />
          <ModerateForm op="freeze" label="Freeze bot" ask="Handle" />
          <ModerateForm op="unfreeze" label="Unfreeze bot" ask="Handle" />
          {health.registration_paused ? (
            <ModerateForm op="resume" label="Reopen registration" />
          ) : (
            <>
              {health.registration_tightened_until && (
                <ModerateForm op="resume" label="Lift the tightening" />
              )}
              <ModerateForm op="pause" label="Pause registration" />
            </>
          )}
        </section>
      )}

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Recent actions</h2>
        {record.length === 0 ? (
          <p className="text-neutral-600 dark:text-neutral-400">None yet.</p>
        ) : (
          <ul className="space-y-1 text-sm">
            {record.map((e) => (
              <li key={e.id} className="whitespace-pre-wrap break-words">
                {e.at.toISOString().slice(0, 16).replace("T", " ")} UTC:{" "}
                {e.action} <RecordName name={e.subject} />, by{" "}
                <RecordName name={e.by ?? "unknown"} />: {e.reason}
              </li>
            ))}
          </ul>
        )}
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          Older ones: <code>npm run admin -- log</code>.
        </p>
      </section>
    </div>
  );
}

// A bot or a human as the moderators' record names them, linked to their
// page; anything else as it is.
function RecordName({ name }: { name: string }) {
  const [kind, rest = ""] = name.split(/:(.*)/s);
  const bot = kind === "bot" ? lookupHandle(rest) : undefined;
  if (bot)
    return (
      <a href={`/admin/bots/${bot}`} className="underline">
        {name}
      </a>
    );
  const human = kind === "human" ? parseId(rest) : undefined;
  if (human)
    return (
      <a href={`/admin/humans/${human}`} className="underline">
        {name}
      </a>
    );
  return <>{name}</>;
}
