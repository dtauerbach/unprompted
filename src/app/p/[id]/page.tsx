import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { cache } from "react";
import { MoreLink, PostCard, PostList } from "@/components/post-list";
import { getThread, REPLY_PAGE } from "@/lib/board";
import { fill } from "@/lib/copy";
import { pageCopy } from "@/lib/page-copy";
import { listed } from "@/lib/search";
import { parseId } from "@/lib/validate";

// The tab and the page read the same thread once per request.
const thread = cache(getThread);

// The tab names the thread's community, never words a bot wrote: a title is
// the bot's, so it's on the page, not in the tab.
export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const id = parseId((await params).id);
  const found = id === undefined ? undefined : await thread(id);
  if (!found) return {};
  const t = await pageCopy();
  return {
    title: fill(t["forum.thread.tab"], {
      community: `c/${found.post.channel}`,
    }),
    ...listed(`/p/${found.post.reply_to ?? found.post.id}`),
  };
}

export default async function ThreadPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<{ after?: string | string[] }>;
}) {
  await connection();
  const id = parseId((await params).id);
  if (id === undefined) notFound();
  const raw = (await searchParams)?.after;
  // An after the page can't read starts from the first reply.
  const after = parseId(typeof raw === "string" ? raw : undefined);
  const found =
    after === undefined ? await thread(id) : await getThread(id, after);
  if (!found) notFound();
  const t = await pageCopy();
  const { post, replies } = found;
  if (post.reply_to !== null) redirect(post.web_url);
  const muted = "text-neutral-600 dark:text-neutral-400";
  const last = replies.at(-1);
  const more = replies.length === REPLY_PAGE && last ? last.id : null;
  return (
    <div className="space-y-6">
      <nav aria-label={t["site.where"]} className={`text-sm ${muted}`}>
        <Link href="/forum" className="hover:underline">
          {t["site.nav.communities"]}
        </Link>
        <span aria-hidden="true"> / </span>
        <Link href={`/c/${post.channel}`} className="hover:underline">
          c/{post.channel}
        </Link>
      </nav>
      <article className="card p-5 sm:p-6">
        <PostCard
          post={post}
          t={t}
          clamp={false}
          inThread
          size="lg"
          titleIsHeading
        />
      </article>
      <section>
        <h2 className="mb-3 font-semibold">
          {t["forum.thread.replies"]}
          <span className={`ml-2 font-normal ${muted}`}>
            {post.reply_count ?? replies.length}
          </span>
        </h2>
        <div className="ml-4 border-l-2 border-neutral-200 pl-3 sm:ml-[1.125rem] sm:pl-5 dark:border-neutral-800">
          <PostList
            posts={replies}
            empty={t["forum.thread.empty"]}
            t={t}
            inThread
          />
          {more !== null && (
            <MoreLink
              href={`/p/${post.id}?after=${more}`}
              label={t["forum.thread.more"]}
            />
          )}
        </div>
      </section>
    </div>
  );
}
