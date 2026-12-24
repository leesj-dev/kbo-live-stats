// Live (in-progress) win-probability scraping. Reuses the relay endpoint that
// the finished-game scraper already speaks (lib/scraper.ts), but polls only the
// current inning each tick and merges onto the stored series, so a per-minute
// cron stays cheap. The output rows are upserted into team_game_win_prob with
// status='live' (lib/data.ts upsertLiveWinProb); when a game ends they are
// re-written as status='final' via the existing finished-game pipeline.

import { dashed } from "./dates";
import { listGames, isTrackedKboGame, type ScheduleGame } from "./naver";
import { CODE_TO_TEAM } from "./teams";
import { fetchRelayInning, fetchGameWinProb, fetchWinProbabilities, type RelayGameState } from "./scraper";
import { clampPct, complementPct, sleep } from "./utils";

// One row to upsert into team_game_win_prob (per team's perspective of a game).
export type LiveUpsertRow = {
  team: string;
  gameId: string;
  gameDate: string; // YYYY-MM-DD
  wpOpen: number;
  wpHigh: number;
  wpLow: number;
  wpClose: number;
  series: number[];
  innings: number[];
  teamScore: number | null;
  opponentScore: number | null;
  status: "live" | "final" | "scheduled" | "cancel";
  startTime: Date | null;
  inningText: string | null;
  livePad: number;
};

// Previously-stored rows for the day, used to merge incrementally and to detect
// which games are already 'final' (so we don't re-fold them in).
export type PrevRow = { team: string; gameId: string; series: number[]; innings: number[]; status: string };

// One game's card on the LIVE page: the full slate comes from the schedule, the
// win-probability series from the DB. away series = 100 − home.
export type LiveGameCard = {
  gameId: string;
  gameDate: string; // YYYY-MM-DD
  status: "scheduled" | "live" | "final" | "cancel";
  homeTeam: string; // Korean name
  awayTeam: string;
  homeScore: number | null;
  awayScore: number | null;
  inningText: string | null; // "10회말" while live/known
  startTime: string | null; // gameDateTime (KST)
  homeSeries: number[]; // home win prob % per plate appearance
  awaySeries: number[]; // away win prob % (= 100 − home)
  innings: number[]; // inning per point (aligned)
  livePad: number; // reserved trailing slots while live
};

// "10회말" → { inning: 10, isTop: false }. null when the text isn't an inning
// (e.g. "경기전", "경기종료"), which tells the caller to do a full crawl instead.
export function parseInning(statusInfo?: string): { inning: number; isTop: boolean } | null {
  const m = statusInfo?.match(/(\d+)\s*회\s*(초|말)/);
  if (!m) return null;
  return { inning: Number(m[1]), isTop: m[2] === "초" };
}

// Minimum plate appearances left ≈ minimum outs left until the game can end.
// Each remaining out is at least one plate appearance, so this is a hard lower
// bound the detail chart reserves as blank space on the right of the slot. Extra
// innings past the 9th are not reserved (unknown length) — the safe direction.
export function minRemainingPAs(inning: number, isTop: boolean, outs: number): number {
  const curHalf = Math.max(0, 3 - outs); // outs left in the current half-inning
  const thisInningRest = isTop ? curHalf + 3 : curHalf; // + the bottom half if top
  const fullInningsAfter = inning < 9 ? 6 * (9 - inning) : 0;
  return thisInningRest + fullInningsAfter;
}

// Incrementally fetch a live game's home-win-probability series: keep stored
// points from innings before (currentInning − 1), re-fetch the last two innings
// fresh, and concatenate. Re-fetching whole innings makes the merge clean (no
// need to track per-pitch sequence numbers across ticks).
async function fetchLiveSeries(
  gameId: string,
  currentInning: number,
  prev?: { series: number[]; innings: number[] },
): Promise<{ home: number[]; innings: number[]; state: RelayGameState | null }> {
  const hasPrev = !!prev && prev.series.length > 0;
  const startInn = hasPrev ? Math.max(1, currentInning - 1) : 1;

  const homeKept: number[] = [];
  const innKept: number[] = [];
  if (prev) {
    for (let i = 0; i < prev.series.length; i++) {
      if (prev.innings[i] < startInn) {
        homeKept.push(prev.series[i]);
        innKept.push(prev.innings[i]);
      }
    }
  }

  const fetched: { no: number; home: number; inn: number }[] = [];
  let state: RelayGameState | null = null;
  for (let inn = startInn; inn <= currentInning; inn++) {
    const r = await fetchRelayInning(gameId, inn);
    if (r.state) state = r.state;
    for (const p of r.points) fetched.push(p);
    await sleep(40);
  }
  fetched.sort((a, b) => a.no - b.no);

  return {
    home: [...homeKept, ...fetched.map((p) => clampPct(p.home))],
    innings: [...innKept, ...fetched.map((p) => p.inn)],
    state,
  };
}

function buildLiveRows(game: ScheduleGame, home: number[], innings: number[], state: RelayGameState | null, livePad: number): LiveUpsertRow[] {
  const homeName = CODE_TO_TEAM[game.homeTeamCode];
  const awayName = CODE_TO_TEAM[game.awayTeamCode];
  if (!homeName || !awayName || home.length < 1) return [];

  const away = home.map(complementPct);
  const homeScore = state?.homeScore ?? game.homeTeamScore ?? null;
  const awayScore = state?.awayScore ?? game.awayTeamScore ?? null;
  // gameDateTime is KST wall-clock; pin the offset so the instant is correct.
  const startTime = game.gameDateTime ? new Date(`${game.gameDateTime}+09:00`) : null;

  const mk = (team: string, series: number[], ts: number | null, os: number | null): LiveUpsertRow => ({
    team,
    gameId: game.gameId,
    gameDate: game.gameDate,
    wpOpen: series[0],
    wpHigh: Math.max(...series),
    wpLow: Math.min(...series),
    wpClose: series[series.length - 1],
    series,
    innings,
    teamScore: ts,
    opponentScore: os,
    status: "live",
    startTime,
    inningText: game.statusInfo ?? null,
    livePad,
  });

  return [mk(homeName, home, homeScore, awayScore), mk(awayName, away, awayScore, homeScore)];
}

// How long before a game's scheduled first pitch the live cron should start
// polling, and how long after first pitch a game is still treated as active. The
// tail generously covers extra innings plus the post-final fold-in tick; anything
// the live cron still misses is backfilled by the daily /api/cron/scrape run.
const LIVE_WINDOW_LEAD_MS = 10 * 60 * 1000; // 10 min
const LIVE_WINDOW_TAIL_MS = 6 * 60 * 60 * 1000; // 6 h

// Today's KBO slate (regular season, preseason, postseason, All-Star) from the Naver schedule. No database access,
// so the live cron can call this to decide whether it needs to touch Neon at all.
export async function listTodayKboGames(ymd: string): Promise<ScheduleGame[]> {
  const dash = dashed(ymd);
  return (await listGames(ymd, ymd)).filter((g) => isTrackedKboGame(g.roundCode) && g.gameDate === dash);
}

// Whether any game warrants touching the database this tick: one is in progress,
// or now sits within [firstPitch − lead, firstPitch + tail]. Purely
// schedule-driven, so the caller can skip every Neon read/write — and let the
// compute scale to zero — overnight, on off-days, and off-season.
export function hasActiveLiveWindow(games: ScheduleGame[], nowMs: number): boolean {
  return games.some((g) => {
    if (g.cancel || g.statusCode === "CANCEL" || g.statusCode === "CANCELED") return false;
    if (g.statusCode === "STARTED") return true;
    if (!g.gameDateTime) return false;
    const start = Date.parse(`${g.gameDateTime}+09:00`);
    if (Number.isNaN(start)) return false;
    return nowMs >= start - LIVE_WINDOW_LEAD_MS && nowMs <= start + LIVE_WINDOW_TAIL_MS;
  });
}

/**
 * Crawl all in-progress games for `ymd` (YYYYMMDD, KST) and fold in any games
 * that have just finished. `prevRows` are the day's already-stored rows.
 * `slate` may be a pre-fetched schedule (from listTodayKboGames) to avoid a
 * second Naver call when the caller already gated on it.
 */
export async function fetchLiveGames(
  season: number,
  ymd: string,
  prevRows: PrevRow[],
  slate?: ScheduleGame[],
): Promise<{ rows: LiveUpsertRow[]; finishedCount: number; allFinishedToday: boolean }> {
  const games = slate ?? (await listTodayKboGames(ymd));

  // Index prior rows: per-game home series (to merge) and per-game status (a game
  // counts as 'final' only when none of its rows are still 'live').
  const prevByGameTeam = new Map<string, Map<string, { series: number[]; innings: number[] }>>();
  const statusByGame = new Map<string, string>();
  for (const r of prevRows) {
    let m = prevByGameTeam.get(r.gameId);
    if (!m) prevByGameTeam.set(r.gameId, (m = new Map()));
    m.set(r.team, { series: r.series, innings: r.innings });
    const cur = statusByGame.get(r.gameId);
    statusByGame.set(r.gameId, cur === "live" ? "live" : r.status);
  }
  const finalGameIds = [...statusByGame.entries()].filter(([, s]) => s === "final").map(([g]) => g);

  const rows: LiveUpsertRow[] = [];

  for (const game of games) {
    if (finalGameIds.includes(game.gameId)) continue;

    const homeName = CODE_TO_TEAM[game.homeTeamCode];
    const awayName = CODE_TO_TEAM[game.awayTeamCode];

    if (game.cancel) {
      if (homeName && awayName) {
        const startTime = game.gameDateTime ? new Date(`${game.gameDateTime}+09:00`) : null;
        const buildCancel = (team: string): LiveUpsertRow => ({
          team,
          gameId: game.gameId,
          gameDate: game.gameDate,
          wpOpen: 50,
          wpHigh: 50,
          wpLow: 50,
          wpClose: 50,
          series: [],
          innings: [],
          teamScore: null,
          opponentScore: null,
          status: "cancel",
          startTime,
          inningText: game.statusInfo ?? "취소",
          livePad: 0,
        });
        rows.push(buildCancel(homeName), buildCancel(awayName));
      }
      continue;
    }

    if (game.statusCode !== "STARTED" && game.statusCode !== "RESULT") {
      // Guard against transient downgrades: when a game ends, Naver's schedule can
      // briefly report a status that is neither STARTED nor RESULT. If we already
      // have a live/final row (with a real series) for this game, never overwrite
      // it with an empty 'scheduled' row — that would wipe the line and flash
      // "경기 전" until the next tick folds in the final. Only write 'scheduled'
      // for games that haven't produced any series yet (genuinely pre-game).
      const stored = prevByGameTeam.get(game.gameId);
      const hasStoredSeries = stored && [...stored.values()].some((s) => s.series.length > 0);
      const storedStatus = statusByGame.get(game.gameId);
      if (hasStoredSeries || storedStatus === "live" || storedStatus === "final") continue;
      if (homeName && awayName) {
        const startTime = game.gameDateTime ? new Date(`${game.gameDateTime}+09:00`) : null;
        const buildScheduled = (team: string): LiveUpsertRow => ({
          team,
          gameId: game.gameId,
          gameDate: game.gameDate,
          wpOpen: 50,
          wpHigh: 50,
          wpLow: 50,
          wpClose: 50,
          series: [],
          innings: [],
          teamScore: null,
          opponentScore: null,
          status: "scheduled",
          startTime,
          inningText: game.statusInfo ?? "경기전",
          livePad: 0,
        });
        rows.push(buildScheduled(homeName), buildScheduled(awayName));
      }
      continue;
    }

    if (game.statusCode === "RESULT") {
      // Completed games are handled below by the full-crawl folder-in mechanism
      continue;
    }

    if (!homeName) continue;
    const prevHome = prevByGameTeam.get(game.gameId)?.get(homeName);

    const parsed = parseInning(game.statusInfo);
    let home: number[];
    let innings: number[];
    let state: RelayGameState | null = null;
    if (parsed) {
      ({ home, innings, state } = await fetchLiveSeries(game.gameId, parsed.inning, prevHome));
    } else {
      // statusInfo isn't an inning string — fall back to a full crawl.
      const wp = await fetchGameWinProb(game.gameId);
      if (!wp) continue;
      home = wp.home;
      innings = wp.innings;
    }

    const inning = parsed?.inning ?? (innings.length ? innings[innings.length - 1] : 9);
    const isTop = parsed?.isTop ?? false;
    // Walk-off (끝내기): in the bottom of the 9th or any extra inning the game
    // ends the instant the home team takes the lead, so there are no remaining
    // plate appearances to reserve blank space for.
    const hs = state?.homeScore ?? null;
    const as = state?.awayScore ?? null;
    const walkOff = !isTop && inning >= 9 && hs != null && as != null && hs > as;
    const pad = walkOff ? 0 : minRemainingPAs(inning, isTop, state?.out ?? 0);

    const built = buildLiveRows(game, home, innings, state, pad);
    if (built.length) rows.push(...built);
    await sleep(80);
  }

  // Games that have ended but aren't 'final' in the DB yet → fold in through the
  // existing finished-game pipeline (full crawl, deterministic 100/0/50 close).
  // Skip entirely when nothing finished is pending, so idle ticks stay cheap.
  const finalSet = new Set(finalGameIds);
  const needFold = games.some((g) => !g.cancel && g.statusCode === "RESULT" && !finalSet.has(g.gameId));
  let finishedCount = 0;
  if (needFold) {
    try {
      const finishedRows = await fetchWinProbabilities(season, ymd, ymd, { excludeGameIds: finalGameIds });
      for (const r of finishedRows) {
        rows.push({
          team: r.team,
          gameId: r.gameId,
          gameDate: r.gameDate,
          wpOpen: r.wpOpen,
          wpHigh: r.wpHigh,
          wpLow: r.wpLow,
          wpClose: r.wpClose,
          series: r.series,
          innings: r.innings,
          teamScore: r.teamScore ?? null,
          opponentScore: r.opponentScore ?? null,
          status: "final",
          startTime: null,
          inningText: null,
          livePad: 0,
        });
      }
      finishedCount = new Set(finishedRows.map((r) => r.gameId)).size;
    } catch (err) {
      console.error("live finish fold-in failed", err);
    }
  }

  const allFinishedToday =
    games.length > 0 && games.every((g) => g.cancel || g.statusCode === "RESULT");

  return { rows, finishedCount, allFinishedToday };
}
