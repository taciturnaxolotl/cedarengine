import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useDatabase } from "../src/db";
import { call } from "./call";

const TOKEN = process.env.BEARER_TOKEN!;
// @ts-expect-error the extension is plain JavaScript
const { chooseTerm, harvestInPage } = await import("../extension/store.js");
// @ts-expect-error the extension is plain JavaScript
const { runLeft, stepLeft } = await import("../extension/estimate.js");
// @ts-expect-error the extension is plain JavaScript
const { pool } = await import("../extension/engine.js");
// @ts-expect-error the extension is plain JavaScript
const { syncCatalog } = await import("../extension/self-service.js");

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const page = (books: string) => `<div class="book-list-container">${books}</div>`;
const BOOK = `<div class="book-container"><div class="book-title"> Botany </div>
  <span>Department: BIO-Biology </span><span>Course: 2500-Botany</span><span>Section: 01-01</span></div>`;

const store = (answer: (id: string) => Response) => {
  globalThis.fetch = (async (url: string) =>
    answer(/student_id=(\d+)/.exec(url)![1]!)) as unknown as typeof fetch;
};

describe("reading booklists in the store page", () => {
  test("keeps an empty list, and sets aside a student the store errors on", async () => {
    store((id) =>
      id === "0"
        ? new Response("oops", { status: 500 })
        : new Response(page(id === "1" ? BOOK : "")),
    );
    const result = await harvestInPage(["0", "1", "2"]);
    expect(result).toMatchObject({ failed: ["0"], challenged: false });
    const rows = Object.fromEntries(result.rows.map((r: any) => [r.id, r.books]));
    expect(rows["2"]).toEqual([]);
    expect(rows["1"]).toMatchObject([
      { title: "Botany", department: "BIO-Biology", course: "2500-Botany", section: "01-01" },
    ]);
  });

  test("stops at a challenge page", async () => {
    store(() => new Response("<script>challenge</script>", { status: 202 }));
    const result = await harvestInPage(Array.from({ length: 40 }, (_, i) => String(i)));
    expect(result).toEqual({ rows: [], failed: [], challenged: true });
  });

  test("files under the store's own term, and will not guess between two", () => {
    expect(chooseTerm(["2027SP"], "")).toBe("2027SP");
    expect(() => chooseTerm(["2027SP"], "2026FA")).toThrow("not 2026FA");
    expect(() => chooseTerm(["2026FA", "2027SP"], "")).toThrow("name one");
    expect(chooseTerm(["2026FA", "2027SP"], "2027SP")).toBe("2027SP");
  });
});

describe("how long is left", () => {
  const now = 1_000_000;

  test("goes by the step's own pace, not counting what an earlier run did", () => {
    const live = { startedAt: now - 10_000, base: 500, done: 600, left: 200 };
    expect(stepLeft(live, { ms: 1 }, now)).toBe(20_000);
  });

  test("falls back on last time, and admits when there was none", () => {
    expect(stepLeft({ startedAt: now - 1000, done: 3, left: 90 }, { ms: 5000 }, now)).toBe(4000);
    expect(stepLeft(undefined, undefined, now)).toBeNull();
  });

  test("counts only the longer of the two sides that run together", () => {
    const results = { booklists: { ms: 9000 }, photos: { ms: 2000 }, details: { ms: 3000 } };
    const steps = ["directory", "booklists", "photos", "details"];
    const live = { directory: { startedAt: 0, ended: true } };
    expect(runLeft({ steps, live }, results, now)).toEqual({ ms: 9000, unknown: [] });
    expect(runLeft({ steps, live: {} }, results, now).unknown).toEqual(["directory"]);
  });
});

test("a pool does everything, and starts nothing more after a throw", async () => {
  const seen: number[] = [];
  await pool([1, 2, 3, 4, 5, 6], async (n: number) => void seen.push(n));
  expect(seen.sort()).toEqual([1, 2, 3, 4, 5, 6]);

  let started = 0;
  const failing = pool(Array.from({ length: 50 }), async () => {
    started++;
    await Promise.resolve();
    throw new Error("signed out");
  });
  await expect(failing).rejects.toThrow("signed out");
  expect(started).toBe(4);
});

test("a catalog term that fails says why, on the page and in the sweep log", async () => {
  const posts: any[] = [];
  (globalThis as any).chrome = {
    storage: { local: { get: async () => ({ engine: "https://engine.test", token: "t" }) } },
  };
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const url = String(input);
    const reply = (body: string, status = 200) =>
      Object.defineProperty(new Response(body, { status }), "url", { value: url });
    if (url.endsWith("/Courses/Search"))
      return reply('<input name="__RequestVerificationToken" value="x">');
    if (url.endsWith("GetCatalogAdvancedSearch"))
      return reply(JSON.stringify({ Terms: [{ Item1: "2027SP" }] }));
    if (url.endsWith("/v1/sync/start"))
      return reply(JSON.stringify({ sweep: 1, terms: ["2027SP"], allCourses: false }));
    if (url.endsWith("/v1/sync/catalog")) {
      posts.push(JSON.parse(String(init?.body)));
      return reply("{}");
    }
    return reply("<h1>Server Error</h1>", 500);
  }) as unknown as typeof fetch;

  try {
    await expect(syncCatalog(async () => {})).rejects.toThrow(
      /2027SP \(.*answered 500, not JSON\)/,
    );
  } finally {
    delete (globalThis as any).chrome;
  }
  expect(posts).toHaveLength(1);
  expect(posts[0].failed[0]).toContain("answered 500");
});

describe("refreshing the directory", () => {
  beforeEach(() => {
    useDatabase(":memory:");
  });

  test("carries on a refresh that was cut short instead of starting over", async () => {
    const start = () =>
      call("POST", "/v1/sync/start", TOKEN, { kind: "directory", refresh: true, limit: 5 });
    const first = await start();
    await call("POST", "/v1/sync/directory", TOKEN, {
      sweep: first.body.sweep,
      results: [{ last: "a", first: "", people: [] }],
    });
    const second = await start();
    expect(second.body).toMatchObject({ sweep: first.body.sweep, asked: 1 });
  });
});
