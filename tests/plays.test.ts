import assert from "node:assert/strict";
import test from "node:test";
import { fetchGamePlays } from "../lib/plays";
import { mockRelay } from "./helpers";

const innings = (plays: { inn: number }[] | null) => [...new Set(plays?.map((p) => p.inn))];

test("끝난 경기의 타석을 순서대로 모은다", async (t) => {
  mockRelay(t, (inning) => (inning <= 9 ? [50, 60] : []));
  const plays = await fetchGamePlays("PLAYS1");
  assert.equal(plays?.length, 18);
  assert.deepEqual(innings(plays), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test("이닝이 빠진 타석 기록은 완성본으로 돌려주지 않는다", async (t) => {
  mockRelay(t, (inning) => (inning === 5 ? null : inning <= 9 ? [50, 60] : []));
  assert.equal(await fetchGamePlays("PLAYS2"), null);
});

test("일시적인 타석 요청 실패는 한 번 다시 요청한다", async (t) => {
  let failed = false;
  mockRelay(t, (inning) => {
    if (inning === 5 && !failed) {
      failed = true;
      return null;
    }
    return inning <= 9 ? [50, 60] : [];
  });
  assert.equal((await fetchGamePlays("PLAYS3"))?.length, 18);
});

test("수집이 멈췄던 동안의 타석도 다시 가져온다", async (t) => {
  mockRelay(t, () => [50, 60]);
  const prev = (await fetchGamePlays("PLAYS4", { currentInning: 2, prev: [] }))!;
  const plays = await fetchGamePlays("PLAYS4", { currentInning: 6, prev });
  assert.deepEqual(innings(plays), [1, 2, 3, 4, 5, 6]);
});

test("진행 중에 요청이 실패하면 저장된 타석을 유지한다", async (t) => {
  mockRelay(t, () => [50, 60]);
  const prev = (await fetchGamePlays("PLAYS5A", { currentInning: 3, prev: [] }))!;
  t.mock.restoreAll();
  mockRelay(t, () => null);
  assert.deepEqual(await fetchGamePlays("PLAYS5B", { currentInning: 3, prev }), prev);
});
