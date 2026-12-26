import { and, eq, gte, lte, sql } from "drizzle-orm";
import { dashed, kstYmd, formatKstDateTime } from "./dates";
import { REGULAR_SEASON_START_DATES } from "./seasons";
import { getDb, hasDb } from "./db";
import { teamGameResults, teamGameWinProb, gamePlays } from "./db/schema";
import type { GameResultRow } from "./scraper";
import { buildChartPayload, type ChartPayload, type StatRow } from "./stats";
import { buildWinProbPayload, type WinProbPayload, type WinProbRow } from "./winprob";
import { listGames, type ScheduleGame } from "./naver";
import { CODE_TO_TEAM } from "./teams";
import { complementPct } from "./utils";
import type { LiveUpsertRow, LiveGameCard } from "./live";
import type { NewTeamGameWinProb } from "./db/schema";
import type { PlayDetail } from "./plays";
import { unstable_cache } from "next/cache";

// Read raw rows from Postgres, or from a local JSON snapshot when no database
// is configured (offline preview / local dev without Neon).
export async function getSeasonRows(season: number): Promise<StatRow[]> {
  if (!hasDb()) {
    return readSnapshot(season);
  }
  const rows = await getDb()
    .select({
      team: teamGameResults.team,
      gameId: teamGameResults.gameId,
      gameDate: teamGameResults.gameDate,
      result: teamGameResults.result,
    })
    .from(teamGameResults)
    .where(eq(teamGameResults.season, season));

  return rows.map((r) => ({
    team: r.team,
    gameId: r.gameId,
    gameDate: r.gameDate,
    result: r.result as StatRow["result"],
  }));
}

// Cached per season (the season argument is part of the cache key); the cron
// route purges via revalidateTag after each scrape.
export const getChartPayload = unstable_cache(
  async (season: number): Promise<ChartPayload> => {
    const rows = await getSeasonRows(season);
    return buildChartPayload(season, rows);
  },
  ["chart-payload"],
  { revalidate: false, tags: ["chart-payload"] },
);

// Idempotent insert — duplicate (team, gameId) rows are ignored.
export async function upsertResults(rows: GameResultRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const inserted = await getDb()
    .insert(teamGameResults)
    .values(rows)
    .onConflictDoUpdate({
      target: [teamGameResults.team, teamGameResults.gameId],
      set: {
        result: sql`excluded.result`,
        teamScore: sql`excluded.team_score`,
        opponentScore: sql`excluded.opponent_score`,
      },
    })
    .returning({ id: teamGameResults.id });
  return inserted.length;
}

// --- Win probability --------------------------------------------------------

export async function getWinProbRows(season: number): Promise<WinProbRow[]> {
  if (!hasDb()) {
    return readWinProbSnapshot(season);
  }
  const rows = await getDb()
    .select({
      team: teamGameWinProb.team,
      gameId: teamGameWinProb.gameId,
      gameDate: teamGameWinProb.gameDate,
      wpOpen: teamGameWinProb.wpOpen,
      wpHigh: teamGameWinProb.wpHigh,
      wpLow: teamGameWinProb.wpLow,
      wpClose: teamGameWinProb.wpClose,
      series: teamGameWinProb.wpSeries,
      innings: teamGameWinProb.wpInnings,
      teamScore: teamGameWinProb.teamScore,
      opponentScore: teamGameWinProb.opponentScore,
      status: teamGameWinProb.status,
      livePad: teamGameWinProb.livePad,
    })
    .from(teamGameWinProb)
    .where(eq(teamGameWinProb.season, season));
  // Only games that have actually been played belong on the cumulative detail
  // chart. 'scheduled' / 'cancel' rows are persisted purely so the LIVE board can
  // render the upcoming slate (lib/live.ts buildScheduled); they carry no real
  // series (flat 50%) and their dates are in the future, so they must be dropped
  // here or they'd extend the detail axis with flat lines for unplayed games.
  //
  // Postseason and preseason games belong ONLY on the 경기 승리확률 (LIVE board), NOT on the
  // 시즌 승률 (season-long cumulative margin / rate chart).
  // - Postseason gameIds start with non-year prefixes (3333, 4444, 5555, 6666, 7777).
  // - Preseason game dates are strictly before the regular season opening date (REGULAR_SEASON_START_DATES[season]).
  const start = REGULAR_SEASON_START_DATES[season];
  const startDash = start ? dashed(start) : null;
  const played = rows.filter(
    (r) =>
      (r.status === "final" || r.status === "live") &&
      r.gameId.startsWith(String(season)) &&
      (!startDash || r.gameDate >= startDash),
  );
  // In-progress games are carried through as provisional rows (live=true), so the
  // detail chart can show a forming line. The season page re-renders on a poll
  // (Dashboard) to pick up fresher live state between scrapes.
  return played.map((r) => ({
    team: r.team,
    gameId: r.gameId,
    gameDate: r.gameDate,
    wpOpen: r.wpOpen,
    wpHigh: r.wpHigh,
    wpLow: r.wpLow,
    wpClose: r.wpClose,
    series: r.series,
    innings: r.innings,
    teamScore: r.teamScore,
    opponentScore: r.opponentScore,
    live: r.status === "live",
    livePad: r.livePad,
  }));
}

// Caches the rows, not the built payload: the payload lists every game twice
// (byGame and byDate), which pushes a full season past Next's 2 MB limit per
// cache entry, and an oversized entry is silently never stored.
const getCachedWinProbRows = unstable_cache(
  async (season: number): Promise<{ rows: WinProbRow[]; updatedAt: string }> => ({
    rows: await getWinProbRows(season),
    updatedAt: new Date().toISOString(),
  }),
  ["winprob-season-rows"],
  { revalidate: false, tags: ["winprob-payload"] },
);

// `rankedTeams` (the line chart's standings) fixes win-prob team ordering so the
// sidebar selection lines up across both chart modes.
export async function getWinProbPayload(season: number, rankedTeams?: string[]): Promise<WinProbPayload> {
  const { rows, updatedAt } = await getCachedWinProbRows(season);
  const payload = buildWinProbPayload(season, rows, new Date(updatedAt));
  if (!rankedTeams) return payload;

  const teamOrder = new Map(rankedTeams.map((t, idx) => [t, idx]));
  const sortedTeams = [...payload.teams].sort((a, b) => (teamOrder.get(a) ?? 0) - (teamOrder.get(b) ?? 0));
  return { ...payload, teams: sortedTeams };
}

// Idempotent insert keyed on (team, gameId).
export async function upsertWinProb(season: number, rows: WinProbRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const values: NewTeamGameWinProb[] = rows.map(({ series, innings, ...r }) => ({
    season,
    ...r,
    wpSeries: series,
    wpInnings: innings,
    status: "final",
  }));
  const inserted = await getDb()
    .insert(teamGameWinProb)
    .values(values)
    .onConflictDoUpdate({
      target: [teamGameWinProb.team, teamGameWinProb.gameId],
      set: {
        wpOpen: sql`excluded.wp_open`,
        wpHigh: sql`excluded.wp_high`,
        wpLow: sql`excluded.wp_low`,
        wpClose: sql`excluded.wp_close`,
        wpSeries: sql`excluded.wp_series`,
        wpInnings: sql`excluded.wp_innings`,
        teamScore: sql`excluded.team_score`,
        opponentScore: sql`excluded.opponent_score`,
        status: sql`excluded.status`,
        inningText: sql`excluded.inning_text`,
        livePad: sql`excluded.live_pad`,
      },
    })
    .returning({ id: teamGameWinProb.id });
  return inserted.length;
}

async function readSnapshot(season: number): Promise<StatRow[]> {
  return readJsonSnapshot<StatRow>(`${season}.json`);
}

async function readWinProbSnapshot(season: number): Promise<WinProbRow[]> {
  return readJsonSnapshot<WinProbRow>(`${season}-winprob.json`);
}

async function readJsonSnapshot<T>(name: string): Promise<T[]> {
  try {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const file = path.join(process.cwd(), "data", name);
    const raw = await fs.readFile(file, "utf8");
    return JSON.parse(raw) as T[];
  } catch {
    return [];
  }
}

// gameIds the win-prob crawler can skip because we already hold everything it
// would produce. "Already hold" means a real series — NOT merely the presence of
// a row: the live cron writes empty 'scheduled' placeholders before first pitch,
// and if the crawl is interrupted (DB outage, deploy) those placeholders survive
// with wp_series = {}. Excluding them would make the game permanently
// un-crawlable, since every later backfill would keep skipping it.
// A 'live' row is likewise incomplete: if the collector stopped mid-game, the
// partial series must be replaced by the finished one.
// Cancelled games are the one exception: they legitimately have no series and
// never will, so they stay excluded.
export async function getExistingWinProbGameIds(season: number, fromYmd: string, toYmd: string): Promise<string[]> {
  if (!hasDb()) return [];
  const rows = await getDb()
    .select({ gameId: teamGameWinProb.gameId })
    .from(teamGameWinProb)
    .where(
      and(
        eq(teamGameWinProb.season, season),
        gte(teamGameWinProb.gameDate, dashed(fromYmd)),
        lte(teamGameWinProb.gameDate, dashed(toYmd)),
        sql`((${teamGameWinProb.status} = 'final' and coalesce(array_length(${teamGameWinProb.wpSeries}, 1), 0) > 0) or ${teamGameWinProb.status} = 'cancel')`,
      ),
    );
  // De-duplicate gameIds
  return Array.from(new Set(rows.map((r) => r.gameId)));
}

// --- Live --------------------------------------------------------------------

// Upsert live (or just-finished) rows. Unlike upsertWinProb (which only refreshes
// scores), every win-prob field can change tick to tick, so the whole row is
// overwritten on conflict.
export async function upsertLiveWinProb(season: number, rows: LiveUpsertRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const values: NewTeamGameWinProb[] = rows.map((r) => ({
    season,
    team: r.team,
    gameId: r.gameId,
    gameDate: r.gameDate,
    wpOpen: r.wpOpen,
    wpHigh: r.wpHigh,
    wpLow: r.wpLow,
    wpClose: r.wpClose,
    wpSeries: r.series,
    wpInnings: r.innings,
    teamScore: r.teamScore,
    opponentScore: r.opponentScore,
    status: r.status,
    startTime: r.startTime,
    inningText: r.inningText,
    livePad: r.livePad,
  }));
  const inserted = await getDb()
    .insert(teamGameWinProb)
    .values(values)
    .onConflictDoUpdate({
      target: [teamGameWinProb.team, teamGameWinProb.gameId],
      set: {
        gameDate: sql`excluded.game_date`,
        wpOpen: sql`excluded.wp_open`,
        wpHigh: sql`excluded.wp_high`,
        wpLow: sql`excluded.wp_low`,
        wpClose: sql`excluded.wp_close`,
        wpSeries: sql`excluded.wp_series`,
        wpInnings: sql`excluded.wp_innings`,
        teamScore: sql`excluded.team_score`,
        opponentScore: sql`excluded.opponent_score`,
        status: sql`excluded.status`,
        startTime: sql`excluded.start_time`,
        inningText: sql`excluded.inning_text`,
        livePad: sql`excluded.live_pad`,
      },
    })
    .returning({ id: teamGameWinProb.id });
  return inserted.length;
}

// All stored win-prob rows for one date (both perspectives of each game). Feeds
// the live cron's incremental merge and the LIVE page's series overlay.
export async function getWinProbRowsByDate(ymd: string): Promise<
  {
    team: string;
    gameId: string;
    series: number[];
    innings: number[];
    status: string;
    teamScore: number | null;
    opponentScore: number | null;
    inningText: string | null;
    livePad: number;
    startTime: Date | null;
  }[]
> {
  if (!hasDb()) return [];
  return getDb()
    .select({
      team: teamGameWinProb.team,
      gameId: teamGameWinProb.gameId,
      series: teamGameWinProb.wpSeries,
      innings: teamGameWinProb.wpInnings,
      status: teamGameWinProb.status,
      teamScore: teamGameWinProb.teamScore,
      opponentScore: teamGameWinProb.opponentScore,
      inningText: teamGameWinProb.inningText,
      livePad: teamGameWinProb.livePad,
      startTime: teamGameWinProb.startTime,
    })
    .from(teamGameWinProb)
    .where(eq(teamGameWinProb.gameDate, dashed(ymd)));
}

export const getCachedWinProbRowsByDate = unstable_cache(
  async (ymd: string) => {
    return getWinProbRowsByDate(ymd);
  },
  ["winprob-rows-by-date"],
  { revalidate: false, tags: ["winprob-payload"] },
);

// The full slate for a date — the games themselves from the Naver schedule (so
// cancelled and not-yet-started games appear), joined with stored win-prob
// series. away series is derived as 100 − home. Falls back to DB-only when the
// schedule is unreachable.
export async function getDateGames(ymd: string): Promise<LiveGameCard[]> {
  const dash = dashed(ymd);
  const dbRows = await getCachedWinProbRowsByDate(ymd);
  const byGame = new Map<string, (typeof dbRows)[number][]>();
  for (const r of dbRows) {
    let list = byGame.get(r.gameId);
    if (!list) byGame.set(r.gameId, (list = []));
    list.push(r);
  }

  const cards: LiveGameCard[] = [];
  for (const [gameId, rows] of byGame.entries()) {
    // gameId format: YYYYMMDD[away][home][dh] e.g., 20260621WOHT0
    const awayCode = gameId.slice(8, 10);
    const homeCode = gameId.slice(10, 12);
    const parsedAwayTeam = CODE_TO_TEAM[awayCode] ?? awayCode;
    const parsedHomeTeam = CODE_TO_TEAM[homeCode] ?? homeCode;

    const homeRow = rows.find((r) => r.team === parsedHomeTeam) ?? rows[0];
    const awayRow = rows.find((r) => r.team === parsedAwayTeam) ?? rows[1] ?? rows[0];

    const homeSeries = homeRow?.series ?? [];

    const dbStartTime = homeRow?.startTime ?? awayRow?.startTime ?? null;
    const startTimeStr = formatKstDateTime(dbStartTime);

    const statusVal = homeRow?.status ?? awayRow?.status ?? "scheduled";
    const status = (
      statusVal === "live" || statusVal === "final" || statusVal === "scheduled" || statusVal === "cancel" ? statusVal : "scheduled"
    ) as LiveGameCard["status"];

    cards.push({
      gameId,
      gameDate: dash,
      status,
      homeTeam: parsedHomeTeam,
      awayTeam: parsedAwayTeam,
      homeScore: homeRow?.teamScore ?? null,
      awayScore: awayRow?.teamScore ?? null,
      inningText: homeRow?.inningText ?? awayRow?.inningText ?? null,
      startTime: startTimeStr,
      homeSeries,
      awaySeries: homeSeries.map(complementPct),
      innings: homeRow?.innings ?? awayRow?.innings ?? [],
      livePad: homeRow?.livePad ?? awayRow?.livePad ?? 0,
    });
  }

  return cards.sort((a, b) => a.gameId.localeCompare(b.gameId));
}

// Distinct dates (YYYY-MM-DD, ascending) that have win-probability data — the
// navigable date axis for the LIVE page. Excludes days with no games.
export async function getGameDates(): Promise<string[]> {
  if (!hasDb()) return [];
  const rows = await getDb().selectDistinct({ gameDate: teamGameWinProb.gameDate }).from(teamGameWinProb).orderBy(teamGameWinProb.gameDate);
  return rows.map((r) => r.gameDate);
}

// Everything the LIVE page needs for a date: the slate, the navigable dates (DB
// dates plus today during the season, so today is always reachable), and the
// resolved date (defaults to the most recent day with data).
export async function getLiveBoardData(requestedYmd?: string): Promise<{
  ymd: string;
  games: LiveGameCard[];
  navDates: string[];
  today: string;
}> {
  const today = kstYmd();

  // Run dates fetch and today's games fetch in parallel to minimize network RTT overhead
  const [dates, todayGames] = await Promise.all([getCachedGameDates(), requestedYmd && requestedYmd !== today ? Promise.resolve([]) : getDateGames(today)]);

  const start = REGULAR_SEASON_START_DATES[Number(today.slice(0, 4))];
  const navSet = new Set(dates);
  if (start && today >= start) navSet.add(dashed(today));
  const navDates = [...navSet].sort();

  // Find the last game date excluding today.
  const lastGameYmd =
    dates
      .filter((d) => d !== dashed(today))
      .pop()
      ?.replace(/-/g, "") ?? today;

  const kstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const kstHour = kstNow.getUTCHours();
  const isAfter5Am = kstHour >= 5;

  const hasTodayGames = todayGames.length > 0;

  // 1. Has games today AND it is after 5:00 AM KST -> today
  // 2. Otherwise (before 5:00 AM KST OR no games today) -> lastGameYmd
  const defaultYmd = hasTodayGames && isAfter5Am ? today : lastGameYmd;

  const ymd = requestedYmd ?? defaultYmd;
  const games = ymd === today ? todayGames : await getDateGames(ymd);

  return { ymd, games, navDates, today };
}

export const getCachedGameDates = unstable_cache(
  async () => {
    return getGameDates();
  },
  ["game-dates-list"],
  { revalidate: false, tags: ["winprob-payload"] },
);

// --- Game Plays (Plate Appearance Details for Tooltips) ----------------------

export async function getGamePlaysFromDb(gameId: string): Promise<PlayDetail[] | null> {
  if (!hasDb()) return null;
  const rows = await getDb()
    .select({ plays: gamePlays.plays })
    .from(gamePlays)
    .where(eq(gamePlays.gameId, gameId))
    .limit(1);
  if (rows.length === 0 || !rows[0].plays) return null;
  return rows[0].plays as PlayDetail[];
}

export async function upsertGamePlays(gameId: string, plays: PlayDetail[]): Promise<void> {
  if (!hasDb() || plays.length === 0) return;
  await getDb()
    .insert(gamePlays)
    .values({
      gameId,
      plays,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: gamePlays.gameId,
      set: {
        plays: sql`excluded.plays`,
        updatedAt: sql`excluded.updated_at`,
      },
    });
}
