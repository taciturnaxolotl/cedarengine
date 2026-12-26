import { beforeEach, describe, expect, test } from "bun:test";
import { planBooklists } from "../src/collect/plan";
import { db, useDatabase } from "../src/db";
import { nextTerm } from "../src/lib/terms";
import { displayTerm, scheduleFor } from "../src/model/schedule";
import { replaceTerm } from "../src/store/catalog";
import { saveExamSchedule } from "../src/store/exams";
import { enrolmentOf, ingestHarvest } from "../src/store/harvest";
import { recentSweeps } from "../src/store/history";
import { upsertPeople } from "../src/store/people";
import { call } from "./call";

const TOKEN = process.env.BEARER_TOKEN!;
const OLD = "2026-12-04T00:00:00.000Z";

const books = (...names: string[]) =>
  names.map((name) => {
    const [department, course, section] = name.split("-");
    return { department, course, section };
  });

const catalog = (term: string, ...names: string[]) =>
  replaceTerm({
    term,
    fetchedAt: OLD,
    courses: [],
    sections: names.map((name) => ({
      Id: name,
      CourseId: name,
      CourseName: name.split("-").slice(0, 2).join("-"),
      SectionNameDisplay: name,
      FormattedMeetingTimes: [],
    })),
  });

beforeEach(() => {
  useDatabase(":memory:");
  upsertPeople([
    { Id: "1", LastName: "A", StudentType: "UG" },
    { Id: "2", LastName: "B", StudentType: "UG" },
  ]);
  catalog("2026FA", "BIO-1000-01", "ENG-1400-01");
  catalog("2027SP", "BIO-2000-01", "ENG-1400-01");
});

describe("the term a schedule opens on", () => {
  const finals = () =>
    saveExamSchedule({
      term: "2026FA",
      title: "",
      source: "",
      slots: [
        {
          heading: "MWF",
          patterns: [[1, 3, 5]],
          classStarts: ["09:00"],
          date: "2026-12-11",
          start: "08:00",
          end: "10:00",
        },
      ],
      fallback: { date: "2026-12-10", start: "15:30", end: "17:30" },
      note: "",
      fetchedAt: OLD,
    } as Parameters<typeof saveExamSchedule>[0]);

  test("moves on the day after the last final, on campus time", () => {
    finals();
    expect(displayTerm(new Date("2026-12-12T04:59:00Z"))).toBe("2026FA");
    expect(displayTerm(new Date("2026-12-12T05:01:00Z"))).toBe("2027SP");
  });

  test("follows the calendar when no exam table is held", () => {
    expect(displayTerm(new Date("2026-12-26T12:00:00Z"))).toBe("2026FA");
    expect(["2026FA", "2027SP", "2027SU"].map(nextTerm)).toEqual(["2027SP", "2027SU", "2027FA"]);
  });

  test("falls back to a term the student has, and lists terms in calendar order", () => {
    ingestHarvest("2026FA", [{ id: "1", books: books("BIO-1000-01") }]);
    expect(scheduleFor("1", undefined, "2027SP")?.term).toBe("2026FA");
    ingestHarvest("2027SP", [{ id: "1", books: books("BIO-2000-01") }]);
    expect(scheduleFor("1", undefined, "2027SP")?.term).toBe("2027SP");
    ingestHarvest("2027FA", [{ id: "1", books: [] }]);
    expect(enrolmentOf("1").map((row) => row.term)).toEqual(["2026FA", "2027SP", "2027FA"]);
  });
});

describe("a booklist from the wrong term", () => {
  test("is refused, and leaves what was on file alone", () => {
    ingestHarvest("2027SP", [{ id: "1", books: books("BIO-2000-01") }]);
    const tally = ingestHarvest("2027SP", [
      { id: "1", books: books("BIO-1000-01", "BIO-2000-01") },
    ]);
    expect(tally).toMatchObject({ refused: ["1"], changed: 0 });
    expect(enrolmentOf("1", "2027SP")[0]?.sections).toEqual(["BIO-2000-01"]);
  });

  test("is not suspected of shared or unknown sections, or without a catalog", () => {
    const list = [{ id: "1", books: books("ENG-1400-01", "XYZ-9999-01") }];
    expect(ingestHarvest("2027SP", list).refused).toEqual([]);
    expect(ingestHarvest("2025FA", [{ id: "1", books: books("BIO-1000-01") }]).refused).toEqual([]);
  });

  test("does not make the sweep ask forever, but the next one asks again", async () => {
    const start = await call("POST", "/v1/sync/start", TOKEN, {
      kind: "booklists",
      term: "2027SP",
    });
    const posted = await call("POST", "/v1/sync/booklists", TOKEN, {
      sweep: start.body.sweep,
      term: "2027SP",
      rows: [
        { id: "1", books: books("BIO-1000-01") },
        { id: "2", books: books("BIO-2000-01") },
      ],
    });
    expect(posted.body).toMatchObject({ refused: 1, remaining: 0, done: true });
    expect(recentSweeps(1)[0]).toMatchObject({ complete: 0 });
    expect(planBooklists("2027SP").ids).toEqual(["1"]);
  });
});

test("a refresh asks again about old lists, once, and an ordinary sweep does not", async () => {
  ingestHarvest("2027SP", [{ id: "1", books: books("BIO-2000-01") }], OLD);
  // Whatever day the tests run, make the list older than a day.
  db().exec("UPDATE booklists SET fetched_at = '2020-01-01T00:00:00.000Z'");
  expect(planBooklists("2027SP").ids).toEqual(["2"]);

  const start = await call("POST", "/v1/sync/start", TOKEN, {
    kind: "booklists",
    term: "2027SP",
    refresh: true,
  });
  expect(start.body.ids).toEqual(["2", "1"]);
  const post = (id: string) =>
    call("POST", "/v1/sync/booklists", TOKEN, {
      sweep: start.body.sweep,
      term: "2027SP",
      refresh: true,
      rows: [{ id, books: books("BIO-2000-01") }],
    });
  expect((await post("2")).body).toMatchObject({ remaining: 1, done: false });
  expect((await post("1")).body).toMatchObject({ remaining: 0, done: true });
  expect(recentSweeps(1)[0]).toMatchObject({ complete: 1, note: "2027SP refresh" });
});
