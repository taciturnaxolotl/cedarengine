import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useDatabase } from "../src/db";
import { call } from "./call";

const TOKEN = process.env.BEARER_TOKEN!;
// @ts-expect-error the extension is plain JavaScript
const { chooseTerm, harvestInPage } = await import("../extension/store.js");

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
