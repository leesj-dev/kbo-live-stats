import { EventEmitter } from "node:events";
import https from "node:https";
import type { TestContext } from "node:test";
import type { ScheduleGame } from "../lib/naver";

export type Relay = (inning: number) => number[] | null;

// 네이버 대신 이닝별 홈팀 승리확률을 돌려준다. null은 요청 실패다.
// inning이 없는 요청은 일정 조회이므로 games를 돌려준다.
export function mockRelay(t: TestContext, relay: Relay, games: ScheduleGame[] = []) {
  const requested: number[] = [];
  t.mock.method(https, "get", ((url: string, _options: unknown, onResponse: (res: EventEmitter) => void) => {
    const param = new URL(url).searchParams.get("inning");
    const inning = Number(param);
    if (param) requested.push(inning);
    const points = param ? relay(inning) : [];
    const req = Object.assign(new EventEmitter(), { destroy() {} });
    setImmediate(() => {
      const res = Object.assign(new EventEmitter(), { statusCode: points ? 200 : 503, setEncoding() {} });
      onResponse(res);
      const textRelays = (points ?? []).map((home, i) => ({
        no: inning * 100 + i,
        inn: inning,
        metricOption: { homeTeamWinRate: home, awayTeamWinRate: 100 - home },
      }));
      res.emit("data", JSON.stringify({ result: param ? { textRelayData: { textRelays } } : { games } }));
      res.emit("end");
    });
    return req;
  }) as unknown as typeof https.get);
  return requested;
}
