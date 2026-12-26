import assert from "node:assert/strict";
import test from "node:test";
import { buildWinProbPayload, wpOutcome, type WinProbRow } from "../lib/winprob";

const row = (dh: string, wpClose: number, extra: Partial<WinProbRow> = {}): WinProbRow => ({
  team: "LG",
  gameId: `20270410OBLG${dh}2027`,
  gameDate: "2027-04-10",
  wpOpen: 50,
  wpHigh: Math.max(60, wpClose),
  wpLow: Math.min(30, wpClose),
  wpClose,
  series: [50, 60, 30, wpClose],
  innings: [1, 3, 6, 9],
  ...extra,
});

test("종료 승리확률로 승, 패, 무를 구분한다", () => {
  assert.deepEqual([100, 99, 50, 1, 0].map(wpOutcome), ["w", "w", "d", "l", "l"]);
});

test("더블헤더는 순서대로 이어 하루 한 칸으로 합친다", () => {
  const { byGame, byDate, maxGames } = buildWinProbPayload(2027, [row("2", 0), row("1", 100)]);
  assert.equal(maxGames, 2);
  assert.deepEqual(
    byGame.LG.map((g) => g.wpClose),
    [100, 0],
  );
  const day = byDate.LG[0]!;
  assert.deepEqual(
    day.subGames?.map((g) => g.game),
    [1, 2],
  );
  // 1차전에서 +50, 2차전에서 -50이므로 제자리로 돌아온다.
  assert.deepEqual([day.wpOpen, day.wpHigh, day.wpLow, day.wpClose], [50, 110, 30, 50]);
  assert.ok(!day.live);
});

test("더블헤더 중 한 경기라도 진행 중이면 합친 칸도 진행 중이다", () => {
  const { byDate } = buildWinProbPayload(2027, [row("1", 100), row("2", 70, { live: true, livePad: 12 })]);
  assert.equal(byDate.LG[0]!.live, true);
});

test("경기가 없는 날은 비워 둔다", () => {
  const { dates, byDate } = buildWinProbPayload(2027, [
    row("0", 100),
    row("0", 0, { team: "KT", gameId: "20270411KTNC02027", gameDate: "2027-04-11" }),
  ]);
  assert.deepEqual(dates, ["2027-04-10", "2027-04-11"]);
  assert.equal(byDate.LG[1], null);
  assert.equal(byDate.KT[0], null);
});
