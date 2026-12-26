// Fetch-and-store steps shared by the home collector (scripts/collector.ts) and
// the /api/cron/live route. Cache revalidation is left to the caller, because
// revalidateTag only works inside the Next.js server.

import { getWinProbRowsByDate, upsertGamePlays, upsertLiveWinProb, upsertResults, upsertWinProb } from "./data";
import { fetchLiveGames, parseInning } from "./live";
import type { ScheduleGame } from "./naver";
import { fetchGamePlays, type PlayDetail } from "./plays";
import { fetchGames, fetchWinProbabilities } from "./scraper";

/** One live tick: store in-progress games and fold in the ones that just ended. */
export async function collectLive(
  today: string,
  games: ScheduleGame[],
): Promise<{ upserted: number; finishedCount: number }> {
  const season = Number(today.slice(0, 4));
  const prev = await getWinProbRowsByDate(today);
  const { rows, finishedCount, allFinishedToday } = await fetchLiveGames(season, today, prev, games);
  const upserted = await upsertLiveWinProb(season, rows);

  // Results feed the season chart. A failure here is retried by the daily
  // catch-up, so it must not discard the win-prob rows stored above.
  if (finishedCount > 0) {
    try {
      await upsertResults(await fetchGames(season, today, today));
      if (allFinishedToday) await upsertWinProb(season, await fetchWinProbabilities(season, today, today));
    } catch (err) {
      console.error("Failed to store finished game results:", err);
    }
  }
  return { upserted, finishedCount };
}

/**
 * Store per-plate detail for the day's games, so tooltips never need Naver at
 * request time. `memory` carries each live game's plays between ticks and
 * `done` the finished games already stored; both belong to the caller.
 */
export async function collectPlays(
  games: ScheduleGame[],
  memory: Map<string, PlayDetail[]>,
  done: Set<string>,
): Promise<void> {
  for (const g of games) {
    if (g.cancel || done.has(g.gameId)) continue;
    if (g.statusCode === "RESULT") {
      const plays = await fetchGamePlays(g.gameId);
      if (!plays?.length) continue; // retried on the next tick
      await upsertGamePlays(g.gameId, plays);
      done.add(g.gameId);
      memory.delete(g.gameId);
    } else if (g.statusCode === "STARTED") {
      const parsed = parseInning(g.statusInfo);
      if (!parsed) continue;
      const plays = await fetchGamePlays(g.gameId, { currentInning: parsed.inning, prev: memory.get(g.gameId) ?? [] });
      if (!plays?.length) continue;
      memory.set(g.gameId, plays);
      await upsertGamePlays(g.gameId, plays);
    }
  }
}
