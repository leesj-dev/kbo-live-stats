import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import test, { type TestContext } from "node:test";
import { fetchLiveGames, hasActiveLiveWindow, minRemainingPAs, parseInning, type PrevRow } from "../lib/live";
import type { ScheduleGame } from "../lib/naver";
import { fetchGameWinProb } from "../lib/scraper";

type Relay = (inning: number) => number[] | null;

// 네이버 대신 이닝별 홈팀 승리확률을 돌려준다. null은 요청 실패다.
function mockRelay(t: TestContext, relay: Relay) {
  const requested: number[] = [];
  t.mock.method(https, "get", ((url: string, _options: unknown, onResponse: (res: EventEmitter) => void) => {
    const inning = Number(new URL(url).searchParams.get("inning"));
    requested.push(inning);
    const points = relay(inning);
    const req = Object.assign(new EventEmitter(), { destroy() {} });
    setImmediate(() => {
      const res = Object.assign(new EventEmitter(), { statusCode: points ? 200 : 503, setEncoding() {} });
      onResponse(res);
      const textRelays = (points ?? []).map((home, i) => ({
        no: inning * 100 + i,
        inn: inning,
        metricOption: { homeTeamWinRate: home, awayTeamWinRate: 100 - home },
      }));
      res.emit("data", JSON.stringify({ result: { textRelayData: { textRelays } } }));
      res.emit("end");
    });
    return req;
  }) as unknown as typeof https.get);
  return requested;
}

const game = (gameId: string, extra: Partial<ScheduleGame> = {}): ScheduleGame => ({
  gameId,
  gameDate: "2027-04-10",
  gameDateTime: "2027-04-10T17:00:00",
  homeTeamCode: "LG",
  awayTeamCode: "OB",
  statusCode: "STARTED",
  roundCode: "kbo_r",
  ...extra,
});

const stored = (gameId: string, series: number[], innings: number[]): PrevRow[] =>
  ["LG", "두산"].map((team) => ({
    team,
    gameId,
    series: team === "LG" ? series : series.map((p) => 100 - p),
    innings,
    status: "live",
  }));

test("이닝 표시를 해석한다", () => {
  assert.deepEqual(parseInning("10회말"), { inning: 10, isTop: false });
  assert.deepEqual(parseInning("1회초"), { inning: 1, isTop: true });
  assert.equal(parseInning("경기전"), null);
});

test("남은 최소 타석을 아웃 수로 계산한다", () => {
  assert.equal(minRemainingPAs(1, true, 0), 54);
  assert.equal(minRemainingPAs(9, false, 2), 1);
  assert.equal(minRemainingPAs(11, true, 1), 5);
});

test("실시간 수집 시간은 경기 10분 전에 시작한다", () => {
  const start = Date.parse("2027-04-10T17:00:00+09:00");
  const before = game("w", { statusCode: "BEFORE" });
  assert.equal(hasActiveLiveWindow([before], start - 11 * 60_000), false);
  assert.equal(hasActiveLiveWindow([before], start - 10 * 60_000), true);
  assert.equal(hasActiveLiveWindow([{ ...before, cancel: true }], start), false);
});

test("이닝 요청이 실패해도 저장된 기록을 지우지 않는다", async (t) => {
  mockRelay(t, (inning) => (inning === 2 ? null : [70, 75]));
  const id = "20270410OBLG02027a";
  const { rows } = await fetchLiveGames(2027, "20270410", stored(id, [50, 55, 60], [1, 2, 2]), [game(id, { statusInfo: "3회초" })]);
  const home = rows.find((r) => r.team === "LG")!;
  assert.deepEqual(home.series, [50, 55, 60, 70, 75]);
  assert.deepEqual(home.innings, [1, 2, 2, 3, 3]);
});

test("수집이 멈췄던 동안의 이닝도 다시 가져온다", async (t) => {
  const requested = mockRelay(t, (inning) => [50 + inning]);
  const id = "20270410OBLG02027b";
  const { rows } = await fetchLiveGames(2027, "20270410", stored(id, [50, 52], [1, 2]), [game(id, { statusInfo: "6회말" })]);
  assert.deepEqual(requested, [2, 3, 4, 5, 6]);
  assert.deepEqual(rows.find((r) => r.team === "LG")!.innings, [1, 2, 3, 4, 5, 6]);
});

test("끝난 경기는 전체 이닝을 모으고 빈 이닝에서 멈춘다", async (t) => {
  const requested = mockRelay(t, (inning) => (inning <= 9 ? [50 + inning] : []));
  const wp = await fetchGameWinProb("20270410OBLG02027c");
  assert.equal(wp?.home.length, 9);
  assert.equal(requested.at(-1), 10);
});

test("일시적인 실패는 한 번 다시 요청한다", async (t) => {
  let failed = false;
  mockRelay(t, (inning) => {
    if (inning === 5 && !failed) {
      failed = true;
      return null;
    }
    return inning <= 9 ? [50 + inning] : [];
  });
  assert.equal((await fetchGameWinProb("20270410OBLG02027d"))?.home.length, 9);
});

test("이닝이 빠진 경기는 최종 기록으로 돌려주지 않는다", async (t) => {
  mockRelay(t, (inning) => (inning === 5 ? null : inning <= 9 ? [50 + inning] : []));
  assert.equal(await fetchGameWinProb("20270410OBLG02027e"), null);
});
