import assert from "node:assert/strict";
import test from "node:test";
import { buildSeriesList } from "../components/charts/DetailChart";
import { buildXTicks, computeYDomain, niceTicks, pickHoverPoint, type YAxis } from "../lib/chart";
import { buildChartPayload, type StatRow } from "../lib/stats";
import { buildWinProbPayload, type WinProbRow } from "../lib/winprob";

const CLOSE = { w: 100, l: 0, d: 50 } as const;
type Result = keyof typeof CLOSE;

// [날짜, 더블헤더 번호, 결과]로 기본 차트와 상세 차트의 원본 행을 함께 만든다.
function season(games: [string, string, Result][]) {
  const base = games.map(([gameDate, dh, result]) => ({
    team: "LG",
    gameId: `${gameDate.replace(/-/g, "")}OBLG${dh}2027`,
    gameDate,
    result,
  }));
  const wp: WinProbRow[] = base.map(({ result, ...r }) => ({
    ...r,
    wpOpen: 50,
    wpHigh: Math.max(60, CLOSE[result]),
    wpLow: Math.min(40, CLOSE[result]),
    wpClose: CLOSE[result],
    series: [50, 60, 40, CLOSE[result]],
    innings: [1, 3, 6, 9],
  }));
  return { stats: buildChartPayload(2027, base as StatRow[]), winProb: buildWinProbPayload(2027, wp) };
}

const detail = (winProb: ReturnType<typeof season>["winProb"], yAxis: YAxis) =>
  buildSeriesList(winProb, ["LG"], "date", yAxis, 0, winProb.dates.length - 1, 100, 1, "2027-12-31")[0].pts;

for (const [name, first, second] of [
  ["1승 1패", "w", "l"],
  ["1패 1승", "l", "w"],
  ["2승", "w", "w"],
  ["1승 1무", "w", "d"],
  ["1무 1패", "d", "l"],
] as const) {
  test(`더블헤더 ${name}: 상세 차트가 실제 성적에서 끝난다`, () => {
    const { stats, winProb } = season([
      ["2027-04-09", "0", "w"],
      ["2027-04-10", "1", first],
      ["2027-04-10", "2", second],
    ]);
    const real = stats.byDate.LG.at(-1)!;
    assert.equal(detail(winProb, "margin").at(-1)!.y, real.margin);
    assert.equal(detail(winProb, "winRate").at(-1)!.y, real.winRate);
  });
}

test("더블헤더 1차전이 끝난 지점은 1차전까지의 성적이다", () => {
  const { winProb } = season([
    ["2027-04-10", "1", "w"],
    ["2027-04-10", "2", "w"],
  ]);
  assert.deepEqual(
    detail(winProb, "margin").map((p) => Number(p.y.toFixed(3))),
    [0, 0.2, -0.2, 1, 1, 1.2, 0.8, 2],
  );
});

test("확대한 구간의 왼쪽 끝 점도 세로축 범위에 들어온다", () => {
  const { stats } = season([
    ["2027-04-08", "0", "w"],
    ["2027-04-09", "0", "l"],
    ["2027-04-10", "0", "l"],
    ["2027-04-11", "0", "l"],
  ]);
  for (const xAxis of ["date", "game"] as const) {
    // 선은 rMin - 1에서 시작하므로 첫 경기(승률 1.0)가 화면에 그려진다.
    const rMin = xAxis === "date" ? 1 : 2;
    assert.ok(computeYDomain(stats, ["LG"], xAxis, "winRate", rMin, 4).yMax >= 1, xAxis);
  }
});

test("날짜 수가 줄어도 가로축 눈금을 만든다", () => {
  const dates = ["2027-03-20", "2027-03-21"];
  assert.deepEqual(buildXTicks("date", 150, 180, dates, false), [{ x: 1, label: "3/21" }]);
  assert.deepEqual(
    buildXTicks("date", 0, 1, dates, false).map((t) => t.label),
    ["3/20", "3/21"],
  );
  assert.deepEqual(buildXTicks("date", 0, 0, [], false), []);
});

test("눈금은 범위 안의 고른 값이다", () => {
  assert.deepEqual(niceTicks(-4, 8, 6), [-4, -2, 0, 2, 4, 6, 8]);
  assert.deepEqual(niceTicks(0.41, 0.59, 6), [0.42, 0.44, 0.46, 0.48, 0.5, 0.52, 0.54, 0.56, 0.58]);
});

test("가까운 선을 고르고, 멀리 벗어나면 놓는다", () => {
  const series = [
    { team: "LG", pts: [{ px: 0, py: 0 }] },
    { team: "KT", pts: [{ px: 0, py: 40 }] },
  ];
  const pick = (my: number, sticky: string | null) =>
    pickHoverPoint(series, (p) => p, 0, my, sticky, false)?.team ?? null;
  assert.equal(pick(35, null), "KT");
  assert.equal(pick(35, "LG"), "LG");
  assert.equal(pick(500, "LG"), null);
});
