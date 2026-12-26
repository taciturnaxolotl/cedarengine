/**
 * What to ask next.
 *
 * The sweep's splitting logic lives here rather than in whatever is doing the
 * asking, so the browser extension can stay a courier: it fetches a list of
 * queries, runs them against a page it is already signed into, and posts the
 * rows back. Every decision about coverage — which prefix is hiding rows, when
 * the sweep has settled — stays in one place next to the data it reasons about.
 */

import { db } from "../db";
import { byTerm, currentTerm, termOrder } from "../lib/terms";
import { ALL_COURSES, termStats } from "../store/catalog";

export interface Query {
  last: string;
  first: string;
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz".split("");

/**
 * The result cap, recognised by the plateau it makes.
 *
 * A server that truncates every answer at N produces ties at exactly N, over
 * and over, from queries with nothing else in common. A single largest result
 * is just the largest result — splitting behind it costs twenty-six requests
 * and finds nothing. So a cap is only believed once two queries have hit the
 * same ceiling.
 */
export function capOf(counts: Iterable<number>): number {
  const seen = new Map<number, number>();
  for (const count of counts) seen.set(count, (seen.get(count) ?? 0) + 1);
  let cap = 0;
  for (const [count, times] of seen) if (times >= 2 && count > cap) cap = count;
  return cap;
}

/** Every run of letters inside a prefix, and the empty one. */
function partsOf(text: string): string[] {
  const parts = [""];
  for (let i = 0; i < text.length; i++)
    for (let j = i + 1; j <= text.length; j++) parts.push(text.slice(i, j));
  return parts;
}

export interface PlanState {
  cap: number;
  /** Queries already answered. */
  asked: number;
  pending: number;
  stuck: number;
}

interface Plan extends PlanState {
  queries: Query[];
}

/**
 * The next slice of directory queries, plus where the sweep stands.
 *
 * A query pegged at the result cap is hiding rows behind it and gets split;
 * one that came back short is complete. When nothing is pending and nothing is
 * pegged, the sweep has seen everybody.
 *
 * The directory matches anywhere in a name, so once "mit" has come back short
 * "smit" can hold nobody new and is never asked.
 */
export function planDirectory(limit = 100, maxDepth = 4): Plan {
  const rows = db()
    .query<{ last: string; first: string; count: number }, []>(
      "SELECT last, first, count FROM sweep_queries",
    )
    .all();

  const done = new Map(rows.map((row) => [`${row.last}|${row.first}`, row.count]));
  const cap = capOf(rows.map((row) => row.count));

  const complete = (last: string, first: string) => (done.get(`${last}|${first}`) ?? cap) < cap;
  const covered = (last: string, first: string) =>
    partsOf(last).some((l) => partsOf(first).some((f) => complete(l, f)));

  const queries: Query[] = [];
  const seen = new Set<string>();
  const push = (last: string, first: string) => {
    const key = `${last}|${first}`;
    if (done.has(key) || seen.has(key) || covered(last, first)) return;
    seen.add(key);
    queries.push({ last, first });
  };

  // Seeds first: a-z on the last name covers the whole population.
  for (const letter of ALPHABET) push(letter, "");

  let stuck = 0;
  for (const [key, count] of done) {
    if (!cap || count < cap) continue;
    const [last = "", first = ""] = key.split("|");
    if (!last) continue;
    if (last.length >= maxDepth && first.length >= maxDepth) {
      stuck++;
      continue;
    }
    if (last.length < maxDepth) for (const letter of ALPHABET) push(last + letter, first);
    else for (const letter of ALPHABET) push(last, first + letter);
  }
  // Shortest first: each one that comes back short rules out longer ones.
  queries.sort((a, b) => a.last.length + a.first.length - b.last.length - b.first.length);

  return {
    cap,
    asked: done.size,
    pending: queries.length,
    stuck,
    queries: queries.slice(0, limit),
  };
}

const STUDENT_TYPES = ["UG", "UGO", "GS", "P4"];

/** A refresh leaves alone anything fetched this recently, so one that dies can be resumed. */
const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Students with no booklist on file for a term. The harvester's to-do list.
 *
 * A refresh also asks again about anyone whose list is over a day old, after
 * the students with none. Whoever `sweep` was refused is left for the next one.
 */
export function planBooklists(
  term: string,
  limit = 500,
  { refresh = false, sweep = 0 }: { refresh?: boolean; sweep?: number } = {},
) {
  const cutoff = refresh ? new Date(Date.now() - REFRESH_AFTER_MS).toISOString() : "";
  const rows = db()
    .query<{ id: string }, (string | number)[]>(
      `SELECT p.id FROM people p
       LEFT JOIN booklists b ON b.term = ? AND b.student_id = p.id
       WHERE p.present = 1
         AND p.student_type IN (${STUDENT_TYPES.map(() => "?").join(",")})
         AND (b.student_id IS NULL OR b.fetched_at < ?)
         AND NOT EXISTS (
           SELECT 1 FROM booklist_refusals r WHERE r.sweep = ? AND r.student_id = p.id
         )
       ORDER BY b.student_id IS NOT NULL, p.last_name, p.first_name`,
    )
    .all(term, ...STUDENT_TYPES, cutoff, sweep);
  return { term, remaining: rows.length, ids: rows.slice(0, limit).map((r) => r.id) };
}

/**
 * Who needs their directory photo fetched.
 *
 * Only the students: faculty carry a public cedarville.edu image the app loads
 * on its own. A student's photo is a relative campus-portal link, so the plan
 * hands the courier the person id and that relative path to fetch signed in.
 *
 * Anyone with no photo comes first, then anyone whose photo has not been
 * checked in `maxAgeDays` — re-fetched so a new headshot is noticed, while the
 * hash keeps an unchanged one from being rewritten. So the sweep converges, and
 * then drifts back over everyone slowly.
 */
export function planPhotos(limit = 500, maxAgeDays = 90) {
  const rows = stalePeople<{ id: string; url: string }>({
    table: "photos",
    maxAgeDays,
    columns: "p.id AS id, p.photo_url AS url",
    filter: "p.photo_url IS NOT NULL AND p.photo_url <> '' AND p.photo_url NOT LIKE 'http%'",
  });
  return { remaining: rows.length, ids: rows.slice(0, limit) };
}

/**
 * Whose own directory page needs fetching, for the fields only it carries.
 *
 * Everyone still listed, staff included: a professor has an email and, often
 * enough, a reunion class. The never-asked come first, then anyone not asked in
 * `maxAgeDays`. Mailboxes are reassigned over the summer and a reunion class
 * moves when somebody falls a year behind, so the window is short enough to
 * notice either within a term and long enough that ten thousand single
 * requests are spread thin.
 */
export function planDetails(limit = 500, maxAgeDays = 45) {
  const rows = stalePeople<{ id: string }>({ table: "person_details", maxAgeDays });
  return { remaining: rows.length, ids: rows.slice(0, limit).map((r) => r.id) };
}

interface StaleQuery {
  /** A per-person table keyed by student_id with a fetched_at. */
  table: "photos" | "person_details";
  maxAgeDays: number;
  columns?: string;
  filter?: string;
}

/** Listed people with no row in `table` yet, then the stalest, oldest first. */
function stalePeople<Row>({ table, maxAgeDays, columns = "p.id AS id", filter }: StaleQuery) {
  const cutoff = new Date(Date.now() - maxAgeDays * 24 * 60 * 60 * 1000).toISOString();
  return db()
    .query<Row, [string]>(
      `SELECT ${columns} FROM people p
       LEFT JOIN ${table} t ON t.student_id = p.id
       WHERE p.present = 1 ${filter ? `AND ${filter}` : ""}
         AND (t.student_id IS NULL OR t.fetched_at < ?)
       ORDER BY t.fetched_at IS NOT NULL, t.fetched_at, p.last_name, p.first_name`,
    )
    .all(cutoff);
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Which parts of the course catalog are worth fetching again.
 *
 * `listed` is whatever terms Self-Service offers right now. Past terms are
 * frozen, so only this one and the ones ahead are crawled, every time, because
 * seats move all through registration. The every-course listing only feeds
 * the prerequisite graph and barely moves, so it waits a week. An unfamiliar
 * term code is skipped rather than guessed at.
 */
export function planCatalog(listed: string[], now = new Date()) {
  const floor = termOrder(currentTerm(now))!;
  const terms = [...new Set(listed)]
    .filter((code) => (termOrder(code) ?? -1) >= floor)
    .sort(byTerm);

  const held = termStats().find((t) => t.term === ALL_COURSES)?.fetchedAt;
  const allCourses = !held || now.getTime() - Date.parse(held) >= WEEK_MS;
  return { terms, allCourses };
}
