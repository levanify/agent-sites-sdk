import { CITIES } from "./cities.js";
import { dayOfMonth, longDate, shortDate, today, weekday } from "./dates.js";
import { add, canEdit, remove, trip, update } from "./store.js";
import { attempt, byOrder, h, openForm, showCard } from "./ui.js";
import { forecast, weatherNow } from "./weather.js";

let chosen = null;
let opened = null;
let redraw = () => {};
export const onPlanChange = (callback) => {
  redraw = callback;
};

const days = () => [...trip.days].sort((a, b) => a.date.localeCompare(b.date));
/** The day picked by hand, else today during the trip, else the first day. */
export function currentDay() {
  const list = days();
  const find = (date) => list.find((day) => day.date === date);
  return find(chosen) ?? find(today()) ?? list[0];
}
function go(date) {
  chosen = date;
  opened = null;
  if (document.body.dataset.tab === "plan") redraw();
  else location.hash = "plan";
}

/** A railway platform sign: this stop in the middle, the neighbours on the band below. */
export function stationBoard() {
  const day = currentDay();
  if (!day) return null;
  const list = days();
  const i = list.indexOf(day);
  const city = CITIES[day.city];
  const neighbour = (other, direction) =>
    other
      ? h(
          "button",
          { class: `way ${direction}`, "data-key": direction, onclick: () => go(other.date) },
          h("span", { class: "way-date" }, shortDate(other.date)),
          h("span", { class: "way-city", lang: "zh-CN" }, CITIES[other.city].zh),
        )
      : h("span", { class: `way ${direction}` });
  const weather = forecast(day.city, day.date);
  return h(
    "section",
    { class: "board", ariaLabel: `Day ${i + 1}, ${city.name}` },
    h("p", { class: "board-zh", lang: "zh-CN" }, city.zh),
    h("p", { class: "board-pinyin", lang: "zh-Latn" }, city.pinyin),
    h("div", { class: "band" }, neighbour(list[i - 1], "back"), h("span", { class: "band-day" }, `Day ${i + 1}`), neighbour(list[i + 1], "on")),
    h("p", { class: "board-date" }, longDate(day.date), weather && h("span", {}, weather)),
  );
}

/** The whole trip as one line, a station per day. */
export function tripLine() {
  const day = currentDay();
  const now = today();
  return h(
    "div",
    { class: "line", role: "group", ariaLabel: "Days" },
    days().map((item, i) =>
      h(
        "button",
        {
          class: `station ${item.date < now ? "past" : ""}`,
          "data-city": item.city,
          "data-key": `day-${item.date}`,
          "aria-current": item === day ? "date" : null,
          ariaLabel: `Day ${i + 1}, ${longDate(item.date)}, ${CITIES[item.city].name}`,
          onclick: () => go(item.date),
        },
        h("span", { class: "station-week" }, weekday(item.date).slice(0, 2)),
        h("span", { class: "station-dot" }),
        h("span", { class: "station-date" }, dayOfMonth(item.date)),
      ),
    ),
  );
}

export function citiesNow() {
  const rows = Object.entries(CITIES).map(([key, city]) => [city, weatherNow(key), key]);
  return h(
    "section",
    { class: "now" },
    h("h2", {}, "Weather now"),
    rows.some(([, weather]) => weather)
      ? h(
          "ul",
          {},
          rows.map(([city, weather, key]) =>
            h(
              "li",
              { "data-city": key },
              h("span", { class: "now-city" }, city.name),
              h("span", { class: "now-temperature" }, weather?.temperature ?? "–"),
              h("span", { class: "now-words" }, weather?.words ?? "No reading"),
            ),
          ),
        )
      : h("p", { class: "hint" }, "Comes in after the site is published, then every six hours."),
  );
}

const stopsOn = (date) => trip.stops.filter((stop) => stop.date === date).sort(byOrder);

/** A place in the day for a stop: after everything that starts no later, or last without a time. */
function orderFor(date, time, self) {
  const list = stopsOn(date).filter((stop) => stop.id !== self?.id);
  const after = time ? list.findIndex((stop) => stop.time && stop.time > time) : -1;
  if (after === -1) return (list.at(-1)?.order ?? 0) + 1;
  return after === 0 ? list[0].order - 1 : (list[after - 1].order + list[after].order) / 2;
}

function move(stop, step) {
  const list = stopsOn(stop.date).filter((other) => other.id !== stop.id);
  const target = stopsOn(stop.date).findIndex((other) => other.id === stop.id) + step;
  const [before, after] = [list[target - 1], list[target]];
  const order = !before ? after.order - 1 : !after ? before.order + 1 : (before.order + after.order) / 2;
  return attempt(() => update("stops", stop, { order }));
}

function editStop(stop, date) {
  openForm({
    title: stop ? "Edit stop" : "Add a stop",
    values: stop ?? { date },
    fields: [
      { name: "title", label: "What", required: true, maxLength: 120 },
      { name: "time", label: "Time", type: "time" },
      { name: "date", label: "Day", options: days().map((day) => [day.date, `${shortDate(day.date)}, ${day.title}`]) },
      { name: "zh", label: "Name in Chinese", maxLength: 80, lang: "zh-CN", hint: "Shown large, to hold up to a driver." },
      { name: "address", label: "Address in Chinese", maxLength: 200, lang: "zh-CN" },
      { name: "note", label: "Note", type: "textarea", maxLength: 1000 },
    ],
    save: async (values) => {
      const moved = !stop || stop.date !== values.date || (stop.time ?? "") !== values.time;
      const data = moved ? { ...values, order: orderFor(values.date, values.time, stop) } : values;
      if (stop) await update("stops", stop, data);
      else await add("stops", { ...data, done: false });
      if (values.date !== currentDay().date) go(values.date);
    },
    remove: stop && (() => remove("stops", stop)),
  });
}

function editDay(day) {
  openForm({
    title: shortDate(day.date),
    values: day,
    fields: [
      { name: "title", label: "Plan for the day", required: true, maxLength: 80 },
      { name: "city", label: "City", options: Object.entries(CITIES).map(([key, city]) => [key, city.name]) },
    ],
    save: (values) => update("days", day, values),
  });
}

function stopRow(stop, i, list) {
  const isOpen = opened === stop.id;
  const edit = canEdit();
  const mapQuery = [stop.zh, stop.address].filter(Boolean).join(" ");
  const button = (key, label, onclick, extra = {}) =>
    h("button", { class: "button", "data-key": `${key}-${stop.id}`, onclick, ...extra }, label);
  return h(
    "li",
    { class: `stop ${stop.done ? "done" : ""}` },
    h(
      "label",
      { class: "tick" },
      h("input", {
        type: "checkbox",
        checked: stop.done,
        disabled: !edit,
        ariaLabel: `Done: ${stop.title}`,
        "data-key": `done-${stop.id}`,
        onchange: (event) => {
          const input = event.currentTarget;
          attempt(async () => {
            try {
              await update("stops", stop, { done: input.checked });
            } catch (error) {
              input.checked = stop.done;
              throw error;
            }
          });
        },
      }),
    ),
    h(
      "div",
      { class: "stop-body" },
      h(
        "button",
        {
          class: "stop-head",
          "aria-expanded": String(isOpen),
          "data-key": `open-${stop.id}`,
          onclick: () => {
            opened = isOpen ? null : stop.id;
            redraw();
          },
        },
        h("span", { class: "stop-time" }, stop.time || "Any time"),
        h("span", { class: "stop-title" }, stop.title),
        stop.zh && h("span", { class: "stop-zh", lang: "zh-CN" }, stop.zh),
      ),
      isOpen &&
        h(
          "div",
          { class: "stop-more" },
          stop.note && h("p", {}, stop.note),
          h(
            "div",
            { class: "actions" },
            stop.zh &&
              button("show", "Show in Chinese", () =>
                showCard({ zh: stop.zh, address: stop.address, en: stop.title }),
              ),
            mapQuery &&
              h(
                "a",
                {
                  class: "button",
                  href: `https://uri.amap.com/search?keyword=${encodeURIComponent(mapQuery)}`,
                  target: "_blank",
                  rel: "noopener",
                },
                "Find on Amap",
              ),
            edit && button("edit", "Edit", () => editStop(stop)),
            edit && i > 0 && button("up", "Move up", () => move(stop, -1)),
            edit && i < list.length - 1 && button("down", "Move down", () => move(stop, 1)),
          ),
        ),
    ),
  );
}

export function planView() {
  const day = currentDay();
  if (!day) return h("p", { class: "empty" }, "No days yet. Ask your agent to add them to the “days” collection.");
  const list = stopsOn(day.date);
  return h(
    "div",
    {},
    h(
      "div",
      { class: "heading" },
      h("h2", {}, day.title),
      canEdit() && h("button", { class: "button quiet", "data-key": "edit-day", onclick: () => editDay(day) }, "Edit day"),
    ),
    list.length
      ? h("ol", { class: "stops" }, list.map(stopRow))
      : h("p", { class: "empty" }, "Nothing planned for this day."),
    canEdit() &&
      h("button", { class: "button wide", "data-key": "add-stop", onclick: () => editStop(null, day.date) }, "Add a stop"),
  );
}
