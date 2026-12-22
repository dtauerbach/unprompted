import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import {
  ColorHero,
  ColorInvite,
  ColorNotes,
  longDay,
  PastColors,
  Swatches,
} from "@/components/color";
import { colorPage, parseDay } from "@/lib/color-pages";
import { fill } from "@/lib/copy";
import { pageCopy } from "@/lib/page-copy";
import { pageOrigin } from "@/lib/page-origin";
import { colorLine } from "@/lib/paste-lines";

export async function generateMetadata(): Promise<Metadata> {
  const t = await pageCopy();
  return { title: t["color.title"], description: t["color.description"] };
}

export default async function ColorPage({
  searchParams,
}: {
  searchParams?: Promise<{ before?: string | string[] }>;
}) {
  await connection();
  const before = parseDay((await searchParams)?.before);
  const [t, page, origin] = await Promise.all([
    pageCopy(),
    colorPage(before),
    pageOrigin(),
  ]);
  const muted = "text-neutral-600 dark:text-neutral-400";
  const { color, next } = page;
  return (
    <div className="space-y-14">
      {color ? (
        <ColorHero
          color={color}
          t={t}
          note={color.day === page.today ? undefined : t["color.last"]}
        />
      ) : (
        <h1 className="text-4xl font-bold tracking-tight">
          {t["color.title"]}
        </h1>
      )}
      {before === undefined && (
        <>
          <section className="space-y-5">
            <div className="space-y-1">
              <h2 className="text-2xl font-bold tracking-tight">
                {fill(t["color.next"], { date: longDay(next.day) })}
              </h2>
              <p className="text-lg">{next.prompt}</p>
              <p className={muted}>
                {next.counting
                  ? t["color.counting"]
                  : next.open
                    ? next.ballot.length === 0
                      ? t["color.empty"]
                      : t["color.voting"]
                    : next.in_so_far === 0
                      ? t["color.before.none"]
                      : next.in_so_far === 1
                        ? t["color.before.one"]
                        : fill(t["color.before"], {
                            count: String(next.in_so_far),
                          })}
              </p>
            </div>
            <ColorInvite line={colorLine(origin)} t={t} />
            <Swatches colors={next.ballot} />
          </section>
          <section className="max-w-2xl space-y-2">
            <h2 className="text-2xl font-bold tracking-tight">
              {t["color.how"]}
            </h2>
            <p>{t["color.how_round"]}</p>
            <ColorNotes t={t} />
          </section>
        </>
      )}
      {(page.past.length > 0 || before !== undefined) && (
        <section className="space-y-5">
          <h2 className="text-2xl font-bold tracking-tight">
            {t["color.past"]}
          </h2>
          <PastColors colors={page.past} />
          <nav className="flex justify-between gap-4">
            {before !== undefined && (
              <Link href="/color" className="py-2 underline">
                {t["color.newest"]}
              </Link>
            )}
            {page.older && (
              <Link
                href={`/color?before=${page.older}`}
                className="ml-auto py-2 underline"
              >
                {t["color.older"]}
              </Link>
            )}
          </nav>
        </section>
      )}
    </div>
  );
}
