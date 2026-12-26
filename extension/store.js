/**
 * Booklists, read from inside a campus store tab: the endpoint wants an AWS WAF
 * token that only the store's own page carries.
 */

import { BATCH, engine, settings, sleep } from "./engine.js";

const STORE_PAGE = "https://store.cedarville.edu/textbook/index/search";

/** Runs in the page. The terms the store is selling for, or none on a challenge page. */
export function termsInPage() {
  return [...document.querySelectorAll("#term option")].flatMap(
    (option) => /^\d{4}(?:FA|SP|SU)/.exec(option.textContent.trim()) ?? [],
  );
}

/**
 * Runs in the page, three requests at a time and without timers, which Chrome
 * slows to one a second in a background tab. `failed` is students the store
 * errors on; `challenged` means the token died and the page needs a reload.
 */
export async function harvestInPage(ids) {
  const grab = (block, label) =>
    block.match(new RegExp(`${label}:\\s*([^<]*?)\\s*</span>`, "i"))?.[1].trim() ?? null;
  const parse = (html) =>
    html
      .split("book-container")
      .slice(1)
      .map((block) => ({
        title: block.match(/book-title">\s*([^<]*?)\s*<\/div>/i)?.[1].trim() ?? null,
        department: grab(block, "Department"),
        course: grab(block, "Course"),
        section: grab(block, "Section"),
        isbn: grab(block, "ISBN-13"),
        edition: grab(block, "Edition"),
        status: grab(block, "Status"),
      }));

  const rows = [];
  const failed = [];
  let challenged = false;
  const queue = [...ids];
  const worker = async () => {
    while (queue.length && !challenged) {
      const id = String(queue.shift());
      try {
        const response = await fetch(`/textbook/index/books?student_id=${id}&_=${Date.now()}`, {
          headers: { "x-requested-with": "XMLHttpRequest" },
        });
        const html = await response.text();
        if (html.includes("book-list-container")) rows.push({ id, books: parse(html) });
        else if (response.status >= 500) failed.push(id);
        else challenged = true;
      } catch {
        failed.push(id);
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return { rows, failed, challenged };
}

async function inPage(tabId, func, ...args) {
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func,
    args,
  });
  return frame?.result;
}

async function loaded(tabId) {
  for (let i = 0; i < 60; i++) {
    if ((await chrome.tabs.get(tabId)).status === "complete") return;
    await sleep(500);
  }
  throw new Error("the campus store did not load");
}

/** The store's terms, reloading until its challenge has cleared. */
async function clearChallenge(tabId, report) {
  for (let attempt = 1; attempt <= 6; attempt++) {
    await loaded(tabId);
    const terms = await inPage(tabId, termsInPage);
    if (terms?.length) return terms;
    await report({ note: `waiting for the store's challenge · ${attempt}/6` });
    await sleep(2000);
    await chrome.tabs.reload(tabId);
    await sleep(500);
  }
  throw new Error("the campus store would not clear its challenge");
}

/** A booklist never says its term, so it is filed under the one the store is selling for. */
export function chooseTerm(selling, wanted) {
  if (wanted && !selling.includes(wanted)) {
    throw new Error(`the store is selling for ${selling.join(" and ")}, not ${wanted}`);
  }
  if (!wanted && selling.length > 1) {
    throw new Error(`the store lists ${selling.join(" and ")}; name one under settings`);
  }
  return wanted || selling[0];
}

async function harvest(tabId, report) {
  const term = chooseTerm(await clearChallenge(tabId, report), (await settings()).term.trim());
  // The engine skips anyone fetched in the last day, so a run cut short picks up where it was.
  let plan = await engine("/v1/sync/start", { kind: "booklists", term, refresh: true, limit: 500 });
  const { sweep } = plan;
  const skip = new Set();
  const stats = { "with books": 0, changed: 0, "wrong term": 0, failed: 0 };
  let collected = 0;
  let stalls = 0;
  await report({ note: term, done: 0, left: plan.remaining });

  while (true) {
    const ids = plan.ids.filter((id) => !skip.has(String(id))).slice(0, BATCH);
    if (!ids.length) break;
    const { rows, failed, challenged } = await inPage(tabId, harvestInPage, ids);
    for (const id of failed) skip.add(id);
    stats.failed = skip.size;

    if (rows.length) {
      stalls = 0;
      plan = await engine("/v1/sync/booklists", { sweep, term, refresh: true, rows });
      collected += rows.length;
      stats["with books"] += plan.withBooks;
      stats.changed += plan.changed;
      stats["wrong term"] = plan.refused;
      await report({ note: term, done: collected, left: plan.remaining, stats });
    } else if (!challenged) {
      throw new Error("the campus store is answering with errors; try again later");
    } else if (++stalls > 3) {
      throw new Error("the campus store keeps challenging; try again later");
    }
    if (challenged) {
      await chrome.tabs.reload(tabId);
      await sleep(500);
      await clearChallenge(tabId, report);
    }
  }

  return stats;
}

export async function syncBooklists(report) {
  const tab = await chrome.tabs.create({ url: STORE_PAGE, active: false });
  try {
    return await harvest(tab.id, report);
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}
