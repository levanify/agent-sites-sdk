import { shortDate } from "./dates.js";
import { add, canEdit, remove, trip, update } from "./store.js";
import { groupBy, h, openForm } from "./ui.js";

const CATEGORIES = ["Flights", "Hotels", "Trains", "Food", "Sights", "Getting around", "Other"];
const whole = new Intl.NumberFormat("en-SG", { maximumFractionDigits: 0 });
const cents = new Intl.NumberFormat("en-SG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const SIGN = { CNY: "¥", SGD: "S$" };
const money = (amount, currency) => (amount === null ? "–" : `${SIGN[currency]}${whole.format(amount)}`);

/** One yuan in Singapore dollars, or null before the first refresh. */
const rate = () => trip.rates.find((row) => row.quote === "SGD") ?? null;

function convert(amount, from, to) {
  if (from === to) return amount;
  const perYuan = rate()?.rate;
  if (!perYuan) return null;
  return from === "CNY" ? amount * perYuan : amount / perYuan;
}
/** Null when something in the list cannot be converted: a wrong total is worse than none. */
const total = (costs, currency) =>
  costs.reduce((sum, cost) => {
    const amount = convert(cost.amount, cost.currency, currency);
    return sum === null || amount === null ? null : sum + amount;
  }, 0);

function editCost(cost) {
  openForm({
    title: cost ? "Edit cost" : "Add a cost",
    values: cost ?? { category: "Food", currency: "CNY", paid: true },
    fields: [
      { name: "title", label: "What", required: true, maxLength: 120 },
      { name: "amount", label: "Amount", type: "number", required: true, min: 0, step: "any", inputMode: "decimal" },
      { name: "currency", label: "Currency", options: [["CNY", "Yuan (CNY)"], ["SGD", "Singapore dollars (SGD)"]] },
      { name: "category", label: "Category", options: CATEGORIES },
      { name: "paid", label: "Already paid", type: "checkbox" },
    ],
    save: (values) => (cost ? update("costs", cost, values) : add("costs", values)),
    remove: cost && (() => remove("costs", cost)),
  });
}

let typed = "100";
function converter() {
  const known = rate();
  if (!known) return h("p", { class: "hint" }, "The exchange rate comes in after the site is published, then every morning.");
  const result = h("output", { htmlFor: "yuan" });
  const show = () => {
    result.textContent = `S$${cents.format(convert(Number(typed) || 0, "CNY", "SGD"))}`;
  };
  show();
  return h(
    "section",
    { class: "converter" },
    h("label", { htmlFor: "yuan" }, "Yuan to Singapore dollars"),
    h(
      "div",
      {},
      h("span", { class: "converter-in" }, "¥", h("input", {
        id: "yuan", type: "number", inputMode: "decimal", min: 0, step: "any", value: typed, "data-key": "yuan",
        oninput: (event) => {
          typed = event.currentTarget.value;
          show();
        },
      })),
      h("span", { "aria-hidden": "true" }, "="),
      result,
    ),
    h("p", { class: "hint" }, `¥1 is S$${known.rate.toFixed(4)}, reference rate for ${shortDate(known.date)}. Cards and apps charge a little more.`),
  );
}

export function moneyView() {
  const groups = groupBy(trip.costs, "category");
  const present = CATEGORIES.filter((category) => groups.has(category));
  const share = (category) => total(groups.get(category), "SGD") ?? 0;
  const largest = Math.max(1, ...present.map(share));
  const paid = trip.costs.filter((cost) => cost.paid);
  return h(
    "div",
    {},
    h("div", { class: "heading" }, h("h2", {}, "Money")),
    converter(),
    trip.costs.length === 0
      ? h("p", { class: "empty" }, "No costs yet.")
      : h(
          "table",
          { class: "totals" },
          h("caption", {}, "Everything planned, by category"),
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Category"), h("th", { scope: "col" }, "CNY"), h("th", { scope: "col" }, "SGD"))),
          h(
            "tbody",
            {},
            present.map((category) =>
              h(
                "tr",
                {},
                h("th", { scope: "row" }, category, h("span", { class: "bar", style: `--share:${share(category) / largest}` })),
                h("td", {}, money(total(groups.get(category), "CNY"), "CNY")),
                h("td", {}, money(total(groups.get(category), "SGD"), "SGD")),
              ),
            ),
          ),
          h(
            "tfoot",
            {},
            h("tr", {}, h("th", { scope: "row" }, "Total"), h("td", {}, money(total(trip.costs, "CNY"), "CNY")), h("td", {}, money(total(trip.costs, "SGD"), "SGD"))),
            h("tr", { class: "paid" }, h("th", { scope: "row" }, "Paid so far"), h("td", {}, money(total(paid, "CNY"), "CNY")), h("td", {}, money(total(paid, "SGD"), "SGD"))),
          ),
        ),
    present.map((category) =>
      h(
        "section",
        { class: "group" },
        h("h3", {}, category),
        h(
          "ul",
          { class: "rows" },
          groups.get(category).map((cost) =>
            h(
              "li",
              { class: "cost" },
              h("span", { class: "cost-title" }, cost.title, h("small", {}, cost.paid ? "Paid" : "To pay")),
              h("span", { class: "cost-amount" }, money(cost.amount, cost.currency)),
              canEdit() && h("button", { class: "button quiet", ariaLabel: `Edit ${cost.title}`, "data-key": `edit-${cost.id}`, onclick: () => editCost(cost) }, "Edit"),
            ),
          ),
        ),
      ),
    ),
    canEdit() && h("button", { class: "button wide", "data-key": "add-cost", onclick: () => editCost() }, "Add a cost"),
  );
}
