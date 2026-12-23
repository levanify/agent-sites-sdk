import { add, canEdit, remove, trip, update } from "./store.js";
import { attempt, byOrder, groupBy, h, openForm } from "./ui.js";

function editItem(item, groups) {
  openForm({
    title: item ? "Edit item" : "Add an item",
    values: item ?? { group: groups[0] ?? "" },
    fields: [
      { name: "item", label: "What", required: true, maxLength: 120 },
      { name: "group", label: "Goes with", required: true, maxLength: 40, hint: `For example ${groups.slice(0, 3).join(", ") || "Clothes"}. A new name starts a new list.` },
    ],
    save: (values) => {
      if (item) return update("packing", item, values);
      const last = Math.max(0, ...trip.packing.filter((other) => other.group === values.group).map((other) => other.order));
      const end = Math.max(0, ...trip.packing.map((other) => other.order));
      return add("packing", { ...values, order: last ? last + 0.5 : end + 100, done: false });
    },
    remove: item && (() => remove("packing", item)),
  });
}

export function packingView() {
  const list = [...trip.packing].sort(byOrder);
  const groups = groupBy(list, "group");
  const names = [...groups.keys()];
  const done = list.filter((item) => item.done).length;
  return h(
    "div",
    {},
    h("div", { class: "heading" }, h("h2", {}, "Packing"), h("p", { class: "count" }, list.length > 0 && done === list.length ? "All packed" : `${done} of ${list.length} packed`)),
    list.length === 0 && h("p", { class: "empty" }, "Nothing on the list yet."),
    [...groups].map(([group, items]) =>
      h(
        "section",
        { class: "group" },
        h("h3", {}, group),
        h(
          "ul",
          { class: "rows" },
          items.map((item) =>
            h(
              "li",
              { class: "pack" },
              h(
                "label",
                { class: "check" },
                h("input", {
                  type: "checkbox",
                  checked: item.done,
                  disabled: !canEdit(),
                  "data-key": `pack-${item.id}`,
                  onchange: (event) => {
                    const input = event.currentTarget;
                    attempt(async () => {
                      try {
                        await update("packing", item, { done: input.checked });
                      } catch (error) {
                        input.checked = item.done;
                        throw error;
                      }
                    });
                  },
                }),
                h("span", {}, item.item),
              ),
              canEdit() && h("button", { class: "button quiet", ariaLabel: `Edit ${item.item}`, "data-key": `edit-${item.id}`, onclick: () => editItem(item, names) }, "Edit"),
            ),
          ),
        ),
      ),
    ),
    canEdit() && h("button", { class: "button wide", "data-key": "add-item", onclick: () => editItem(null, names) }, "Add an item"),
  );
}
