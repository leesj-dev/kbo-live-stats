import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ScheduleGame } from "../lib/naver";
import { fetchGames, fetchWinProbabilities } from "../lib/scraper";
import { mockRelay } from "./helpers";

let seq = 0;
const game = (extra: Partial<ScheduleGame>): ScheduleGame => ({
  gameId: `20270410OBLG${seq++}2027`,
  gameDate: "2027-04-10",
  homeTeamCode: "LG",
  awayTeamCode: "OB",
  statusCode: "RESULT",
  roundCode: "kbo_r",
  homeTeamScore: 5,
  awayTeamScore: 3,
  winner: "HOME",
  ...extra,
});

const mock = (t: TestContext, games: ScheduleGame[]) => {
  t.mock.method(console, "log", () => {});
  mockRelay(t, (inning) => (inning <= 9 ? [50, 60] : []), games);
};
const results = async () =>
  (await fetchGames(2027, "20270410", "20270410")).map(
    (r) => `${r.team} ${r.result} ${r.teamScore}:${r.opponentScore}`,
  );
const closes = async () =>
  (await fetchWinProbabilities(2027, "20270410", "20270410")).map((r) => `${r.team} ${r.wpClose}`);

test("경기 결과를 두 팀의 관점으로 나눈다", async (t) => {
  mock(t, [game({})]);
  assert.deepEqual(await results(), ["LG w 5:3", "두산 l 3:5"]);
  assert.deepEqual(await closes(), ["LG 100", "두산 0"]);
});

test("무승부는 두 팀 모두 무승부다", async (t) => {
  mock(t, [game({ winner: "DRAW", homeTeamScore: 4, awayTeamScore: 4 })]);
  assert.deepEqual(await results(), ["LG d 4:4", "두산 d 4:4"]);
  assert.deepEqual(await closes(), ["LG 50", "두산 50"]);
});

test("취소, 진행 중, 시범경기, 다른 날 경기는 순위에서 뺀다", async (t) => {
  mock(t, [
    game({ cancel: true }),
    game({ statusCode: "STARTED" }),
    game({ roundCode: "kbo_e" }),
    game({ gameDate: "2027-04-11" }),
  ]);
  assert.deepEqual(await results(), []);
});

test("승자가 아직 정해지지 않은 경기를 양 팀의 패배로 기록하지 않는다", async (t) => {
  mock(t, [game({ statusCode: "ENDED", winner: undefined })]);
  assert.deepEqual(await closes(), []);
});

test("종료된 경기에 승자가 없으면 점수로 정한다", async (t) => {
  mock(t, [game({ winner: undefined, homeTeamScore: 2, awayTeamScore: 7 })]);
  assert.deepEqual(await results(), ["LG l 2:7", "두산 w 7:2"]);
  assert.deepEqual(await closes(), ["LG 0", "두산 100"]);
});
