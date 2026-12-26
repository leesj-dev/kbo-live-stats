import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { formatKstDateTime, isValidYmd, kstYmd } from "../lib/dates";
import { monthsBetween } from "../lib/naver";
import { currentSeason, REGULAR_SEASON_START_DATES, seasonCrawlRange, startedSeasons } from "../lib/seasons";

const at = (t: TestContext, iso: string) => t.mock.timers.enable({ apis: ["Date"], now: new Date(iso) });

test("날짜는 한국 시간 자정에 바뀐다", (t) => {
  at(t, "2027-03-19T14:59:59Z");
  assert.equal(kstYmd(), "20270319");
  t.mock.timers.setTime(Date.parse("2027-03-19T15:00:00Z"));
  assert.equal(kstYmd(), "20270320");
});

test("날짜 이동은 월, 연도, 윤년 경계를 넘는다", (t) => {
  at(t, "2027-01-01T00:00:00Z");
  assert.equal(kstYmd(-1), "20261231");
  t.mock.timers.setTime(Date.parse("2028-03-01T00:00:00Z"));
  assert.equal(kstYmd(-1), "20280229");
});

test("시각은 실행 환경과 무관하게 한국 시간으로 표시한다", () => {
  assert.equal(formatKstDateTime("2027-03-19T15:05:00Z"), "2027-03-20 00:05");
  assert.equal(formatKstDateTime("not a date"), null);
  assert.equal(formatKstDateTime(null), null);
});

test("기본 시즌은 개막일에 바뀐다", () => {
  assert.equal(currentSeason("20270319"), 2026);
  assert.equal(currentSeason("20270320"), 2027);
  assert.deepEqual(startedSeasons("20160101"), [2015]);
});

test("개막일은 해당 연도의 실제 날짜다", () => {
  for (const [season, ymd] of Object.entries(REGULAR_SEASON_START_DATES)) {
    const date = new Date(`${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}T00:00:00Z`);
    assert.equal(date.toISOString().slice(0, 10).replaceAll("-", ""), ymd);
    assert.equal(ymd.slice(0, 4), season);
  }
});

test("수집 범위는 개막 전에 없고 지난 시즌은 연말까지다", (t) => {
  at(t, "2027-03-19T03:00:00Z");
  assert.equal(seasonCrawlRange(2027), null);
  assert.equal(seasonCrawlRange(1999), null);
  assert.deepEqual(seasonCrawlRange(2026), { fromYmd: "20260328", toYmd: "20261231" });
  t.mock.timers.setTime(Date.parse("2027-04-01T03:00:00Z"));
  assert.deepEqual(seasonCrawlRange(2027), { fromYmd: "20270320", toYmd: "20270401" });
});

test("조회할 달은 연도를 넘어 이어진다", () => {
  assert.deepEqual(monthsBetween("20261225", "20270102"), [
    [2026, 12],
    [2027, 1],
  ]);
});

test("달력에 없는 날짜를 걸러낸다", () => {
  for (const ok of ["20270410", "20280229"]) assert.equal(isValidYmd(ok), true, ok);
  for (const bad of ["20270229", "20271301", "20270400", "00000000", "2027-04-10", "2027041", ""])
    assert.equal(isValidYmd(bad), false, bad);
});
