import assert from "node:assert/strict";
import test from "node:test";
import { buildChartPayload, type StatRow } from "../lib/stats";

const row = (team: string, gameDate: string, result: StatRow["result"], dh = "0"): StatRow => ({
  team,
  gameDate,
  result,
  gameId: `${gameDate.replaceAll("-", "")}${team}${dh}`,
});

test("승률은 무승부를 빼고 계산하고 승패마진은 누적한다", () => {
  const { byGame } = buildChartPayload(2027, [
    row("LG", "2027-03-22", "l"),
    row("LG", "2027-03-20", "w"),
    row("LG", "2027-03-21", "d"),
  ]);
  assert.deepEqual(
    byGame.LG.map(({ game, margin, winRate }) => ({ game, margin, winRate })),
    [
      { game: 1, margin: 1, winRate: 1 },
      { game: 2, margin: 1, winRate: 1 },
      { game: 3, margin: 0, winRate: 0.5 },
    ],
  );
});

test("순위는 승률, 승패마진, 이름 순으로 정한다", () => {
  const { teams } = buildChartPayload(2027, [
    row("한화", "2027-03-20", "l"),
    row("KT", "2027-03-20", "w"),
    row("LG", "2027-03-20", "w"),
    row("LG", "2027-03-21", "w"),
    row("NC", "2027-03-20", "w"),
    row("NC", "2027-03-21", "l"),
    row("KIA", "2027-03-20", "w"),
  ]);
  assert.deepEqual(teams, ["LG", "KIA", "KT", "NC", "한화"]);
});

test("더블헤더는 경기별로 두 점, 날짜별로 마지막 상태 한 점이 된다", () => {
  const payload = buildChartPayload(2027, [
    row("LG", "2027-04-10", "w", "2"),
    row("LG", "2027-04-10", "l", "1"),
    row("두산", "2027-04-11", "w"),
  ]);
  assert.deepEqual(
    payload.byGame.LG.map((p) => p.margin),
    [-1, 0],
  );
  assert.deepEqual(payload.dates, ["2027-04-10", "2027-04-11"]);
  assert.equal(payload.maxGames, 2);
  // 경기가 없는 날은 직전 값을 잇고, 첫 경기 전은 비워 둔다.
  assert.deepEqual(
    payload.byDate.LG.map((p) => p.margin),
    [0, 0],
  );
  assert.deepEqual(
    payload.byDate["두산"].map((p) => p.margin),
    [null, 1],
  );
});

test("개막 전에는 빈 결과를 만든다", () => {
  const payload = buildChartPayload(2027, []);
  assert.deepEqual([payload.teams, payload.dates, payload.maxGames], [[], [], 0]);
});
