/** Talking to the engine, and the one record of how the current run is going. */

import { oauthBearer } from "./oauth.js";

export const DEFAULT_ENGINE = "https://cedarengine.dunkirk.sh";

/** How many people or queries to fetch between posts. */
export const BATCH = 40;
/** Between requests to Self-Service: the registrar, not a load test. */
export const DELAY_MS = 150;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const settings = async () => ({
  engine: DEFAULT_ENGINE,
  token: "",
  term: "",
  ...(await chrome.storage.local.get(["engine", "token", "term"])),
});

/** What the page draws. Merged, so a step only says what changed. */
export async function report(patch) {
  const { run } = await chrome.storage.local.get("run");
  await chrome.storage.local.set({ run: { ...run, ...patch } });
}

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
