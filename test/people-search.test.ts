import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useDatabase } from "../src/db";
import { searchPeople, upsertPeople } from "../src/store/people";

const person = (id: string, first: string, last: string) => ({
  Id: id,
  FirstName: first,
  LastName: last,
  StudentType: "UG",
  StudentClass: "FR",
});

const found = (q: string) => searchPeople({ q }).map((p) => p.id);

beforeEach(() => {
  useDatabase(":memory:");
  upsertPeople(
    [
      person("1", "Peter", "Van Etten"),
      person("2", "Kieran", "Klukas"),
      person("3", "Mary", "Smith-Jones"),
      person("4", "Peter", "Ettenger"),
    ],
    "2026-01-01T00:00:00.000Z",
  );
});

describe("searching people by name", () => {
  test("a last name with a space is found by any of its words", () => {
    expect(found("peter etten")).toEqual(["4", "1"]);
    expect(found("peter van etten")).toEqual(["1"]);
    expect(found("peter van")).toEqual(["1"]);
    expect(found("etten")).toEqual(["4", "1"]);
  });

  test("the whole query may be a last name", () => {
    expect(found("van etten")).toEqual(["1"]);
  });

  test("hyphenated names split too", () => {
    expect(found("mary jones")).toEqual(["3"]);
  });

  test("a hyphen typed in the query is honoured", () => {
    expect(found("mary smith-jones")).toEqual(["3"]);
    expect(found("smith-jones")).toEqual(["3"]);
    expect(found("smith-jo")).toEqual(["3"]);
  });

  test("first then last still means first then last", () => {
    expect(found("kieran klukas")).toEqual(["2"]);
    expect(found("klukas kieran")).toEqual([]);
  });

  test("one word still reaches nicknames and usernames", () => {
    upsertPeople(
      [{ ...person("5", "Robert", "Tables"), Nickname: "Bobby", Username: "rtables" }],
      "2026-01-01T00:00:00.000Z",
    );
    expect(found("bobby")).toEqual(["5"]);
    expect(found("rtab")).toEqual(["5"]);
    expect(found("bobby tables")).toEqual(["5"]);
  });

  test("accents are ignored on either side", () => {
    upsertPeople(
      [person("6", "José", "Muñoz"), person("7", "Zoë", "Øster"), person("8", "Chloé", "Brontë")],
      "2026-01-01T00:00:00.000Z",
    );
    expect(found("jose")).toEqual(["6"]);
    expect(found("josé muñoz")).toEqual(["6"]);
    expect(found("jose munoz")).toEqual(["6"]);
    expect(found("JOSE")).toEqual(["6"]);
    expect(found("zoe oster")).toEqual(["7"]);
    expect(found("bronte")).toEqual(["8"]);
    expect(searchPeople({ last: "munoz" }).map((p) => p.firstName)).toEqual(["José"]);
  });
});

test("a database from before folding finds accented names after it opens", () => {
  const dir = mkdtempSync(join(tmpdir(), "cedarengine-"));
  const path = join(dir, "old.db");
  const old = new Database(path);
  old.exec(`CREATE TABLE people (id TEXT PRIMARY KEY, username TEXT, first_name TEXT,
    last_name TEXT, middle_name TEXT, nickname TEXT, city TEXT, state TEXT, country TEXT,
    department TEXT, title TEXT, office_code TEXT, office_name TEXT, office_room TEXT,
    office_phone TEXT, dorm_code TEXT, dorm_name TEXT, dorm_room TEXT, student_type TEXT,
    student_class TEXT, student_worker TEXT, emp_inactive TEXT, photo_url TEXT,
    payload TEXT NOT NULL, present INTEGER NOT NULL DEFAULT 1, first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL) STRICT`);
  old.exec(`INSERT INTO people (id, first_name, last_name, payload, first_seen, last_seen)
    VALUES ('1', 'José', 'Muñoz', '{}', 'x', 'x')`);
  old.close();
  try {
    useDatabase(path);
    expect(found("jose munoz")).toEqual(["1"]);
  } finally {
    useDatabase(":memory:");
    rmSync(dir, { recursive: true, force: true });
  }
});
