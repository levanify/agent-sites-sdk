/** `h("button", { class: "x", onclick }, "Text")`. Text is always set as text, never as HTML. */
export function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) element.addEventListener(key.slice(2), value);
    else if (key in element && key !== "list" && key !== "form") element[key] = value;
    else element.setAttribute(key, value === true ? "" : value);
  }
  if (props.class) element.className = props.class;
  element.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return element;
}

let hideToast;
export function toast(message) {
  const box = document.getElementById("toast");
  box.textContent = message;
  box.classList.add("shown");
  clearTimeout(hideToast);
  hideToast = setTimeout(() => box.classList.remove("shown"), 6000);
}

/** For changes made straight from a tap. Forms show their own errors. */
export async function attempt(work) {
  try {
    await work();
  } catch (error) {
    toast(error.message);
  }
}

function openDialog(dialog) {
  document.body.append(dialog);
  dialog.addEventListener("close", () => dialog.remove());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.showModal();
}

/**
 * Fields: { name, label, type?, options?, required?, hint?, ...input attributes }.
 * `save` gets the values and may throw; the form stays open with what was typed.
 */
export function openForm({ title, fields, values = {}, save, remove }) {
  const problem = h("p", { class: "problem", role: "alert" });
  const inputs = fields.map(({ name, label, type = "text", options, hint, ...rest }) => {
    const id = `field-${name}`;
    const value = values[name] ?? "";
    if (type === "checkbox")
      return h(
        "label",
        { class: "check wide" },
        h("input", { type, name, checked: Boolean(value) }),
        h("span", {}, label),
      );
    let input;
    if (options)
      input = h(
        "select",
        { id, name, ...rest },
        options.map((option) => {
          const [key, text] = Array.isArray(option) ? option : [option, option];
          return h("option", { value: key, selected: key === value }, text);
        }),
      );
    else if (type === "textarea") input = h("textarea", { id, name, rows: 3, value, ...rest });
    else input = h("input", { id, name, type, value, ...rest });
    return h(
      "div",
      { class: "field" },
      h("label", { htmlFor: id }, label),
      input,
      hint && h("p", { class: "hint" }, hint),
    );
  });

  const run = async (button, work) => {
    button.disabled = true;
    problem.textContent = "";
    try {
      await work();
      dialog.close();
    } catch (error) {
      problem.textContent = error.message;
      button.disabled = false;
    }
  };
  const submit = h("button", { class: "button primary", type: "submit" }, "Save");
  const form = h(
    "form",
    {
      onsubmit: (event) => {
        event.preventDefault();
        const result = Object.fromEntries(
          fields.map(({ name, type }) => {
            const input = form.elements[name];
            if (type === "checkbox") return [name, input.checked];
            return [name, type === "number" ? Number(input.value) : input.value.trim()];
          }),
        );
        run(submit, () => save(result));
      },
    },
    h("h2", {}, title),
    inputs,
    problem,
    h(
      "div",
      { class: "actions" },
      submit,
      h("button", { class: "button", type: "button", onclick: () => dialog.close() }, "Cancel"),
      remove &&
        h(
          "button",
          {
            class: "button danger",
            type: "button",
            onclick: (event) => {
              const button = event.currentTarget;
              if (button.dataset.sure) return run(button, remove);
              button.dataset.sure = "yes";
              button.textContent = "Tap again to delete";
            },
          },
          "Delete",
        ),
    ),
  );
  const dialog = h("dialog", { class: "sheet", ariaLabel: title }, form);
  openDialog(dialog);
}

/** Fills the screen with Chinese, to hold up to a driver or a waiter. */
export function showCard({ zh, pinyin, en, address }) {
  const speak = "speechSynthesis" in window;
  // Long names go on two lines, so the characters stay big enough to read at arm's length.
  const longest = Math.max(...zh.split(" ").map((part) => part.length));
  const perLine = longest > 5 ? Math.ceil(longest / 2) : longest;
  const dialog = h(
    "dialog",
    { class: "card", ariaLabel: en },
    h("p", { class: "card-zh", lang: "zh-CN", style: `--length:${perLine}` }, zh),
    address && h("p", { class: "card-address", lang: "zh-CN" }, address),
    pinyin && h("p", { class: "card-pinyin", lang: "zh-Latn" }, pinyin),
    h("p", { class: "card-en" }, en),
    h(
      "div",
      { class: "actions" },
      speak &&
        h(
          "button",
          {
            class: "button primary",
            onclick: () => {
              const words = new SpeechSynthesisUtterance(zh);
              words.lang = "zh-CN";
              words.rate = 0.8;
              speechSynthesis.cancel();
              speechSynthesis.speak(words);
            },
          },
          "Say it",
        ),
      h("button", { class: "button", onclick: () => dialog.close() }, "Close"),
    ),
  );
  openDialog(dialog);
}

export const groupBy = (list, key) => {
  const groups = new Map();
  for (const item of list) groups.set(item[key], [...(groups.get(item[key]) ?? []), item]);
  return groups;
};
export const byOrder = (a, b) => a.order - b.order;
