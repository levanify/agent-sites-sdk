# The client library

Pages import it from the site itself. There is nothing to install.

```js
import { batch, collection, me } from "/_sites/client.js";

const stops = collection("stops");
```

| Call | Gives |
| --- | --- |
| `await stops.list(query?)` | `{ documents, nextCursor, total }` |
| `await stops.get(id)` | one document |
| `await stops.create(data, { id }?)` | the new document. The host makes the id unless you give one |
| `await stops.update(id, fields, { rev }?)` | the document. Changes only the fields given |
| `await stops.replace(id, data, { rev }?)` | the document. Swaps all of its data |
| `await stops.upsert(id, data)` | the document. Creates it, or swaps all of its data if it is there |
| `await stops.remove(id, { rev }?)` | nothing |
| `stops.watch(query, onPage, onError?)` | `{ stop() }`. Calls `onPage` with the same result as `list`, now and after every change |
| `await batch(writes)` | several writes, in any collections. All happen or none do. At most 100 |
| `await me()` | `{ signedIn, name, role }`. `role` is `owner`, `editor`, `viewer`, or null for someone the site is not shared with |

A write in `batch` looks like `{ op: "create" | "update" | "replace" | "upsert" | "delete", collection, id, data, rev }`.

## Documents

`{ id, rev, data, createdAt, updatedAt, by: { origin, label }, mine }`. Your fields are in `data`. `mine` is true when the person looking created it: use it to show edit and delete buttons for `author` rules. `by.label` is the name of the last writer, or null for readers the site is not shared with.

`rev` goes up with every change. Pass the one you showed when you save, and the write fails with `conflict` instead of overwriting someone else's change.

## Queries

```js
await stops.list({
  where: { day: 2, done: { ne: true }, cost: { gte: 10, lt: 50 }, type: { in: ["food", "bus"] } },
  orderBy: "time",      // default createdAt
  direction: "asc",
  limit: 100,           // default 50, at most 200
  cursor: page.nextCursor, // for the next page; keep the rest the same
});
```

All conditions must hold. Fields are top-level fields of `data`, or `createdAt` and `updatedAt`. Operators: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in` (up to 20 values). At most 5 conditions. There is no text search and no "or": load the documents and filter in the page.

## Errors

A failed call throws an error with `message`, which can be shown to people, and `code`:

- `invalid`: the data does not fit the schema
- `forbidden`, `unauthorized`: the rules do not allow it. A link to `/_sites/signin?return=/` lets someone sign in
- `not_found`: gone, or not visible to this person
- `conflict`: someone else changed it first, or the id is taken
- `limit`: too large
- `too_many`: too many changes in a minute; wait and try again
- `offline`, `internal`: try again later

`watch` keeps trying by itself after an error.

Always show a failed write. Never pretend it was saved.
