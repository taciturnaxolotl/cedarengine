/** Pick what to update, press the button, watch it go. Closing this does not stop a run. */

import { settings } from "./engine.js";

const STEPS = {
  directory: "Directory",
  catalog: "Course catalog",
  booklists: "Booklists",
  photos: "Photos",
  details: "Mailboxes and classes",
};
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
    const note = document.createElement("small");
    row.append(box, label, when, note);
    el("steps").append(row);
    return [step, { row, box, when, note }];
  }),
);
const chosen = () => Object.keys(rows).filter((step) => rows[step].box.checked);

async function render() {
  const { run = {}, results = {} } = await chrome.storage.local.get(["run", "results"]);
  // Chrome can kill the worker mid-run, which leaves the record saying it is still going.
  const running = Boolean(run.running) && (await send("running"));

  for (const [step, { row, box, when, note }] of Object.entries(rows)) {
    const live = running && run.step === step;
    const count = run.done != null && `${run.done} done, ${run.left} left`;
    row.classList.toggle("live", live);
    box.disabled = running;
    when.textContent = results[step] ? day(results[step].at) : "never";
    note.textContent = live
      ? [run.note, count].filter(Boolean).join(" · ")
      : (results[step]?.text ?? "");
  }

  const total = (run.done ?? 0) + (run.left ?? 0);
  el("bar").hidden = !running || !total;
  el("bar").firstElementChild.style.width = `${total ? (100 * run.done) / total : 0}%`;
  el("update").hidden = running;
  el("update").disabled = !chosen().length;
  el("stop").hidden = !running;
  if (running && !run.step) showErrors([run.note ?? "checking sign-ins"]);
  else if (run.running && !running) showErrors(["the last run was cut short; update to carry on"]);
  else showErrors(run.errors);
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
