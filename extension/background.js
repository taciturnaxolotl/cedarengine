/**
 * The courier.
 *
 * The directory, the catalog and the campus store each want a real, signed-in
 * browser, which the engine is not. So this fetches what the engine asks for
 * and posts back what came out. It only runs when told to, and every decision
 * about what is missing or stale stays on the engine.
 */

import { engine, report, Stopped, setStopping, settings } from "./engine.js";
import { oauthState, signIn, signOut } from "./oauth.js";
import {
  ensureSelfService,
  SignedOut,
  syncCatalog,
  syncDetails,
  syncDirectory,
  syncPhotos,
} from "./self-service.js";
import { syncBooklists } from "./store.js";

/** In order: booklists are checked against the catalog, and the rest need the directory. */
const STEPS = {
  directory: syncDirectory,
  catalog: syncCatalog,
  booklists: syncBooklists,
  photos: syncPhotos,
  details: syncDetails,
};

let running = false;

async function update(wanted) {
  const steps = Object.keys(STEPS).filter((step) => wanted.includes(step));
  const { results = {} } = await chrome.storage.local.get("results");
  const errors = [];
  const quiet = { step: null, note: null, done: null, left: null };
  await report({ ...quiet, running: true, errors });

  try {
    // Cheap, and fails here rather than an hour in if the sign-in is no good.
    await engine("/v1/sync/manifest");
    if (steps.some((step) => step !== "booklists") && !(await ensureSelfService())) {
      throw new SignedOut();
    }
    for (const step of steps) {
      await report({ ...quiet, step });
      try {
        results[step] = { at: Date.now(), text: await STEPS[step]() };
        await chrome.storage.local.set({ results });
      } catch (error) {
        if (error instanceof Stopped || error instanceof SignedOut) throw error;
        errors.push(`${step}: ${error.message ?? error}`);
      }
    }
  } catch (error) {
    if (error instanceof SignedOut) {
      await chrome.tabs.create({ url: error.page, active: true });
      errors.push("sign in to Self-Service, then update again");
    } else if (!(error instanceof Stopped)) errors.push(String(error.message ?? error));
  } finally {
    await report({ ...quiet, running: false, errors });
  }
}

const handlers = {
  update: ({ steps }) => {
    if (running) return;
    running = true;
    setStopping(false);
    void update(steps).finally(() => {
      running = false;
    });
  },
  stop: () => {
    setStopping(true);
    return report({ note: "stopping after this batch" });
  },
  running: () => running,
  signIn: async () => signIn((await settings()).engine),
  signOut: () => signOut(),
  account: () => oauthState(),
};

/** The toolbar icon opens the page in a tab, or returns to the one already open. */
chrome.action.onClicked.addListener(async () => {
  const [open] = await chrome.runtime.getContexts({ contextTypes: ["TAB"] });
  if (!open) return chrome.tabs.create({ url: "sync.html" });
  await chrome.tabs.update(open.tabId, { active: true });
  await chrome.windows.update(open.windowId, { focused: true });
});

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  const handler = handlers[message.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(message))
    .then(
      (result) => respond({ ok: true, result }),
      (error) => respond({ ok: false, error: String(error.message ?? error) }),
    );
  return true; // the response is async
});
