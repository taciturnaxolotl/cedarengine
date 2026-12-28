/**
 * The ingest surface, written for a browser extension.
 *
 * Three of the sources are behind a login the server cannot hold: the
 * directory and the course search need an SSO session, and the campus store
 * needs a WAF challenge solved by a real browser. A browser you are already
 * signed into has all of them, which makes the extension the natural collector
 * and this the natural shape for it — courier, not crawler.
 *
 * So the protocol is deliberately dumb on the client side. Ask what to do, do
 * it, post what came back, repeat until told to stop. Every decision about
 * coverage, splitting and completeness stays here.
 */

import { fileCrawl } from "../collect/catalog";
import {
  planBooklists,
  planCatalog,
  planDetails,
  planDirectory,
  planPhotos,
} from "../collect/plan";
import { db } from "../db";
import { badRequest, body, json, q } from "../lib/http";
import { currentTerm } from "../lib/terms";
import { ALL_COURSES } from "../store/catalog";
import { type DetailRow, type DetailTally, markNoDetails, putDetails } from "../store/details";
import { ingestHarvest } from "../store/harvest";
import { bumpSweep, finishSweep, lastSweep, noteRefusals, startSweep } from "../store/history";
import { retireUnseen, upsertPeople } from "../store/people";
import { markNoPhoto, type PhotoRow, putPhotos } from "../store/photos";
import type { RouteDef } from "./types";

interface StartBody {
  kind?: "directory" | "booklists" | "catalog" | "photos" | "details";
  /**
   * Directory: sweep the whole name space again, required before anyone can be
   * retired. Booklists: ask again about students who already have one.
   */
  refresh?: boolean;
  term?: string;
  limit?: number;
  /** Catalog only: the term codes Self-Service lists right now. */
  listed?: string[];
}

interface CatalogBody {
  sweep?: number;
  term?: string;
  sections?: any[];
  courses?: any[];
  /** The last post of a sweep, carrying the terms that could not be fetched, and why. */
  done?: boolean;
  failed?: string[];
}

interface DirectoryBody {
  sweep?: number;
  results?: { last: string; first: string; people: Record<string, unknown>[] }[];
  limit?: number;
}

interface BooklistBody {
  sweep?: number;
  term?: string;
  /** Whatever the sweep was started with. */
  refresh?: boolean;
  rows?: { id: string | number; books?: any[] }[];
}

interface PersonBatchBody<Row> {
  sweep?: number;
  rows?: Row[];
  /** Ids the courier asked about that the source had nothing for. */
  missed?: string[];
}

/** A sweep that fetches one thing per person: photos, detail pages. */
interface PersonSweep<Row, Tally extends object> {
  path: string;
  summary: string;
  body: string;
  rowShape: string;
  store: (rows: Row[]) => Tally;
  /** How a stored batch reads in the sweep log. */
  counts: (tally: Tally) => { added: number; changed: number };
  miss: (id: string) => void;
  plan: () => { remaining: number; ids: unknown[] };
}

function personSweepRoute<Row, Tally extends object>(sweep: PersonSweep<Row, Tally>): RouteDef {
  return {
    method: "POST",
    path: sweep.path,
    tag: "sync",
    summary: sweep.summary,
    body: sweep.body,
    handler: async (request) => {
      const payload = await body<PersonBatchBody<Row>>(request);
      const rows = payload.rows ?? [];
      const missed = payload.missed ?? [];
      if (!Array.isArray(rows) || !Array.isArray(missed)) {
        throw badRequest(`rows must be an array of ${sweep.rowShape}, missed an array of ids`);
      }

      const tally = sweep.store(rows);
      for (const id of missed) if (id) sweep.miss(String(id));
      if (payload.sweep) {
        bumpSweep(payload.sweep, { seen: rows.length + missed.length, ...sweep.counts(tally) });
      }

      const plan = sweep.plan();
      const done = plan.remaining === 0;
      if (payload.sweep && done) finishSweep(payload.sweep, { complete: true });
      return json({ ...plan, ...tally, missed: missed.length, done });
    },
  };
}

const sweepStartedAt = (id: number): string | null =>
  db().query<{ started_at: string }, [number]>("SELECT started_at FROM sweeps WHERE id = ?").get(id)
    ?.started_at ?? null;

/** A sweep with nothing to fetch gets no posts, so nothing later would close it. */
function closeIfIdle<Plan extends { remaining: number }>(sweep: number, plan: Plan): Plan {
  if (plan.remaining === 0) finishSweep(sweep, { complete: true });
  return plan;
}

/** A directory refresh cut short in the last day, to carry on rather than start over. */
const openRefresh = (): number | null =>
  db()
    .query<{ id: number }, [string]>(
      `SELECT id FROM sweeps WHERE kind = 'directory' AND note = 'refresh'
         AND finished_at IS NULL AND started_at > ? ORDER BY id DESC LIMIT 1`,
    )
    .get(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())?.id ?? null;

export const syncRoutes: RouteDef[] = [
  {
    method: "GET",
    path: "/v1/sync/manifest",
    tag: "sync",
    summary: "What the extension should collect, and how stale each source is",
    query: [{ name: "term", description: "Term to harvest booklists for" }],
    handler: (_request, url) => {
      const term = q(url, "term") ?? currentTerm();
      const plan = planDirectory(0);
      return json({
        term,
        directory: {
          lastSweep: lastSweep("directory"),
          ...plan,
          settled: plan.pending === 0,
        },
        booklists: { ...planBooklists(term, 0), lastSweep: lastSweep("booklists") },
        catalog: { lastSweep: lastSweep("catalog") },
      });
    },
  },
  {
    method: "POST",
    path: "/v1/sync/start",
    tag: "sync",
    summary: "Open a sweep and get the first batch of work",
    body: '{ "kind": "directory" | "booklists" | "catalog" | "photos" | "details", "refresh": false, "term": "2027SP", "limit": 100, "listed": ["2026FA"] }',
    handler: async (request) => {
      const options = await body<StartBody>(request);
      const kind = options.kind ?? "directory";

      if (kind === "catalog") {
        const listed = options.listed ?? [];
        if (!Array.isArray(listed)) throw badRequest("listed must be an array of term codes");
        const plan = planCatalog(listed.map(String));
        const sweep = startSweep("catalog", "extension", plan.terms.join(" "));
        return json({ sweep, kind, ...plan });
      }

      if (kind === "booklists") {
        const term = options.term ?? currentTerm();
        const refresh = options.refresh === true;
        const sweep = startSweep("booklists", "extension", refresh ? `${term} refresh` : term);
        const plan = planBooklists(term, options.limit ?? 500, { refresh });
        return json({ sweep, kind, ...closeIfIdle(sweep, plan) });
      }

      if (kind === "photos") {
        const sweep = startSweep("photos", "extension");
        return json({ sweep, kind, ...closeIfIdle(sweep, planPhotos(options.limit ?? 200)) });
      }

      if (kind === "details") {
        const sweep = startSweep("details", "extension");
        return json({ sweep, kind, ...closeIfIdle(sweep, planDetails(options.limit ?? 200)) });
      }

      // A fresh generation is the only thing that can prove somebody left, so
      // refreshing clears the record of which queries have been asked.
      const resumed = options.refresh ? openRefresh() : null;
      if (options.refresh && !resumed) db().exec("DELETE FROM sweep_queries");
      const sweep =
        resumed ?? startSweep("directory", "extension", options.refresh ? "refresh" : undefined);
      return json({ sweep, kind, ...planDirectory(options.limit ?? 100) });
    },
  },
  {
    method: "POST",
    path: "/v1/sync/directory",
    tag: "sync",
    summary: "Post directory results and get the next batch",
    body: '{ "sweep": 12, "results": [{ "last": "kl", "first": "", "people": [...] }] }',
    handler: async (request) => {
      const payload = await body<DirectoryBody>(request);
      const results = payload.results ?? [];

      const database = db();
      const noteQuery = database.query(
        "INSERT OR REPLACE INTO sweep_queries (last, first, count, at) VALUES (?, ?, ?, ?)",
      );

      let added = 0;
      let changed = 0;
      let seen = 0;
      for (const result of results) {
        const at = new Date().toISOString();
        const tally = upsertPeople(result.people ?? [], at);
        noteQuery.run(result.last ?? "", result.first ?? "", (result.people ?? []).length, at);
        added += tally.added;
        changed += tally.changed;
        seen += tally.seen;
      }

      if (payload.sweep) bumpSweep(payload.sweep, { seen, added, changed });

      const plan = planDirectory(payload.limit ?? 100);
      const settled = plan.pending === 0;
      let vanished = 0;

      // The sweep is only finished when nothing is left to ask, and only a
      // generation that started from scratch may retire the people it missed.
      if (settled && payload.sweep) {
        const startedAt = sweepStartedAt(payload.sweep);
        const refreshed =
          db()
            .query<{ note: string | null }, [number]>("SELECT note FROM sweeps WHERE id = ?")
            .get(payload.sweep)?.note === "refresh";
        if (startedAt && refreshed) vanished = retireUnseen(startedAt);
        finishSweep(payload.sweep, {
          vanished,
          complete: refreshed && plan.stuck === 0,
        });
      }

      return json({ ...plan, accepted: results.length, added, changed, vanished, done: settled });
    },
  },
  {
    method: "POST",
    path: "/v1/sync/booklists",
    tag: "sync",
    summary: "Post harvested booklists and get the next batch of ids",
    body: '{ "sweep": 13, "term": "2027SP", "refresh": false, "rows": [{ "id": "1234567", "books": [...] }] }',
    handler: async (request) => {
      const payload = await body<BooklistBody>(request);
      const term = payload.term ?? currentTerm();
      const rows = payload.rows ?? [];
      if (!Array.isArray(rows)) throw badRequest("rows must be an array of { id, books }");

      const tally = ingestHarvest(term, rows);
      if (payload.sweep) {
        bumpSweep(payload.sweep, {
          seen: tally.students,
          added: tally.added,
          changed: tally.changed,
        });
      }

      const refused = payload.sweep
        ? noteRefusals(payload.sweep, tally.refused)
        : tally.refused.length;
      const plan = planBooklists(term, 500, { refresh: payload.refresh, sweep: payload.sweep });
      if (payload.sweep && plan.remaining === 0) {
        finishSweep(payload.sweep, {
          complete: refused === 0,
          note: refused ? `${term} · ${refused} refused, wrong term` : undefined,
        });
      }
      return json({ ...plan, ...tally, refused, term, done: plan.remaining === 0 });
    },
  },
  personSweepRoute<PhotoRow, { stored: number; unchanged: number }>({
    path: "/v1/sync/photos",
    summary: "Post fetched directory photos and get the next batch of ids",
    body: '{ "sweep": 15, "rows": [{ "id": "1234567", "contentType": "image/jpeg", "base64": "..." }], "missed": ["7654321"] }',
    rowShape: "{ id, contentType, base64 }",
    store: putPhotos,
    counts: ({ stored, unchanged }) => ({ added: stored, changed: unchanged }),
    miss: markNoPhoto,
    plan: () => planPhotos(200),
  }),
  personSweepRoute<DetailRow, DetailTally>({
    path: "/v1/sync/details",
    summary: "Post what each person's own directory page says and get the next batch of ids",
    body: '{ "sweep": 16, "rows": [{ "id": "1234567", "reunionClass": "2030", "poBox": "4102" }], "missed": ["7654321"] }',
    rowShape: "{ id, reunionClass, poBox }",
    store: putDetails,
    counts: ({ stored, changed }) => ({ added: stored, changed }),
    miss: markNoDetails,
    plan: () => planDetails(200),
  }),
  {
    method: "POST",
    path: "/v1/sync/catalog",
    tag: "sync",
    summary: "Post one term of the course search, or close the catalog sweep",
    body: '{ "sweep": 14, "term": "2027SP", "sections": [...], "courses": [...] } | { "sweep": 14, "done": true, "failed": ["2027SP (why)"] }',
    handler: async (request) => {
      const payload = await body<CatalogBody>(request);

      if (payload.done) {
        const failed = Array.isArray(payload.failed) ? payload.failed.map(String) : [];
        if (payload.sweep) {
          finishSweep(payload.sweep, {
            complete: failed.length === 0,
            note: failed.length ? `failed: ${failed.join("; ")}` : undefined,
          });
        }
        return json({ done: true, failed });
      }

      if (!payload.term) throw badRequest("term is required");
      const sections = payload.sections ?? [];
      const courses = payload.courses ?? [];
      if (!Array.isArray(sections) || !Array.isArray(courses)) {
        throw badRequest("sections and courses must be arrays");
      }

      const filed = fileCrawl(payload.term, sections, courses);
      if (payload.sweep) bumpSweep(payload.sweep, { seen: filed.sections + filed.courses });
      // Nothing filed means the previous catalog was kept on purpose, and the
      // courier should count the term as failed.
      const kept = payload.term === ALL_COURSES ? filed.courses === 0 : filed.sections === 0;
      return json({ term: payload.term, ...filed, kept });
    },
  },
];
