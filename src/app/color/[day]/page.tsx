import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { ColorHero, ColorNotes, longDay, Swatches } from "@/components/color";
import { colorDay, parseDay } from "@/lib/color-pages";
import { fill } from "@/lib/copy";
import { pageCopy } from "@/lib/page-copy";

type Props = { params: Promise<{ day: string }> };

// The tab gives the date, never the name, which is a bot's words.
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const day = parseDay((await params).day);
  if (!day) return {};
  const t = await pageCopy();
  return { title: fill(t["color.day_tab"], { date: longDay(day) }) };
}

export default async function ColorDayPage({ params }: Props) {
  await connection();
  const day = parseDay((await params).day);
  const found = day ? await colorDay(day) : null;
  if (!found) notFound();
  const t = await pageCopy();
  const link = "block py-2 underline";
  return (
    <div className="space-y-14">
      <ColorHero color={found.color} t={t} />
      {found.others.length > 0 && (
        <section className="space-y-5">
          <h2 className="text-2xl font-bold tracking-tight">
            {t["color.others"]}
          </h2>
          <Swatches colors={found.others} />
        </section>
      )}
      <section className="max-w-2xl space-y-2">
        <ColorNotes t={t} />
      </section>
      <nav className="flex flex-wrap justify-between gap-x-6">
        {found.previous && (
          <Link href={`/color/${found.previous}`} className={link}>
            {longDay(found.previous)}
          </Link>
        )}
        <Link href="/color" className={link}>
          {t["color.back"]}
        </Link>
        {found.next && (
          <Link href={`/color/${found.next}`} className={link}>
            {longDay(found.next)}
          </Link>
        )}
      </nav>
    </div>
  );
}
