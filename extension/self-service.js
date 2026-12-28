/** Everything read from Self-Service: the directory, its photos and pages, and the course catalog. */

import { BATCH, engine, pool, report, Stopped, sleep } from "./engine.js";

const DIRECTORY = "https://selfservice.cedarville.edu";
const DIRECTORY_PAGE = `${DIRECTORY}/CedarInfo/Directory`;
const STUDENT_PAGE = `${DIRECTORY}/Student/Student/Courses/Search`;
const CATALOG_DELAY_MS = 300;

export class SignedOut extends Error {
  /** The page whose session lapsed; opening it in a tab signs it back in. */
  constructor(page = DIRECTORY_PAGE) {
    super("signed out of Self-Service");
    this.page = page;
  }
}

/** One directory query, with your own session cookie riding along. */
async function directoryQuery(last, first) {
  const params = new URLSearchParams();
  if (last) params.set("LastNameSearch", last);
  if (first) params.set("FirstNameSearch", first);

  const response = await fetch(`${DIRECTORY}/CedarInfo/Directory/SearchResultsJson?${params}`, {
    credentials: "include",
    // Signed out, Self-Service 302s to the Microsoft SSO page. Following that
    // cross-origin redirect with these headers trips a CORS preflight that the
    // SSO host does not answer, so the fetch throws instead of reporting the
    // real problem. Stopping at the redirect keeps it a clean "signed out".
    redirect: "manual",
    headers: { "x-requested-with": "XMLHttpRequest", accept: "*/*" },
  });
  if (response.type === "opaqueredirect" || response.redirected) throw new SignedOut();
  if (response.status === 401 || response.status === 403) throw new SignedOut();
  const data = await response.json().catch(() => null);
  if (!Array.isArray(data)) throw new SignedOut();
  return data;
}

/**
 * A data-free check that the CedarInfo session is live. The directory landing
 * page is HTML behind the login and returns 200 when signed in; a redirect off
 * it means signed out.
 */
async function selfServiceReady() {
  try {
    const response = await fetch(DIRECTORY_PAGE, {
      credentials: "include",
      redirect: "manual",
      headers: { accept: "text/html" },
    });
    return response.ok && response.type !== "opaqueredirect" && !response.redirected;
  } catch {
    return false;
  }
}

/**
 * The same check for the Student app the catalog lives in. It keeps its own
 * session, which lapses independently of CedarInfo's. Its page redirects even
 * when signed in, so the redirect is followed and the landing URL is the signal.
 */
async function studentReady() {
  try {
    const response = await fetch(STUDENT_PAGE, {
      credentials: "include",
      headers: { accept: "text/html" },
    });
    return response.ok && !bounced(response);
  } catch {
    return false;
  }
}

/** CedarInfo first: its sign-in is the real SSO one, after which Student follows silently. */
const LOGINS = [
  { page: DIRECTORY_PAGE, ready: selfServiceReady },
  { page: STUDENT_PAGE, ready: studentReady },
];

/**
 * Auth first. Self-Service needs SSO sessions the server cannot hold, so make
 * sure both are live before the sweep leans on them. Opening a lapsed app's page
 * in a tab is what signs it back in, so do that and wait a few minutes for the
 * person to finish rather than failing the whole run on the first query.
 */
export async function ensureSelfService() {
  const opened = new Set();
  for (let waited = 0; waited <= 180_000; waited += 3000) {
    const dead = [];
    for (const login of LOGINS) if (!(await login.ready())) dead.push(login);
    if (!dead.length) {
      if (waited) await report({ note: null });
      return true;
    }
    if (!opened.has(dead[0].page)) {
      opened.add(dead[0].page);
      await chrome.tabs.create({ url: dead[0].page, active: true });
    }
    await report({ note: `waiting for Self-Service sign-in · ${waited / 1000}s` });
    await sleep(3000);
  }
  return false;
}

/** About what a whole sweep takes. The engine only knows the next few, so its own count starts low. */
const USUAL_SEARCHES = 2300;

/** Every run asks for the whole directory again; the engine resumes one cut short today. */
export async function syncDirectory(report) {
  let plan = await engine("/v1/sync/start", { kind: "directory", refresh: true, limit: BATCH });
  const { sweep } = plan;
  const stats = { new: 0, changed: 0, gone: 0 };
  const base = plan.asked;

  while (plan.queries?.length) {
    const results = [];
    const { asked, pending } = plan;
    await pool(plan.queries, async ({ last, first }) => {
      results.push({ last, first, people: await directoryQuery(last, first) });
      const done = asked + results.length;
      const left = Math.max(pending - results.length, USUAL_SEARCHES - done);
      await report({ base, done, left });
    });
    plan = await engine("/v1/sync/directory", { sweep, results, limit: BATCH });
    stats.new += plan.added;
    stats.changed += plan.changed;
    stats.gone += plan.vanished;
    await report({ stats });
    if (plan.done) break;
  }
  return stats;
}

// ---- the catalog ---------------------------------------------------------

/**
 * Signed out, Self-Service bounces to its login page, which bounces again to
 * the SAML provider. Either way the URL stops being a course search URL. These
 * pages follow their internal redirects rather than stopping at them, so the
 * final URL is the signal — unlike the directory JSON endpoint, which answers
 * straight and is read with redirect:"manual".
 */
const bounced = (response) =>
  !response.url.startsWith(DIRECTORY) || response.url.includes("/Account/Login");

/**
 * Ellucian's antiforgery token, scraped from the search page. The cookie it is
 * bound to lands in the browser's own jar, so only the token is kept here. This
 * uses the authenticated /Student/Student/Courses/* area: the anonymous
 * /Student/Courses/* catalog the server collector used is now gated, which is
 * why collecting it moved into the signed-in browser.
 */
async function courseSearchToken() {
  const response = await fetch(STUDENT_PAGE, {
    credentials: "include",
    headers: { accept: "text/html" },
  });
  if (bounced(response)) throw new SignedOut(STUDENT_PAGE);
  const html = await response.text();
  const token = /name="__RequestVerificationToken"[^>]*value="([^"]+)"/.exec(html)?.[1];
  if (!token) throw new Error("no antiforgery token on the course search page");
  return token;
}

async function courseJson(token, path, body) {
  const response = await fetch(DIRECTORY + path, {
    method: body ? "POST" : "GET",
    credentials: "include",
    headers: {
      accept: "application/json",
      "x-requested-with": "XMLHttpRequest",
      __RequestVerificationToken: token,
      // Ellucian sends exactly this malformed content type; mirroring it.
      ...(body ? { "content-type": "application/json, charset=UTF-8" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (bounced(response)) throw new SignedOut(STUDENT_PAGE);
  const data = await response.json().catch(() => null);
  if (!data) throw new Error(`${path} answered ${response.status}, not JSON`);
  return data;
}

/** Every page of one search, deduplicated by id as sections shift between pages. */
async function everyPage(token, criteria, key, onPage) {
  const byId = new Map();
  for (let page = 1, total = 1; page <= total; page++) {
    const result = await courseJson(token, "/Student/Student/Courses/PostSearchCriteria", {
      quantityPerPage: 100,
      searchResultsView: "SectionListing",
      ...criteria,
      pageNumber: page,
    });
    total = Math.max(result.TotalPages ?? 1, 1);
    for (const item of result[key] ?? [])
      if (item?.Id && !byId.has(item.Id)) byId.set(item.Id, item);
    await onPage?.(page, total);
    if (page < total) await sleep(CATALOG_DELAY_MS);
  }
  return [...byId.values()];
}

export async function syncCatalog(report) {
  const stats = { sections: 0, courses: 0 };
  const token = await courseSearchToken();
  const vocabulary = await courseJson(token, "/Student/Student/Courses/GetCatalogAdvancedSearch");
  const listed = (vocabulary.Terms ?? []).map((term) => term.Item1);

  const plan = await engine("/v1/sync/start", { kind: "catalog", listed });
  const { sweep } = plan;
  const wanted = [...(plan.terms ?? []), ...(plan.allCourses ? ["ALL"] : [])];
  // Every term is a failure until it is filed.
  const failures = new Map(wanted.map((term) => [term, "not reached"]));
  const failed = () => [...failures].map(([term, why]) => `${term} (${why})`);

  const fetchOne = async (term) => {
    const progress = (phase) => (page, pages) =>
      report({ note: `${term} ${phase}, page ${page} of ${pages}` });
    // The every-course listing has no sections, and no term to narrow it.
    const all = term === "ALL";
    const criteria = all ? {} : { terms: [term] };
    const sections = all ? [] : await everyPage(token, criteria, "Sections", progress("sections"));
    const courses = await everyPage(
      token,
      { ...criteria, searchResultsView: "CatalogListing" },
      "CourseFullModels",
      progress("courses"),
    );
    const posted = await engine("/v1/sync/catalog", { sweep, term, sections, courses });
    if (posted.kept) throw new Error("came back empty, kept the old copy");
    failures.delete(term);
    // ALL is every course on the books, not another term's worth.
    if (!all) {
      stats.sections += sections.length;
      stats.courses += courses.length;
      await report({ stats });
    }
  };

  try {
    for (const term of wanted) {
      try {
        await fetchOne(term);
      } catch (error) {
        // A signed-out session sinks everything; one bad term sinks only itself.
        if (error instanceof SignedOut || error instanceof Stopped) throw error;
        failures.set(term, error.message ?? String(error));
      }
    }
  } finally {
    // Close the sweep even when signed out partway, so it is not left dangling
    // and claims nothing it did not fetch.
    await engine("/v1/sync/catalog", { sweep, done: true, failed: failed() });
  }

  if (failures.size) throw new Error(`could not fetch ${failed().join("; ")}`);
  return stats;
}

// ---- directory photos ----------------------------------------------------

/**
 * One student photo, fetched signed in. The directory lists it as a relative
 * campus-portal link that needs the session, so this is the courier's job too.
 * Returns the image base64-encoded, "miss" when the portal has no photo for
 * them, or null when the request itself failed and is worth another try later.
 */
async function fetchPhoto(url) {
  let response;
  try {
    response = await fetch(DIRECTORY + url, { credentials: "include", redirect: "manual" });
  } catch {
    return null; // network blip; leave them for the next run
  }
  if (response.type === "opaqueredirect" || response.redirected) throw new SignedOut();
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok || !contentType.startsWith("image/")) return "miss";
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length) return "miss";
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return { contentType, base64: btoa(binary) };
}

export async function syncPhotos(report) {
  let plan = await engine("/v1/sync/start", { kind: "photos", limit: 500 });
  const { sweep } = plan;
  const stats = { new: 0, unchanged: 0, "without one": 0 };
  let done = 0;

  while (plan.ids?.length) {
    const rows = [];
    const missed = [];
    const { remaining } = plan;
    await pool(plan.ids.slice(0, BATCH), async ({ id, url }) => {
      const photo = await fetchPhoto(url);
      if (photo === "miss") missed.push(String(id));
      else if (photo) rows.push({ id: String(id), ...photo });
      const got = rows.length + missed.length;
      await report({ done: done + got, left: remaining - got });
    });

    // Every id that resolved — a photo or a confirmed miss — is recorded, so
    // the next plan moves past it. Only an all-blip batch makes no progress.
    if (!rows.length && !missed.length) break;
    plan = await engine("/v1/sync/photos", { sweep, rows, missed });
    done += rows.length + missed.length;
    stats.new += plan.stored;
    stats.unchanged += plan.unchanged;
    stats["without one"] += missed.length;
    await report({ stats });
    if (plan.done) break;
  }
  return stats;
}

// ---- directory details ---------------------------------------------------

/**
 * What one person's own directory page adds to their search row: the reunion
 * class and the campus mailbox. The page carries a good deal more (a home
 * address, advisors, a schedule) and none of it is read.
 *
 * Returns the two fields, "miss" when the directory has no page for that id
 * (it answers 400), or null when the request failed in a way worth retrying.
 */
async function fetchDetails(id) {
  let response;
  try {
    response = await fetch(`${DIRECTORY}/CedarInfo/Info/Json?id=${encodeURIComponent(id)}`, {
      credentials: "include",
      redirect: "manual",
      headers: { "x-requested-with": "XMLHttpRequest", accept: "*/*" },
    });
  } catch {
    return null; // network blip; leave them for the next run
  }
  if (response.type === "opaqueredirect" || response.redirected) throw new SignedOut();
  if (response.status === 401) throw new SignedOut();
  if (response.status >= 500) return null;
  if (!response.ok) return "miss";
  const person = (await response.json().catch(() => null))?.person;
  if (!person || typeof person !== "object") return "miss";
  return { reunionClass: person.reunionclass, poBox: person.box };
}

export async function syncDetails(report) {
  let plan = await engine("/v1/sync/start", { kind: "details", limit: 500 });
  const { sweep } = plan;
  const stats = { checked: 0, changed: 0 };
  let done = 0;
  // Ids that failed this run. The plan keeps offering them first, since nothing
  // was recorded, so they are stepped over here rather than asked forty times.
  const failed = new Set();

  while (plan.ids?.length) {
    const slice = plan.ids.filter((id) => !failed.has(String(id))).slice(0, BATCH);
    if (!slice.length) break;
    const rows = [];
    const missed = [];
    const { remaining } = plan;
    await pool(slice, async (id) => {
      const details = await fetchDetails(id);
      if (details === "miss") missed.push(String(id));
      else if (details) rows.push({ id: String(id), ...details });
      else failed.add(String(id));
      const got = rows.length + missed.length;
      await report({ done: done + got, left: remaining - got });
    });

    // Nobody in the batch answered at all: the network, not the people.
    if (!rows.length && !missed.length) break;
    // A whole batch of refusals is more likely a session that died quietly
    // than forty people without a page, and posting it would shelve all of
    // them until the staleness window came back around.
    if (!rows.length && !(await selfServiceReady())) throw new SignedOut();
    plan = await engine("/v1/sync/details", { sweep, rows, missed });
    done += rows.length + missed.length;
    stats.checked = done;
    stats.changed += plan.changed;
    await report({ stats });
    if (plan.done) break;
  }
  return stats;
}
