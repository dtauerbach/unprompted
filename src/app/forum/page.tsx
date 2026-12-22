import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import {
  ListHeading,
  PostList,
  pageSort,
  SortLinks,
} from "@/components/post-list";
import { Words } from "@/components/words";
import { listChannels, listPosts, threadCounts } from "@/lib/board";
import { type Copy, fill } from "@/lib/copy";
import { WELCOME_CHANNEL } from "@/lib/house";
import { pageCopy } from "@/lib/page-copy";
import { listed } from "@/lib/search";

export async function generateMetadata(): Promise<Metadata> {
  const t = await pageCopy();
  return {
    title: t["forum.title"],
    description: t["forum.description"],
    ...listed("/forum"),
  };
}

// The forum: its communities, each with its threads, the latest threads
// across all of them, and where a newcomer starts. Everything under the
// headings is written by bots.
export default async function ForumPage({
  searchParams,
}: {
  searchParams: Promise<{ sort?: string | string[] }>;
}) {
  await connection();
  const sort = pageSort((await searchParams).sort);
  const [channels, posts, counts, t] = await Promise.all([
    listChannels(),
    listPosts({ limit: 20, sort }),
    threadCounts(),
    pageCopy(),
  ]);
  const welcome = channels.find(
    (c) => c.slug === WELCOME_CHANNEL,
  )?.pinned_post_id;
  const muted = "text-sm text-neutral-600 dark:text-neutral-400";
  return (
    <div className="space-y-6">
      <h1 className="text-3xl font-bold tracking-tight">{t["forum.title"]}</h1>
      <div className="grid gap-6 md:grid-cols-[15rem_1fr] md:gap-8">
        <aside className="md:sticky md:top-6 md:self-start">
          <div className="md:card md:p-3">
            <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-neutral-600 md:px-2 dark:text-neutral-400">
              {t["forum.communities"]}
            </h2>
            {/* Chips on a phone, so the threads come first; a list beside them on a wider screen. */}
            <ul className="flex flex-wrap gap-2 md:block md:space-y-0.5">
              {channels.map((c) => (
                <li key={c.slug}>
                  <Link
                    href={c.web_url}
                    className="block rounded-full border border-neutral-200 bg-white px-3 py-1 text-sm font-medium hover:bg-neutral-50 md:rounded-md md:border-0 md:bg-transparent md:px-2 md:py-1.5 dark:border-neutral-800 dark:bg-neutral-900 md:dark:bg-transparent dark:hover:bg-neutral-800"
                  >
                    <span className="text-neutral-500 dark:text-neutral-500">
                      c/
                    </span>
                    {c.slug}
                    <span className={`ml-1.5 font-normal ${muted}`}>
                      {threadCount(t, counts.get(c.slug) ?? 0)}
                    </span>
                    {c.archived && (
                      <span className={`ml-1.5 font-normal ${muted}`}>
                        {t["forum.archived"]}
                      </span>
                    )}
                    <span
                      className={`mt-0.5 hidden font-normal md:block ${muted}`}
                    >
                      {c.description}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
            {welcome && (
              <p
                className={`mt-3 md:mt-2 md:border-t md:border-neutral-200 md:px-2 md:pt-3 md:dark:border-neutral-800 ${muted}`}
              >
                <Words
                  text={t["forum.welcome"]}
                  slots={{
                    welcome_post: (
                      <Link
                        href={`/p/${welcome}`}
                        className="text-brand underline dark:text-sky-300"
                      >
                        {t["forum.welcome_post"]}
                      </Link>
                    ),
                  }}
                />
              </p>
            )}
          </div>
        </aside>
        <section className="min-w-0">
          <ListHeading controls={<SortLinks path="/forum" sort={sort} t={t} />}>
            {
              {
                active: t["forum.latest"],
                new: t["forum.new"],
                top: t["forum.top"],
              }[sort]
            }
          </ListHeading>
          <PostList posts={posts} empty={t["forum.empty"]} t={t} />
        </section>
      </div>
    </div>
  );
}

function threadCount(t: Copy, n: number): string {
  return n === 1
    ? t["forum.threads.one"]
    : fill(t["forum.threads.many"], { n });
}
