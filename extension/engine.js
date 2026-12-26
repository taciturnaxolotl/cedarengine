/** Talking to the engine, and the one record of how the current run is going. */

import { oauthBearer } from "./oauth.js";

export const DEFAULT_ENGINE = "https://cedarengine.dunkirk.sh";

/** How many people or queries to fetch between posts. */
export const BATCH = 40;
/** Requests in flight at once. Twice this gains Self-Service little and slows every answer. */
const WORKERS = 4;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const settings = async () => ({
  engine: DEFAULT_ENGINE,
  token: "",
  term: "",
  ...(await chrome.storage.local.get(["engine", "token", "term"])),
});

/** Do `work` for every item, a few at once. A throw stops the rest from starting. */
export async function pool(items, work) {
  const queue = [...items];
  const worker = async () => {
    while (queue.length) await work(queue.shift());
  };
  try {
    await Promise.all(Array.from({ length: WORKERS }, worker));
  } finally {
    queue.length = 0;
  }
}

/** The run the page draws: held here, since two steps report at once, and stored on each change. */
let run = {};

export function report(patch) {
  run = { ...run, ...patch };
  return chrome.storage.local.set({ run });
}

/** One step's own line: what it is on, `done` and `left`, and the `stats` it has gathered. */
export const reporterFor = (step) => (patch) =>
  report({ live: { ...run.live, [step]: { ...run.live[step], ...patch } } });

/** Raised at the next post after Stop, once what was fetched has been filed. */
export class Stopped extends Error {}

let stopping = false;
export const setStopping = (value) => {
  stopping = value;
};

/** An indiko sign-in wins over a pasted token, and a 401 on one gets a single forced refresh. */
export async function engine(path, body) {
  const { engine: base, token } = await settings();
  const send = (bearer) =>
    fetch(base.replace(/\/$/, "") + path, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  const signedIn = await oauthBearer();
  let response = await send(signedIn ?? token);
  if (response.status === 401 && signedIn) {
    const renewed = await oauthBearer({ force: true });
    if (renewed) response = await send(renewed);
  }
  if (response.status === 401) throw new Error("the engine rejected the sign-in; sign in again");
  if (response.status === 403) throw new Error("this sign-in's role cannot sync");
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  const answer = await response.json();
  if (stopping) throw new Stopped();
  return answer;
}
