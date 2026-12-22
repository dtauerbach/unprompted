import type { Metadata } from "next";
import { parseDay } from "@/lib/color-pages";
import { pageCopy } from "@/lib/page-copy";
import { listed, NOT_LISTED } from "@/lib/search";
import { colorDayShows } from "@/lib/sitemap";

// A day whose winner a moderator hid keeps its page, without the winner's
// words, and stays out of search.
export async function generateMetadata({
  params,
}: {
  params: Promise<{ day: string }>;
}): Promise<Metadata> {
  const day = parseDay((await params).day);
  if (!day || !(await colorDayShows(day)))
    return { robots: NOT_LISTED, alternates: null };
  return {
    description: (await pageCopy())["color.description"],
    ...listed(`/color/${day}`),
  };
}

export default function ColorDayLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
