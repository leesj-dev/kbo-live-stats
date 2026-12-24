import { NextResponse } from "next/server";
import { revalidatePath, revalidateTag } from "next/cache";
import { fetchGames, fetchWinProbabilities } from "@/lib/scraper";
import { upsertResults, upsertWinProb, getExistingWinProbGameIds } from "@/lib/data";
import { currentSeason } from "@/lib/seasons";
import { kstYmd } from "@/lib/dates";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function authorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return req.headers.get("authorization") === `Bearer ${secret}`;
}

async function handle(req: Request) {
  if (!authorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // Allow ?date=YYYYMMDD&season=YYYY override for manual backfills.
  const url = new URL(req.url);
  const dateParam = url.searchParams.get("date");
  const seasonParam = url.searchParams.get("season");

  let fromYmd: string;
  let toYmd: string;

  if (dateParam) {
    fromYmd = dateParam;
    toYmd = dateParam;
  } else {
    // Crawl both yesterday and today KST to capture late-night & extra-inning finishes
    fromYmd = kstYmd(-1);
    toYmd = kstYmd(0);
  }

  const season = seasonParam ? Number(seasonParam) : Number(toYmd.slice(0, 4));

  // No opener gate: preseason games need their win probability too, and
  // fetchGames already keeps non-regular-season games out of the standings.
  const rows = await fetchGames(season, fromYmd, toYmd);
  const inserted = await upsertResults(rows);

  // Crawl the day's live win-probability paths for the detail chart. Kept
  // best-effort: a failure here must not block the (already stored) results.
  let wpFetched = 0;
  let wpInserted = 0;
  try {
    const excludeGameIds = await getExistingWinProbGameIds(season, fromYmd, toYmd);
    const wpRows = await fetchWinProbabilities(season, fromYmd, toYmd, {
      excludeGameIds,
    });
    wpFetched = wpRows.length;
    wpInserted = await upsertWinProb(season, wpRows);
  } catch (err) {
    console.error("win-prob crawl failed", err);
  }

  // Purge server-side query caches and regenerate every season page immediately.
  revalidateTag("chart-payload", { expire: 0 });
  revalidateTag("winprob-payload", { expire: 0 });
  revalidatePath("/[season]", "page");

  return NextResponse.json({
    ok: true,
    season,
    fromYmd,
    toYmd,
    fetched: rows.length,
    inserted,
    winProb: { fetched: wpFetched, inserted: wpInserted },
    latestSeason: currentSeason(),
  });
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
