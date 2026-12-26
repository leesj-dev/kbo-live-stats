import { kstYmd } from "./dates";

// Regular-season opening dates
// Format: YYYYMMDD
export const REGULAR_SEASON_START_DATES: Record<number, string> = {
  2015: "20150328",
  2016: "20160401",
  2017: "20170331",
  2018: "20180324",
  2019: "20190323",
  2020: "20200505",
  2021: "20210403",
  2022: "20220402",
  2023: "20230401",
  2024: "20240323",
  2025: "20250322",
  2026: "20260328",
  2027: "20270320",
};

export const SEASONS = Object.keys(REGULAR_SEASON_START_DATES)
  .map(Number)
  .sort((a, b) => b - a); // newest first

// Seasons whose opener has arrived (KST), newest first. A future season can be
// registered in REGULAR_SEASON_START_DATES early without becoming the default
// view: the site switches over by itself on opening day.
export const startedSeasons = (today: string = kstYmd()) =>
  SEASONS.filter((s) => REGULAR_SEASON_START_DATES[s] <= today);

export const currentSeason = (today?: string) => startedSeasons(today)[0];

export const isValidSeason = (year: number) => year in REGULAR_SEASON_START_DATES;

// Crawl window for a season: opener through today (KST), or through year end
// for past seasons. Null when the season is unknown or has not started yet.
export function seasonCrawlRange(season: number): { fromYmd: string; toYmd: string } | null {
  const start = REGULAR_SEASON_START_DATES[season];
  if (!start) return null;
  const today = kstYmd();
  const end = season < Number(today.slice(0, 4)) ? `${season}1231` : today;
  if (end < start) return null;
  return { fromYmd: start, toYmd: end };
}
