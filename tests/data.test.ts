import assert from "node:assert/strict";
import Module from "node:module";
import test from "node:test";
import type * as Data from "../lib/data";

// Next 서버와 Neon 없이 데이터 계층을 실행하기 위한 대역이다.
let dbRows: Record<string, unknown>[] = [];
const query: unknown = new Proxy(() => {}, {
  get: (_, key) => (key === "then" ? (resolve: (rows: unknown) => void) => resolve(dbRows) : query),
  apply: () => query,
});
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = (request, ...rest) => {
  if (request === "next/cache") return { unstable_cache: (fn: unknown) => fn };
  if (request === "./db") return { hasDb: () => true, getDb: () => query };
  return load(request, ...rest);
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const data = require("../lib/data") as typeof Data;

const row = (team: string, extra: Record<string, unknown> = {}) => ({
  team,
  gameId: "20270410OBLG02027",
  gameDate: "2027-04-10",
  series: team === "LG" ? [50, 70] : [50, 30],
  innings: [1, 1],
  status: "live",
  teamScore: team === "LG" ? 2 : 1,
  opponentScore: team === "LG" ? 1 : 2,
  inningText: "1회말",
  livePad: 40,
  startTime: new Date("2027-04-10T17:00:00+09:00"),
  ...extra,
});

test("경기 카드는 홈팀과 원정팀을 gameId로 구분한다", async () => {
  dbRows = [row("두산"), row("LG")];
  const [card] = await data.getDateGames("20270410");
  assert.deepEqual([card.awayTeam, card.homeTeam, card.awayScore, card.homeScore], ["두산", "LG", 1, 2]);
  assert.deepEqual(
    [card.homeSeries, card.awaySeries],
    [
      [50, 70],
      [50, 30],
    ],
  );
  assert.equal(card.startTime, "2027-04-10 17:00");
});

test("오늘 날짜 주소로 열어도 오늘 경기를 보여준다", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-04-10T18:00:00+09:00") });
  dbRows = [row("두산"), row("LG")];
  assert.equal((await data.getLiveBoardData()).games.length, 1);
  assert.equal((await data.getLiveBoardData("20270410")).games.length, 1);
  assert.equal((await data.getLiveBoardData("20270409")).games.length, 1);
});

test("새벽 5시 전에는 전날 경기를 먼저 보여준다", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-04-11T04:59:00+09:00") });
  dbRows = [row("두산"), row("LG")];
  assert.equal((await data.getLiveBoardData()).ymd, "20270410");
});

test("시즌 상세 차트에서 예정, 취소, 시범경기, 포스트시즌을 뺀다", async () => {
  dbRows = [
    row("LG", { status: "final" }),
    row("LG", { gameId: "20270411OBLG02027", gameDate: "2027-04-11", status: "scheduled" }),
    row("LG", { gameId: "20270412OBLG02027", gameDate: "2027-04-12", status: "cancel" }),
    row("LG", { gameId: "20270310OBLG02027", gameDate: "2027-03-10", status: "final" }),
    row("LG", { gameId: "77771020OBLG02027", gameDate: "2027-10-20", status: "final" }),
  ];
  assert.deepEqual(
    (await data.getWinProbRows(2027)).map((r) => r.gameDate),
    ["2027-04-10"],
  );
});
