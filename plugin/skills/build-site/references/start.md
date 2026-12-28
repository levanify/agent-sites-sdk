# Building a site

A site is a folder of static files (HTML, CSS, JavaScript, images) with a `site.json` at its root. `site.json` declares what the host provides:

- **collections**: JSON documents the page can read and write, each with rules for who may do what
- **sources**: data the host fetches from an API on a schedule and puts in a collection
- **webhooks**: other services the host tells when data changes, such as a new form entry
- **hosts**: other servers the page may load things from, once a person approves them

There is no server code and no build step: files are served as you save them. Plain HTML, CSS and JavaScript modules are enough for most sites. If you use a bundler, upload its output.

## Steps

1. `create_site` with all the files, or with `starter: "tracker"` for a working shared list to adapt. You get version 1 as a draft.
2. Look at it: open the draft URL if you have a browser, and show the person with `preview_site`. The draft URL works for signed-in editors only.
3. Change it with `edit_files`: small replacements, with `base_version` set to the newest version. Every edit makes a new draft version.
4. Fill collections with `write_data`. Do not put data that will change into the HTML.
5. `publish_site` when the person wants it live. Tell them what the reply says about who can open it.

A new site is private. Only a person can change that, in the console.

## A complete example

A list of notes that everyone added to the site can read and add to.

```json site.json
{
  "format": 1,
  "name": "Team notes",
  "description": "Short notes for the team.",
  "collections": {
    "notes": {
      "schema": {
        "type": "object",
        "properties": { "text": { "type": "string", "minLength": 1, "maxLength": 500 } },
        "required": ["text"],
        "additionalProperties": false
      },
      "access": { "read": "viewer", "create": "viewer", "update": "author", "delete": "author" }
    }
  }
}
```

```html index.html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Team notes</title>
  <style>
    :root { color-scheme: light dark; }
    body { max-width: 40rem; margin: 0 auto; padding: 2rem 1rem; font: 1rem/1.6 system-ui, sans-serif; }
    li { overflow-wrap: anywhere; }
  </style>
</head>
<body>
  <main>
    <h1>Team notes</h1>
    <form id="add">
      <label>New note <input name="text" maxlength="500" required></label>
      <button>Add</button>
    </form>
    <p id="status" role="status">Loading…</p>
    <ul id="list"></ul>
  </main>
  <script type="module">
    import { collection } from "/_sites/client.js";
    const notes = collection("notes");
    const form = document.getElementById("add");
    const status = document.getElementById("status");
    const list = document.getElementById("list");

    form.onsubmit = async (event) => {
      event.preventDefault();
      try {
        await notes.create({ text: form.elements.text.value.trim() });
        form.reset();
      } catch (error) {
        status.textContent = error.message;
      }
    };

    // Runs now and again after every change, whoever made it.
    notes.watch({ orderBy: "createdAt", direction: "desc" }, ({ documents }) => {
      status.textContent = documents.length ? "" : "No notes yet. Write the first one.";
      list.replaceChildren(...documents.map(({ data }) => {
        const item = document.createElement("li");
        item.textContent = data.text; // never innerHTML with stored text
        return item;
      }));
    }, (error) => { status.textContent = error.message; });
  </script>
</body>
</html>
```

The "tracker" starter is a fuller example, with editing, undo and conflicts. Read its files after creating it.

## Files and addresses

- `index.html` is the home page. `/about` serves `about`, `about.html` or `about/index.html`, whichever exists first, then `fallback` from site.json, then a 404 page.
- Link pages and files with relative paths or paths from `/`.
- Paths under `_sites/` belong to the host. `site.json` is not served to visitors.
- Every other file can be read by anyone who can open the site. Never put a secret or private data in one.

## Limits

2,000 files per site, 10 MB per file, 50 MB per site, paths up to 300 characters. 50 collections, 100,000 documents per site, 256 KB per document. 20 sources.

## Not possible in this version

- Code on the server, server-side rendering, or logic that must stay secret. Everything in the page can be read by whoever opens it.
- Receiving webhooks, sending email by itself, taking payments. A webhook can tell a service that sends email or chat messages.
- File uploads by visitors. Keep small text or a link in a document instead.
- Secrets in the page. A key can only be used in a source, which the host calls.
- Fast games. `watch` shows what others change at once, but at most once a second.
- Service workers, and embedding the site in a page on another domain.

A domain of their own is possible: the site's owner connects it in the console, under Domains.

If the person needs one of these, say so before building, and offer the closest thing that works.
