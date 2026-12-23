# site.json

Unknown fields are refused, so spelling mistakes show up when you save.

| Field | Meaning |
| --- | --- |
| `format` | Required. Always `1`. |
| `name` | Required. 1 to 100 characters. |
| `description` | Up to 1,000 characters. Say what the site is for: the next agent reads it. |
| `fallback` | File served when no file matches the address. Use `"index.html"` for a single-page app with its own routes. |
| `collections` | Object of name -> collection. At most 50. |
| `sources` | Object of name -> source. At most 20. See the topic "sources". |
| `hosts` | Other hosts the page loads scripts, styles, images, fonts or data from, as bare names: `["tile.openstreetmap.org"]`. At most 20. Browsers block them until a person approves each one in the console. |

Names of collections and sources: lowercase letters, digits, `-` and `_`, starting with a letter, at most 63 characters.

## A collection

| Field | Meaning |
| --- | --- |
| `description` | What it holds. Up to 500 characters. |
| `schema` | JSON Schema (2020-12) every document must satisfy when it is written. Always give one when people other than editors can write: set types, `maxLength`, `required` and `"additionalProperties": false`. |
| `access` | Who may `read`, `create`, `update` and `delete`. Anything left out is for editors only. |

## Access levels

First someone must be able to open the site: a private site opens only for people added to it, an organization site for everyone signed in to this server, a public site for everyone. Then the level decides, from most to least open:

| Level | Who |
| --- | --- |
| `anyone` | Whoever can open the site, signed in or not |
| `signed-in` | Whoever can open the site and is signed in |
| `viewer` | People added to the site by name, in any role |
| `author` | The person who created that document. For someone not signed in, that means the same browser. As a `create` rule it means `anyone` |
| `editor` | Editors and owners |

Editors and owners always pass. The host enforces the rules; hiding a button in the page does not protect anything. A person can make a site public later without looking at site.json, so choose rules that are still right then: `viewer` stays with the people who were added, `anyone` does not.

## Changing it later

Rules, schemas and sources of the published version apply to visitors. Yours apply from the draft when you use `query_data` and `write_data`. Changing a schema does not change stored documents: update them with `write_data`, and let the page cope with both shapes until then. Removing a collection from site.json hides its documents but does not delete them.
