/** Pick what to update, press the button, watch it go. Closing this does not stop a run. */

import { settings } from "./engine.js";
import { duration, runLeft, stepLeft } from "./estimate.js";

const STEPS = {
  directory: "Directory",
  catalog: "Course catalog",
  booklists: "Booklists",
  photos: "Photos",
  details: "Mailboxes and classes",
};
const UNITS = { directory: "searches", booklists: "students", photos: "photos", details: "people" };
const el = (id) => document.getElementById(id);

const send = async (type, rest) => {
  const reply = await chrome.runtime.sendMessage({ type, ...rest });
  if (!reply?.ok) throw new Error(reply?.error ?? "no answer");
  return reply.result;
};

const day = (at) =>
  new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

function showErrors(errors = []) {
  el("errors").hidden = !errors.length;
  el("errors").textContent = errors.join("\n");
}

const rows = Object.fromEntries(
  Object.entries(STEPS).map(([step, name]) => {
    const row = document.createElement("label");
    row.className = "step";
    const box = Object.assign(document.createElement("input"), { type: "checkbox" });
    const label = Object.assign(document.createElement("span"), { textContent: name });
    const when = document.createElement("time");
    const bar = Object.assign(document.createElement("div"), { className: "bar", hidden: true });
    bar.append(document.createElement("i"));
    const note = document.createElement("small");
    row.append(box, label, when, bar, note);
    el("steps").append(row);
    return [step, { row, box, when, bar, note }];
  }),
);
const chosen = () => Object.keys(rows).filter((step) => rows[step].box.checked);

const count = (n) => n.toLocaleString();
const listed = (parts) => parts.filter(Boolean).join(" · ");
const tallied = (stats = {}) =>
  listed(Object.entries(stats).map(([name, n]) => n > 0 && `${count(n)} ${name}`));

function pace(live, now) {
  const done = (live.done ?? 0) - (live.base ?? 0);
  return done >= 40 && `${((1000 * done) / (now - live.startedAt)).toFixed(1)}/s`;
}

/** The right-hand side of a step, and the line under it. */
function describe(step, run, last, now) {
  const live = run?.live[step];
  if (live && !live.ended) {
    const left = stepLeft(live, last, now);
    const progress =
      live.done != null &&
      `${count(live.done)} of ${step === "directory" ? "about " : ""}${count(live.done + live.left)} ${UNITS[step]}`;
    return [
      listed([pace(live, now), left == null ? "estimating" : `${duration(left)} left`]),
      listed([live.note, progress, tallied(live.stats)]),
    ];
  }
  if (run?.steps.includes(step) && !live) {
    return ["waiting", last?.ms ? `took ${duration(last.ms)} last time` : ""];
  }
  if (!last) return ["never", ""];
  return [listed([day(last.at), last.ms && `took ${duration(last.ms)}`]), tallied(last.stats)];
}

function summarize(run, results, now) {
  const { ms, unknown } = runLeft(run, results, now);
  const names = unknown.map((step) => STEPS[step].toLowerCase()).join(", ");
  el("left").textContent = ms ? `about ${duration(ms)} left` : "working out how long";
  const until = new Date(now + ms).toLocaleTimeString(undefined, { timeStyle: "short" });
  el("elapsed").textContent = listed([
    run.note,
    `${duration(now - run.startedAt)} so far`,
    ms && !unknown.length && `done around ${until}`,
    names && `not counting ${names}, not timed yet`,
  ]);
}

async function render() {
  const { run = {}, results = {} } = await chrome.storage.local.get(["run", "results"]);
  // Chrome can kill the worker mid-run, which leaves the record saying it is still going.
  const running = Boolean(run.running) && (await send("running"));
  const now = Date.now();

  for (const [step, { row, box, when, bar, note }] of Object.entries(rows)) {
    const live = running && run.live[step];
    const total = live ? (live.done ?? 0) + (live.left ?? 0) : 0;
    row.classList.toggle("live", Boolean(live) && !live.ended);
    box.disabled = running;
    [when.textContent, note.textContent] = describe(step, running ? run : null, results[step], now);
    bar.hidden = !total || live.ended;
    bar.firstElementChild.style.width = `${total ? (100 * live.done) / total : 0}%`;
  }

  el("summary").hidden = !running;
  if (running) summarize(run, results, now);
  el("update").hidden = running;
  el("update").disabled = !chosen().length;
  el("stop").hidden = !running;
  const cutShort = run.running && !running;
  showErrors(cutShort ? ["the last run was cut short; update to carry on"] : run.errors);
}

async function showAccount() {
  const { signedIn, me } = await send("account");
  const { token } = await settings();
  el("signin").textContent = signedIn ? "Sign out" : "Sign in with indiko";
  el("account").textContent = signedIn
    ? `settings · signed in${me ? ` as ${me}` : ""}`
    : `settings · ${token ? "using a token" : "not signed in"}`;
  el("settings").open ||= !signedIn && !token;
  return signedIn;
}

/** The engine's host is whatever was typed, so permission is asked for when it is first used. */
async function allow(...urls) {
  const origins = urls.map((url) => `${new URL(url).origin}/*`);
  if (!(await chrome.permissions.request({ origins }))) {
    throw new Error(`nothing can be sent without permission for ${origins.join(" and ")}`);
  }
}

const attempt = (action) => () => action().catch((error) => showErrors([error.message]));

el("update").onclick = attempt(async () => {
  await allow((await settings()).engine);
  await send("update", { steps: chosen() });
  await render();
});

el("stop").onclick = attempt(() => send("stop"));

el("signin").onclick = attempt(async () => {
  if (await showAccount()) await send("signOut");
  else {
    const { engine } = await settings();
    const metadata = await fetch(
      `${engine.replace(/\/$/, "")}/.well-known/oauth-protected-resource`,
    ).then((response) => response.json());
    await allow(engine, metadata.authorization_servers[0]);
    await send("signIn");
  }
  await showAccount();
});

for (const [field, value] of Object.entries(await settings())) {
  el(field).value = value;
  el(field).onchange = async () => {
    const typed = el(field).value.trim();
    // An emptied box goes back to the default rather than being saved as blank.
    if (typed) await chrome.storage.local.set({ [field]: typed });
    else await chrome.storage.local.remove(field);
    await showAccount();
  };
}

const { steps = Object.keys(STEPS) } = await chrome.storage.local.get("steps");
for (const [step, { box }] of Object.entries(rows)) {
  box.checked = steps.includes(step);
  box.onchange = async () => {
    await chrome.storage.local.set({ steps: chosen() });
    await render();
  };
}

chrome.storage.onChanged.addListener((changes) => {
  if (changes.run || changes.results) void render();
});
await render();
await showAccount();
// So the clock and the estimates move between reports.
setInterval(render, 1000);
