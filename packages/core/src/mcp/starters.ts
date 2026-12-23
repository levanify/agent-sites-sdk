/** What `create_site` can start from. `tracker` is also the reference for using the client library. */
import { FORMAT_VERSION } from "@agent-sites/format";

type Starter = (name: string) => Record<string, string>;

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

export const minimalManifest = (name: string) => json({ format: FORMAT_VERSION, name });

const blank: Starter = (name) => ({
  "site.json": minimalManifest(name),
  "index.html": `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(name)}</title>
  <style>
    :root { color-scheme: light dark; }
    body { max-width: 42rem; margin: 0 auto; padding: 2rem 1rem; font: 1rem/1.6 system-ui, sans-serif; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(name)}</h1>
  </main>
</body>
</html>
`,
});

const TRACKER_CSS = `:root {
  color-scheme: light dark;
  --page: light-dark(#f6f5f0, #151714);
  --card: light-dark(#ffffff, #1f221e);
  --ink: light-dark(#1c1e1a, #ecebe4);
  --quiet: light-dark(#5f6158, #a6a89d);
  --line: light-dark(#dddbd1, #353931);
  --accent: light-dark(#1d6b50, #86d3b3);
  --on-accent: light-dark(#ffffff, #10231b);
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--ink); font: 1rem/1.5 system-ui, sans-serif; }
main { max-width: 36rem; margin: 0 auto; padding: clamp(1.5rem, 6vw, 4rem) 1rem; }
h1 { margin: 0; font-size: clamp(1.75rem, 6vw, 2.5rem); line-height: 1.15; text-wrap: balance; overflow-wrap: anywhere; }
[hidden] { display: none !important; }
#summary, #status, #empty { color: var(--quiet); }
#summary { margin: 0.25rem 0 1.5rem; }
#status { min-height: 1.5rem; margin: 1rem 0; }
#empty { margin: 0; padding: 2rem 1rem; border: 1px dashed var(--line); border-radius: 0.75rem; text-align: center; }

button, input, textarea { font: inherit; color: inherit; }
button { min-height: 2.75rem; padding: 0 1rem; border: 0; border-radius: 0.5rem; background: none; cursor: pointer; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

#add { display: flex; gap: 0.5rem; margin-bottom: 1.5rem; }
#add input { flex: 1; min-width: 0; padding: 0 0.875rem; border: 1px solid var(--line); border-radius: 0.5rem; background: var(--card); }
#add button { background: var(--accent); color: var(--on-accent); font-weight: 600; }

#list { margin: 0; padding: 0; list-style: none; }
#list li { display: flex; align-items: center; gap: 0.25rem; border-top: 1px solid var(--line); }
#list li:last-child { border-bottom: 1px solid var(--line); }
.done { flex: none; width: 1.25rem; height: 1.25rem; margin: 0.75rem; accent-color: var(--accent); }
.title { flex: 1; min-width: 0; padding: 0.625rem 0.25rem; border: 0; background: none; resize: none; field-sizing: content; }
.done:checked + .title { color: var(--quiet); text-decoration: line-through; }
.remove { flex: none; color: var(--quiet); }
.remove:hover { color: var(--ink); }
`;

const TRACKER_JS = `import { collection, me } from "/_sites/client.js";

const items = collection("items");
const $ = (id) => document.getElementById(id);
/** Document id -> its row. Rows are reused, so focus and half-typed text survive an update. */
const rows = new Map();

function say(message, undo) {
  $("message").textContent = message;
  $("undo").hidden = !undo;
  $("undo").onclick = undo ?? null;
}

/** Runs one change and shows why if it fails. Gives the stored document, or null after a failure. */
async function attempt(change) {
  try {
    say("");
    return await change();
  } catch (error) {
    say(
      error.code === "conflict" ? "Someone else changed this first. Check it and try again."
      : error.code === "offline" ? "You are offline. That was not saved."
      : error.message,
    );
    return null;
  }
}

/** Shows an item in its row. */
function show(row, item) {
  const [done, title, remove] = row.children;
  row.item = row.newest = item;
  done.checked = item.data.done;
  done.ariaLabel = \`Done: \${item.data.title}\`;
  title.value = item.data.title;
  remove.ariaLabel = \`Delete \${item.data.title}\`;
}

/** \`rev\` makes the write fail if someone changed the item since this row was shown. */
async function update(row, data) {
  const { id, rev } = row.item;
  const saved = await attempt(() => items.update(id, data, { rev }));
  show(row, saved ?? row.newest);
}

function newRow() {
  const row = $("row").content.firstElementChild.cloneNode(true);
  const [done, title, remove] = row.children;
  done.onchange = () => update(row, { done: done.checked });
  title.onblur = () => {
    const text = title.value.trim();
    if (text && text !== row.item.data.title) update(row, { title: text });
    else show(row, row.newest);
  };
  title.onkeydown = (event) => {
    if (event.key === "Escape") title.value = row.item.data.title;
    if (event.key === "Enter" || event.key === "Escape") title.blur();
  };
  remove.onclick = async () => {
    const { id, data } = row.item;
    if (await attempt(() => items.remove(id).then(() => true)))
      say(\`Deleted "\${data.title}".\`, () => attempt(() => items.create(data, { id })));
  };
  return row;
}

function render({ documents, total }) {
  const ids = new Set(documents.map((item) => item.id));
  for (const [id, row] of rows)
    if (!ids.has(id)) {
      row.remove();
      rows.delete(id);
    }
  documents.forEach((item, index) => {
    const row = rows.get(item.id) ?? newRow();
    rows.set(item.id, row);
    // A title being typed is left alone until the person is done with it.
    if (row.children[1] === document.activeElement) row.newest = item;
    else show(row, item);
    if ($("list").children[index] !== row) $("list").insertBefore(row, $("list").children[index]);
  });
  const left = documents.filter((item) => !item.data.done).length;
  $("empty").hidden = total > 0;
  $("summary").textContent =
    total > documents.length ? \`The first \${documents.length} of \${total}\`
    : total ? \`\${left} of \${total} left\`
    : "Nothing here yet";
}

$("add").onsubmit = async (event) => {
  event.preventDefault();
  const input = $("add").elements.title;
  const title = input.value.trim();
  if (title && (await attempt(() => items.create({ title, done: false })))) input.value = "";
  input.focus();
};

// The access rules in site.json decide what is allowed. This only avoids showing a useless form.
me().then(({ role }) => {
  $("add").hidden = role === null;
}, () => {});

items.watch({ orderBy: "createdAt", limit: 200 }, render, (error) => {
  if (rows.size) return say("Cannot reach the server. Showing what was here before.");
  $("summary").textContent =
    error.code === "forbidden" || error.code === "unauthorized"
      ? "Ask the owner of this list to add you to it."
      : "Could not load the list. Trying again.";
});
`;

const tracker: Starter = (name) => ({
  "site.json": json({
    format: FORMAT_VERSION,
    name,
    description: "A shared list. Everyone added to the site can add, tick, edit and delete items.",
    collections: {
      items: {
        schema: {
          type: "object",
          properties: {
            title: { type: "string", minLength: 1, maxLength: 200 },
            done: { type: "boolean" },
          },
          required: ["title", "done"],
          additionalProperties: false,
        },
        access: { read: "viewer", create: "viewer", update: "viewer", delete: "viewer" },
      },
    },
  }),
  "index.html": `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(name)}</title>
  <link rel="stylesheet" href="style.css">
  <script type="module" src="app.js"></script>
</head>
<body>
  <main>
    <h1>${escapeHtml(name)}</h1>
    <p id="summary">Loading…</p>
    <form id="add">
      <input name="title" aria-label="New item" placeholder="Add an item" maxlength="200" autocomplete="off" required>
      <button>Add</button>
    </form>
    <ul id="list"></ul>
    <p id="empty" hidden>Add the first item above. Everyone on this list sees it.</p>
    <p id="status" role="status"><span id="message"></span> <button id="undo" type="button" hidden>Undo</button></p>
  </main>
  <template id="row">
    <li><input class="done" type="checkbox"><textarea class="title" rows="1" maxlength="200" aria-label="Title"></textarea><button class="remove" type="button">Delete</button></li>
  </template>
</body>
</html>
`,
  "style.css": TRACKER_CSS,
  "app.js": TRACKER_JS,
});

export const STARTERS = { blank, tracker } satisfies Record<string, Starter>;
