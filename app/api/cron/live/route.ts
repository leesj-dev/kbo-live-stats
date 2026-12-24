import { NextResponse } from "next/server";
import { revalidateTag, revalidatePath } from "next/cache";
import { collectLive } from "@/lib/collect";
import { hasActiveLiveWindow, listTodayKboGames } from "@/lib/live";
import type { ScheduleGame } from "@/lib/naver";
import { kstYmd } from "@/lib/dates";

// Hit every minute by an external scheduler (cron-job.org) during game hours.
// Self-gating: when no game is in progress it returns almost immediately without
// touching the relay endpoint, so off-hours calls cost next to nothing. Vercel
// Hobby cron can't run sub-daily, hence the external trigger.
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

  const today = kstYmd();
  const season = Number(today.slice(0, 4));
  const month = today.slice(4, 6);

  // Winter off-season early-out: Dec, Jan, Feb have zero KBO games (physically impossible in winter).
  // Returns immediately with 200 OK without touching network or DB.
  if (month === "12" || month === "01" || month === "02") {
    return NextResponse.json({ ok: true, skipped: "winter-offseason", today });
  }

  // Schedule-driven gate (no DB access): only wake Neon when a game is live or
  // within its window. Skips the read/upserts overnight, on off-days, after the
  // season ends, and during weather postponements/delays — so the compute can scale to
  // zero instead of being kept alive by a read every couple of minutes.
  let games: ScheduleGame[] = [];
  try {
    games = await listTodayKboGames(today);
  } catch (err) {
    console.error("Failed to fetch today games schedule during live cron:", err);
    // Return 200 with skipped so external schedulers (cron-job.org) don't register
    // false-alarm failures and auto-disable the job during off-season or transient network blips.
    return NextResponse.json({
      ok: true,
      skipped: "schedule-unavailable",
      detail: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      today,
    });
  }

  if (!hasActiveLiveWindow(games, Date.now())) {
    return NextResponse.json({ ok: true, skipped: "no-live-window", today });
  }

  const { finishedCount, upserted } = await collectLive(today, games);

  if (upserted > 0) {
    // Refresh the cached win-prob payload so fresh page loads include live state.
    revalidateTag("winprob-payload", { expire: 0 });
    // A finished game changes standings/cumulative lines.
    if (finishedCount > 0) {
      revalidateTag("chart-payload", { expire: 0 });
      revalidatePath("/[season]", "page");
    }
  }

  return NextResponse.json({ ok: true, today, season, finishedCount, upserted });
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
