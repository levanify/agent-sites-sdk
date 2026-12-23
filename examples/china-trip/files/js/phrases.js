import { add, canEdit, remove, trip, update } from "./store.js";
import { byOrder, groupBy, h, openForm, showCard } from "./ui.js";

function editPhrase(phrase, groups) {
  openForm({
    title: phrase ? "Edit phrase" : "Add a phrase",
    values: phrase ?? { group: groups[0] ?? "Every day" },
    fields: [
      { name: "en", label: "In English", required: true, maxLength: 120 },
      { name: "zh", label: "In Chinese", required: true, maxLength: 60, lang: "zh-CN" },
      { name: "pinyin", label: "How to say it", maxLength: 120 },
      { name: "group", label: "Goes with", required: true, maxLength: 40 },
    ],
    save: (values) =>
      phrase
        ? update("phrases", phrase, values)
        : add("phrases", { ...values, order: Math.max(0, ...trip.phrases.map((other) => other.order)) + 1 }),
    remove: phrase && (() => remove("phrases", phrase)),
  });
}

export function phrasesView() {
  const groups = groupBy([...trip.phrases].sort(byOrder), "group");
  const names = [...groups.keys()];
  return h(
    "div",
    {},
    h("div", { class: "heading" }, h("h2", {}, "Phrases")),
    h("p", { class: "hint" }, "Tap one to fill the screen, then hold up the phone or let it speak."),
    [...groups].map(([group, list]) =>
      h(
        "section",
        { class: "group" },
        h("h3", {}, group),
        h(
          "ul",
          { class: "rows" },
          list.map((phrase) =>
            h(
              "li",
              { class: "phrase" },
              h(
                "button",
                { class: "phrase-open", "data-key": `phrase-${phrase.id}`, onclick: () => showCard(phrase) },
                h("span", { class: "phrase-zh", lang: "zh-CN" }, phrase.zh),
                h("span", { class: "phrase-en" }, phrase.en),
                h("span", { class: "phrase-pinyin", lang: "zh-Latn" }, phrase.pinyin),
              ),
              canEdit() && h("button", { class: "button quiet", ariaLabel: `Edit ${phrase.en}`, "data-key": `edit-${phrase.id}`, onclick: () => editPhrase(phrase, names) }, "Edit"),
            ),
          ),
        ),
      ),
    ),
    canEdit() && h("button", { class: "button wide", "data-key": "add-phrase", onclick: () => editPhrase(null, names) }, "Add a phrase"),
  );
}
