import { bookingsView } from "./bookings.js";
import { savedAt } from "./dates.js";
import { moneyView } from "./money.js";
import { packingView } from "./packing.js";
import { phrasesView } from "./phrases.js";
import { citiesNow, currentDay, onPlanChange, planView, stationBoard, tripLine } from "./plan.js";
import { canEdit, start, trip } from "./store.js";
import { h } from "./ui.js";

const TABS = {
  plan: ["Plan", planView],
  bookings: ["Bookings", bookingsView],
  packing: ["Packing", packingView],
  money: ["Money", moneyView],
  phrases: ["Phrases", phrasesView],
};
const $ = (id) => document.getElementById(id);

const visibleTabs = () => {
  if (trip.refused) return ["phrases"];
  return Object.keys(TABS).filter((key) => key !== "bookings" || canEdit());
};
const currentTab = () => {
  const wanted = location.hash.slice(1);
  return visibleTabs().includes(wanted) ? wanted : visibleTabs()[0];
};

function statusText() {
  if (trip.online) return trip.loadedAt ? "" : "Loading";
  if (!trip.loadedAt) return "No connection";
  return `No signal. This copy is from ${savedAt(trip.loadedAt)}.`;
}

function refusal() {
  return h(
    "div",
    { class: "notice" },
    h("p", {}, "The plan is only for the people on this trip."),
    trip.person.signedIn
      ? h("p", {}, "Ask whoever sent you the link to add you.")
      : h("a", { class: "button primary", href: "/_sites/signin?return=/" }, "Sign in"),
  );
}

/** Draws everything from `trip`. Focus is put back on the control with the same data-key. */
function draw() {
  const status = $("status");
  if (status.textContent !== statusText()) status.textContent = statusText();
  document.body.classList.toggle("offline", !trip.online && trip.loadedAt !== null);
  if (!trip.loadedAt) {
    if (!trip.online)
      $("view").replaceChildren(
        h("p", { class: "empty" }, "The trip could not be loaded, and there is no saved copy on this device yet. It will appear when you have signal."),
      );
    return;
  }
  const focused = document.activeElement?.dataset?.key;
  const tab = currentTab();
  document.body.dataset.tab = tab;
  document.body.dataset.city = currentDay()?.city ?? "beijing";

  $("tabs").replaceChildren(
    ...visibleTabs().map((key) =>
      h("a", { href: `#${key}`, "data-key": `tab-${key}`, "aria-current": key === tab ? "page" : null }, TABS[key][0]),
    ),
  );
  $("side").replaceChildren(
    ...(trip.refused ? [refusal()] : [stationBoard(), trip.days.length > 0 && tripLine()].filter(Boolean)),
    citiesNow(),
  );
  $("view").replaceChildren(TABS[tab][1]());
  if (focused) document.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}

onPlanChange(draw);
window.addEventListener("hashchange", () => {
  draw();
  window.scrollTo(0, 0);
});
start(draw);
