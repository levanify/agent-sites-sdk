# Design

Make something that looks made for this person and this purpose, not a template.

- **Start from the content.** Decide what someone opens the page to find out or do, and put that first. No hero banner, slogan or feature grid on a tool.
- **Choose a direction.** One typeface pairing or the system font used well, one accent colour, a clear scale of sizes, generous space. Avoid the usual defaults: purple gradients, a card around everything, emoji as icons.
- **Use real content.** Never invent facts, names, quotes or numbers. If something is missing, leave it out or ask.

## Every site

- **Responsive.** Include the viewport meta tag. Design for a 360 px phone first. Nothing scrolls sideways except a table or code block inside its own scrolling box. Touch targets are at least 44 px.
- **Light and dark.** Set `color-scheme: light dark` and define colours once as custom properties with `light-dark()`. Look at both.
- **Accessible.** Real `<button>`, `<a>`, `<label>` and headings in order. Everything works with a keyboard and shows focus. Text contrast of at least 4.5 to 1. `alt` text on images. Never colour alone. Respect `prefers-reduced-motion`. Set `lang` on `<html>`.
- **All states.** Each view that loads data needs: loading (a word, not a blank page), empty (say what goes here and how to add the first one), error (what happened and what to do), and too much (long titles, 200 items). Show that a save worked or failed, with `role="status"`. Offer undo for a delete.
- **No surprises while typing.** `watch` can call back at any time. Do not rebuild a form or row someone is editing.

## Self-contained

Pages may load only from their own site. Outside scripts, fonts, styles, images and requests are blocked until a person approves each host, so avoid them: use system fonts or upload the font file, copy a library's file into the site, draw icons as inline SVG. When one is truly needed, such as map tiles, list it in `hosts`, tell the person to approve it, and make the page useful without it. Inline scripts and styles, and `data:` images, are allowed.

## Before you publish

Open the draft if you have a browser, at phone and desktop width. Add, edit and remove something. Check the console for errors. If you cannot open it, say so and ask the person to look.
