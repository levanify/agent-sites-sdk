/**
 * The trip's data. Every successful load is also kept in localStorage, so with no signal the page
 * shows the last copy and says how old it is. Changes need a connection: nothing is queued.
 */
import { collection, me } from "/_sites/client.js";

const NAMES = ["days", "stops", "packing", "costs", "phrases", "weather", "rates"];
const CACHE = "trip-v1";
const EVERY_MS = 30_000;

export const trip = {
  ...Object.fromEntries([...NAMES, "bookings"].map((name) => [name, []])),
  person: { signedIn: false, name: null, role: null },
  /** When this copy was loaded. Null when there has never been one. */
  loadedAt: null,
  online: false,
  /** Set when the server answered but this person may not read the trip. */
  refused: false,
};
export const canEdit = () => trip.person.role === "owner" || trip.person.role === "editor";

async function all(name) {
  const documents = [];
  let cursor;
  do {
    const page = await collection(name).list({ limit: 200, ...(cursor && { cursor }) });
    documents.push(...page.documents);
    cursor = page.nextCursor;
  } while (cursor);
  return documents.map(({ id, rev, data }) => ({ id, rev, ...data }));
}

let changed = () => {};
/** What the page last drew, so a refresh that brings nothing new does not disturb it. */
let drawn = "";
function show() {
  const now = JSON.stringify({ ...trip, loadedAt: trip.loadedAt && trip.online ? true : trip.loadedAt });
  if (now === drawn) return;
  drawn = now;
  changed();
}
let loading = null;
/** Counts writes, so a load that began before one cannot put the old value back. */
let writes = 0;

export function refresh() {
  loading ??= load().finally(() => {
    loading = null;
  });
  return loading;
}

async function load() {
  const before = writes;
  try {
    const person = await me();
    const member = person.role !== null;
    const editor = person.role === "owner" || person.role === "editor";
    const names = member ? [...NAMES, ...(editor ? ["bookings"] : [])] : ["phrases", "weather", "rates"];
    const loaded = await Promise.all(names.map(all));
    if (before !== writes) return void setTimeout(refresh);
    // Start from empty, so bookings leave this device when someone stops being an editor.
    for (const name of [...NAMES, "bookings"]) trip[name] = [];
    names.forEach((name, i) => {
      trip[name] = loaded[i];
    });
    Object.assign(trip, { person, refused: !member, online: true, loadedAt: Date.now() });
    remember();
  } catch (error) {
    console.warn("Could not load the trip", error);
    trip.online = false;
  }
  show();
}

function remember() {
  try {
    localStorage.setItem(CACHE, JSON.stringify(trip));
  } catch {
    // Storage is full or switched off. The page still works while it has a connection.
  }
}

export function start(onChange) {
  changed = onChange;
  try {
    Object.assign(trip, JSON.parse(localStorage.getItem(CACHE)) ?? {}, { online: true });
  } catch {
    localStorage.removeItem(CACHE);
  }
  if (trip.loadedAt) show();
  refresh();
  setInterval(() => document.visibilityState === "visible" && refresh(), EVERY_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refresh();
  });
  window.addEventListener("online", refresh);
  window.addEventListener("offline", () => {
    trip.online = false;
    show();
  });
}

/** Runs one change on the server, then shows it. Throws an Error whose message can be shown. */
async function change(name, work, apply) {
  try {
    const document = await work(collection(name));
    writes++;
    trip[name] = apply(trip[name], document && { id: document.id, rev: document.rev, ...document.data });
    remember();
    show();
  } catch (error) {
    if (error.code === "conflict") {
      await refresh();
      throw new Error("Someone else changed this first. You are now looking at their version.");
    }
    if (error.code === "offline")
      throw new Error("No connection, so this was not saved. Try again when you have signal.");
    throw error;
  }
}

export const add = (name, data) =>
  change(name, (c) => c.create(data), (list, made) => [...list, made]);

export const update = (name, item, data) =>
  change(
    name,
    (c) => c.update(item.id, data, { rev: item.rev }),
    (list, made) => list.map((old) => (old.id === item.id ? made : old)),
  );

export const remove = (name, item) =>
  change(
    name,
    (c) => c.remove(item.id, { rev: item.rev }),
    (list) => list.filter((old) => old.id !== item.id),
  );
