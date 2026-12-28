/**
 * The look: wayfinding. Every site has an address, so an address is drawn as a street sign: a solid
 * green plate when visitors can open it, a dashed outline while it is only a draft. Things that need
 * a person are on temporary-works yellow. Everything else is plain text on a quiet ground.
 *
 * Colours are pairs checked for WCAG AA. System fonts only: DIN where the device has one, because
 * that is what signs are set in.
 */
export const STYLES = `
agent-share { --agent-share-accent: var(--plate); --agent-share-accent-ink: var(--plate-ink); }
:root {
  color-scheme: light dark;
  --ground: #f2f5f4;
  --raised: #ffffff;
  --ink: #14231f;
  --quiet: #4f625c;
  --line: #cdd7d3;
  --edge: #75877f;
  --plate: #0b5d45;
  --plate-ink: #ffffff;
  --live: #0b6b4e;
  --notice: #ffd23f;
  --notice-ink: #221b00;
  --danger: #a8281a;
  --focus: #1d5fd0;
  --sign: "DIN Alternate", Bahnschrift, "Roboto Condensed", "sans-serif-condensed", "Avenir Next", "Helvetica Neue", Arial, sans-serif;
  --text: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --code: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --ground: #12201c;
    --raised: #1b2c27;
    --ink: #e6efec;
    --quiet: #a3b5af;
    --line: #30443e;
    --edge: #7c918a;
    --plate: #0f7657;
    --live: #5ccf9f;
    --notice: #f3c63a;
    --danger: #ff9d8f;
    --focus: #8ab6ff;
  }
}

* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; scroll-padding-top: 1rem; }
body {
  margin: 0;
  background: var(--ground);
  color: var(--ink);
  font: 1rem/1.5 var(--text);
  overflow-wrap: anywhere;
}
h1, h2, h3, p, ul, ol, dl, dd, figure, fieldset { margin: 0; padding: 0; }
ul, ol { list-style: none; }
fieldset { border: 0; min-width: 0; }
h1, h2, h3 { font-family: var(--sign); font-weight: 700; line-height: 1.15; text-wrap: balance; }
h1 { font-size: 2rem; }
h2 { font-size: 1.375rem; }
h3 { font-size: 1.0625rem; }
a { color: inherit; text-decoration-thickness: 1px; text-underline-offset: 0.2em; }
a:hover { text-decoration-thickness: 2px; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; border-radius: 3px; }
small, .quiet { color: var(--quiet); }
small { font-size: 0.875rem; }
code, .code { font-family: var(--code); font-size: 0.875rem; }
code { display: inline-block; max-width: 100%; }
time { white-space: nowrap; }
[hidden] { display: none !important; }

.skip { position: absolute; left: -999px; }
.skip:focus { left: 1rem; top: 1rem; z-index: 2; background: var(--raised); padding: 0.5rem 1rem; }

/* Frame */
.top { border-bottom: 1px solid var(--line); }
.top > div { display: flex; flex-wrap: wrap; align-items: center; gap: 0 1.5rem; }
.top > div, main { max-width: 66rem; margin: 0 auto; padding-left: 1.25rem; padding-right: 1.25rem; }
.brand { display: flex; align-items: center; gap: 0.5rem; min-height: 3.25rem; font: 700 1.125rem var(--sign); text-decoration: none; }
.brand svg { width: 1.375rem; height: 1.375rem; fill: none; stroke: currentColor; stroke-width: 2; }
.brand svg rect { fill: var(--plate); stroke: none; }
.nav { display: flex; flex-wrap: wrap; gap: 0 1.25rem; }
.nav a { display: inline-flex; align-items: center; min-height: 2.75rem; text-decoration: none; color: var(--quiet); border-bottom: 3px solid transparent; }
.nav a:hover { color: var(--ink); }
.nav a[aria-current] { color: var(--ink); border-color: var(--plate); }
.account { margin-left: auto; display: flex; align-items: center; gap: 0.75rem; }
main { padding-top: 2rem; padding-bottom: 5rem; display: grid; gap: 2.5rem; grid-template-columns: minmax(0, 1fr); }
main.narrow { max-width: 30rem; padding-top: 12vh; }
.stack { display: grid; gap: 1rem; grid-template-columns: minmax(0, 1fr); justify-items: start; }
.stack > * { max-width: 100%; }
.stack > :is(ul, ol, dl, form, details, .field, .agents, .plate, .notice, .scroll, .copy) { width: 100%; }
.stack > * + h3 { margin-top: 1rem; }
.tight { gap: 0.375rem; }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; }
.prose { max-width: 38rem; }

/* A section keeps its name in the margin, so controls line up down the page. */
.section { display: grid; gap: 1rem; border-top: 1px solid var(--line); padding-top: 1.5rem; grid-template-columns: minmax(0, 1fr); }
@media (min-width: 48rem) {
  .section { grid-template-columns: 12rem minmax(0, 1fr); gap: 2rem; }
}

/* The plate */
.plate { display: block; border-radius: 0.625rem; padding: 0.75rem 1rem; font-family: var(--sign); font-weight: 700; line-height: 1.2; text-decoration: none; border: 2px solid var(--plate); background: var(--plate); color: var(--plate-ink); box-shadow: inset 0 0 0 2px var(--plate), inset 0 0 0 3px var(--plate-ink); }
.plate { font-size: 1.375rem; }
.plate small { display: block; font-size: 0.875rem; color: inherit; }
.plate.big small { font-size: 0.5em; }
.plate.draft { background: transparent; color: var(--ink); border: 2px dashed var(--edge); box-shadow: none; }
.plate.big { padding: 1.25rem 1.375rem; font-size: clamp(1.75rem, 8vw, 3rem); }
.plate:hover { text-decoration: underline; text-decoration-thickness: 2px; }

/* Lists of things: one line between each, no boxes. */
.list > li { padding: 0.875rem 0; border-top: 1px solid var(--line); display: grid; gap: 0.25rem 1rem; grid-template-columns: minmax(0, 1fr); align-items: center; }
.list > li > .button { justify-self: start; }
.list > li:first-child { border-top: 0; padding-top: 0; }
.list > li:last-child { padding-bottom: 0; }
@media (min-width: 36rem) {
  .list > li { grid-template-columns: minmax(0, 1fr) auto; }
  .list > li > .wide { grid-column: 1 / -1; }
}
.sites { width: 100%; display: grid; gap: 1.75rem; }
.sites > li { display: grid; gap: 0.75rem 1.5rem; grid-template-columns: minmax(0, 1fr); align-items: center; }
@media (min-width: 48rem) { .sites > li { grid-template-columns: 22rem minmax(0, 1fr); } }
.sites h3 { font-size: 1.1875rem; }
.log { display: grid; gap: 0.75rem; }
.log > li { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0 1rem; }
.jump { display: flex; flex-wrap: wrap; gap: 0 1.25rem; }
.jump a { display: inline-flex; align-items: center; min-height: 2.75rem; }
.list:empty, .track:empty, .log:empty { display: none; }
.bullets { list-style: disc; padding-left: 1.25rem; }
.bullets > li { padding-left: 0.25rem; }
.steps { counter-reset: step; display: grid; gap: 1.25rem; }
.steps > li { counter-increment: step; display: grid; grid-template-columns: 2rem minmax(0, 1fr); gap: 0.75rem; }
.steps > li::before { content: counter(step); font: 700 1.375rem/1.15 var(--sign); }

/* Yellow: a person has to do something. */
.notice { background: var(--notice); color: var(--notice-ink); border-radius: 0.625rem; padding: 1.125rem 1.25rem; --quiet: var(--notice-ink); --line: #a98500; --edge: #6b5500; --ink: var(--notice-ink); --danger: #7c1409; --focus: #0b3f9c; }
.notice :is(.button, button) { background: var(--notice-ink); color: #ffffff; border-color: var(--notice-ink); }
.notice input:not([type=checkbox]) { background: #ffffff; color: #14231f; }

.flash { border-left: 4px solid var(--live); padding: 0.25rem 0 0.25rem 0.875rem; font-weight: 600; }
.flash.bad { border-color: var(--danger); }
.live { color: var(--live); font-weight: 600; }
.failed { color: var(--danger); font-weight: 600; }

/* Controls */
.button, button { display: inline-flex; align-items: center; justify-content: center; min-height: 2.75rem; padding: 0.5rem 1rem; border: 1px solid var(--edge); border-radius: 0.375rem; background: transparent; color: var(--ink); font: 600 1rem/1.2 var(--text); text-decoration: none; cursor: pointer; }
.button:hover, button:hover { border-color: var(--ink); text-decoration: none; box-shadow: inset 0 0 0 1px var(--ink); }
.button.main, button.main { background: var(--ink); border-color: var(--ink); color: var(--ground); }
button.danger { color: var(--danger); border-color: var(--danger); }
button.text { min-height: 2.75rem; padding: 0.5rem 0; border: 0; font-weight: 400; text-decoration: underline; text-underline-offset: 0.2em; }
button.text:hover { box-shadow: none; text-decoration-thickness: 2px; }
.field { display: grid; gap: 0.375rem; max-width: 28rem; }
.field > label, legend { font-weight: 600; padding: 0; }
input:not([type=checkbox], [type=radio]), select { width: 100%; min-height: 2.75rem; padding: 0.5rem 0.75rem; border: 1px solid var(--edge); border-radius: 0.375rem; background: var(--raised); color: var(--ink); font: 1rem/1.2 var(--text); }
input[type=checkbox], input[type=radio] { width: 1.25rem; height: 1.25rem; margin: 0.125rem 0 0; accent-color: var(--live); }
select.short { width: auto; }
.choice { display: grid; grid-template-columns: 1.25rem minmax(0, 1fr); gap: 0.75rem; padding: 0.5rem 0; }
.choice small { display: block; }
form.stack { gap: 1.125rem; }
fieldset.only-chosen { display: none; }
form:has(input[value=chosen]:checked) fieldset.only-chosen { display: block; }
@supports not selector(:has(*)) { fieldset.only-chosen { display: block; } }

details > summary { cursor: pointer; min-height: 2.75rem; display: flex; align-items: center; gap: 0.625rem; font-weight: 600; list-style: none; }
details > summary::-webkit-details-marker { display: none; }
details > summary::before { content: ""; flex: none; width: 0.5rem; height: 0.5rem; border: solid currentColor; border-width: 0 2px 2px 0; transform: rotate(-45deg); }
details[open] > summary::before { transform: rotate(45deg); }
details > .inside { padding: 0.5rem 0 1rem 1.125rem; }

.agents > details { border-top: 1px solid var(--line); }
.section .agents > details:first-child { border-top: 0; }
.agents > details:last-child { border-bottom: 1px solid var(--line); }
.agents summary { min-height: 3.5rem; flex-wrap: wrap; padding: 0.5rem 0; }
.agents summary strong { font: 700 1.125rem var(--sign); }
.agents summary small { font-weight: 400; }

/* Text to copy. Selectable without JavaScript; the button appears with it. */
.copy { display: flex; align-items: stretch; border: 1px solid var(--edge); border-radius: 0.375rem; background: var(--raised); color: var(--ink); overflow: hidden; }
.copy pre { flex: 1; min-width: 0; margin: 0; padding: 0.6875rem 0.75rem; white-space: pre-wrap; user-select: all; }
.copy button { flex: none; border: 0; border-left: 1px solid var(--edge); border-radius: 0; min-width: 5.5rem; }
.copy :focus-visible { outline-offset: -3px; }

.scroll { overflow-x: auto; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
th, td { text-align: left; vertical-align: top; padding: 0.625rem 1.25rem 0.625rem 0; border-top: 1px solid var(--line); min-width: 4.5rem; max-width: 22rem; }
th { white-space: nowrap; }
td { overflow-wrap: break-word; }
td pre { overflow-wrap: anywhere; }
thead th { border-top: 0; }
td time { white-space: normal; }
td pre { white-space: pre-wrap; margin: 0; min-width: 15rem; }

/* Versions run along a line: solid where visitors have been, dashed where they have not. */
.track > li { position: relative; padding: 0 0 1.5rem 2rem; display: grid; gap: 0.25rem 1rem; }
.track > li::before { content: ""; position: absolute; left: 0.4375rem; top: 0.75rem; bottom: -0.75rem; border-left: 2px solid var(--edge); }
.track > li.ahead::before { border-left-style: dashed; }
.track > li:last-child::before { display: none; }
.track > li:last-child { padding-bottom: 0; }
.track > li::after { content: ""; position: absolute; left: 0; top: 0.25rem; width: 1rem; height: 1rem; border-radius: 50%; border: 2px solid var(--edge); background: var(--ground); }
.track > li.current::after { background: var(--plate); border-color: var(--plate); box-shadow: 0 0 0 3px var(--ground), 0 0 0 5px var(--plate); }
@media (min-width: 36rem) {
  .track > li { grid-template-columns: minmax(0, 1fr) auto; align-items: start; }
}

dialog { border: 1px solid var(--edge); border-radius: 0.625rem; background: var(--raised); color: var(--ink); max-width: min(26rem, calc(100vw - 2.5rem)); padding: 1.5rem; }
dialog::backdrop { background: rgb(10 20 17 / 0.6); }
dialog p { margin-bottom: 1.25rem; }

@media (max-width: 36rem) {
  h1 { font-size: 1.625rem; }
  .account .name { display: none; }
  .top > div { gap: 0 1rem; }
  .nav { order: 3; width: 100%; }
  .list > li { row-gap: 0.75rem; }
  .steps > li { grid-template-columns: 1.25rem minmax(0, 1fr); }
  details > .inside { padding-left: 0; }
  .copy { flex-direction: column; }
  .copy button { border-left: 0; border-top: 1px solid var(--edge); }
}
`;
