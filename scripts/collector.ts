/**
 * Long-running collector for a home Mac. Naver drops requests coming from
 * Vercel, so this process does the crawling, writes to Neon, and asks the
 * deployed site to purge its caches.
 *
 *   npm run collect             # run until stopped (launchd: scripts/collector-launchd.sh)
 *   npm run collect -- --once   # one catch-up + one live tick, then exit
 *
 * Reads DATABASE_URL and CRON_SECRET from .env.local. SITE_URL overrides the
 * site to revalidate.
 *
 * Request volume is kept low on purpose: once a minute while a game is on, a
 * schedule check every 30 min otherwise (6 h in winter), and a growing back-off
 * when Naver does not answer.
 */
import { config } from "dotenv";
config({ path: ".env.local" });

import { spawn } from "node:child_process";
import { collectLive, collectPlays } from "../lib/collect";
import { getExistingWinProbGameIds, upsertGamePlays, upsertResults, upsertWinProb } from "../lib/data";
import { formatKstDateTime, kstYmd } from "../lib/dates";
import { hasActiveLiveWindow, listTodayKboGames } from "../lib/live";
import { isTrackedKboGame, listGames, type ScheduleGame } from "../lib/naver";
import { fetchGamePlays, type PlayDetail } from "../lib/plays";
import { fetchGames, fetchWinProbabilities } from "../lib/scraper";
import { sleep } from "../lib/utils";

const MIN = 60_000;
const LIVE_INTERVAL = MIN;
const IDLE_INTERVAL = 30 * MIN;
const WINTER_INTERVAL = 6 * 60 * MIN;
const LEAD = 10 * MIN; // matches the live window in lib/live.ts
const CATCH_UP_DAYS = 7; // covers the Mac having been off for a while
const SITE_URL = (process.env.SITE_URL ?? "https://kbo-live-stats.vercel.app").replace(/\/$/, "");

const log = (msg: string) => console.log(`[${formatKstDateTime(new Date())}] ${msg}`);

const isOver = (g: ScheduleGame) => Boolean(g.cancel) || g.statusCode === "RESULT";

async function revalidate(scope: "live" | "all") {
  try {
    const res = await fetch(`${SITE_URL}/api/revalidate${scope === "live" ? "?scope=live" : ""}`, {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) log(`revalidate failed: HTTP ${res.status}`);
  } catch (err) {
    log(`revalidate failed: ${err}`);
  }
}

// Re-check the last few days and store whatever is missing.
async function catchUp() {
  const from = kstYmd(-CATCH_UP_DAYS);
  const to = kstYmd();
  const season = Number(to.slice(0, 4));
  const dash = (ymd: string) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
  const finished = (await listGames(from, to)).filter(
    (g) =>
      isTrackedKboGame(g.roundCode) &&
      !g.cancel &&
      g.statusCode === "RESULT" &&
      g.gameDate >= dash(from) &&
      g.gameDate <= dash(to),
  );
  if (!finished.length) return log("catch-up: no finished games in the last week");

  const results = await upsertResults(await fetchGames(season, from, to));
  const excludeGameIds = await getExistingWinProbGameIds(season, from, to);
  const rows = await fetchWinProbabilities(season, from, to, { excludeGameIds });
  await upsertWinProb(season, rows);
  const added = [...new Set(rows.map((r) => r.gameId))];
  for (const id of added) {
    const plays = await fetchGamePlays(id);
    if (plays) await upsertGamePlays(id, plays);
    else log(`catch-up: plate details for ${id} are incomplete, skipped`);
  }
  await revalidate("all");
  log(`catch-up: ${results} result rows checked, ${added.length} games added`);
}

const memory = new Map<string, PlayDetail[]>();
const playsDone = new Set<string>();

// Run one tick and return how long to wait before the next one.
async function tick(): Promise<number> {
  const today = kstYmd();
  const games = await listTodayKboGames(today);
  const now = Date.now();

  // Once every game is over and stored there is nothing left to poll today.
  const settled = games.length > 0 && games.every((g) => isOver(g) && (g.cancel || playsDone.has(g.gameId)));
  if (!settled && hasActiveLiveWindow(games, now)) {
    // Keep the Mac from idle-sleeping between ticks while a game is on.
    spawn("caffeinate", ["-i", "-t", "150"], { stdio: "ignore" }).on("error", () => {});
    const { upserted, finishedCount } = await collectLive(today, games);
    await collectPlays(games, memory, playsDone);
    if (upserted > 0) await revalidate(finishedCount > 0 ? "all" : "live");
    const live = games.filter((g) => g.statusCode === "STARTED").length;
    log(`live: ${live} in progress, ${upserted} rows, ${finishedCount} finished`);
    return LIVE_INTERVAL;
  }

  const month = today.slice(4, 6);
  if (!games.length && ["12", "01", "02"].includes(month)) return WINTER_INTERVAL;
  const starts = games
    .filter((g) => !isOver(g) && g.gameDateTime)
    .map((g) => Date.parse(`${g.gameDateTime}+09:00`) - LEAD - now)
    .filter((ms) => ms > 0);
  return Math.max(MIN, Math.min(IDLE_INTERVAL, ...starts));
}

// Wait on the wall clock: a plain long timer stands still while the Mac sleeps
// and would make the collector miss the first innings after waking up.
async function waitUntil(deadline: number) {
  while (Date.now() < deadline) await sleep(Math.min(MIN, deadline - Date.now()));
}

async function main() {
  for (const key of ["DATABASE_URL", "CRON_SECRET"]) {
    if (!process.env[key]) throw new Error(`${key} is missing in .env.local`);
  }
  const once = process.argv.includes("--once");
  log(`collector started (site: ${SITE_URL})`);

  let caughtUpOn = "";
  let failures = 0;
  while (true) {
    const started = Date.now();
    let wait: number;
    try {
      // Daily, after 05:00 KST so games running past midnight have ended.
      const day = formatKstDateTime(new Date(started - 5 * 60 * MIN))!.slice(0, 10);
      if (caughtUpOn !== day) {
        await catchUp();
        caughtUpOn = day;
      }
      wait = await tick();
      failures = 0;
    } catch (err) {
      if (once) throw err;
      failures += 1;
      wait = Math.min(IDLE_INTERVAL, MIN * 2 ** (failures - 1));
      log(`failed (${failures} in a row), next try in ${wait / MIN} min: ${err}`);
    }
    if (once) return;
    await waitUntil(started + wait);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
