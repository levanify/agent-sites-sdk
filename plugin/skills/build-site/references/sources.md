# Sources: data from other services

A source makes the host fetch a URL on a schedule and store the JSON result in a collection. The page reads the collection. Use one when the data comes from an API, so that the page needs no outside host, no key is exposed, and it still works when the API is down.

| Field | Meaning |
| --- | --- |
| `url` | Required. An `https://` URL that answers a GET with JSON. |
| `into` | Required. The collection that receives the result. It must be declared, and is best used for this source only. |
| `mode` | `"snapshot"` (default): the whole response becomes one document with the id `latest`. `"rows"`: each element of an array becomes its own document. |
| `items` | For rows: dot path to the array, such as `data.results`. Leave out if the response is the array. |
| `key` | Required for rows: dot path, inside one element, of the value that identifies it. |
| `fields` | For rows: new field name -> dot path inside one element. Left out, the element is stored as it is. |
| `prune` | For rows: delete documents the last fetch did not return. Default `true`. |
| `schedule` | Five-field cron: `"0 6 * * *"` is 6:00 every day. At least 5 minutes apart. Leave out to fetch only with `refresh_source`. |
| `timezone` | For the schedule, such as `"Asia/Singapore"`. Default `"UTC"`. |
| `headers` | Request headers, at most 20. A value can contain `{{secret:NAME}}`. |
| `description` | What it is. |

Limits: 5 MB per response, 2,000 rows, 15 seconds. A snapshot must fit in one document of 256 KB; choose URL parameters that return only what you need.

Schedules run for the published version. On a site that is already published, a new source starts after you publish it. Call `refresh_source` to fetch now, then `query_data` to see what was stored.

## An array becomes rows

This API answers `{ "features": [ { "id": "us7000", "properties": { "place": "…", "mag": 5.1, "time": 1798036702906 } } ] }`.

```json site.json
{
  "format": 1,
  "name": "Earthquakes today",
  "collections": {
    "quakes": { "access": { "read": "anyone" } }
  },
  "sources": {
    "usgs": {
      "url": "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_day.geojson",
      "schedule": "*/15 * * * *",
      "into": "quakes",
      "mode": "rows",
      "items": "features",
      "key": "id",
      "fields": { "place": "properties.place", "magnitude": "properties.mag", "time": "properties.time" }
    }
  }
}
```

```js
const page = await collection("quakes").list({ where: { magnitude: { gte: 5 } }, orderBy: "time", direction: "desc" });
```

## Columns become a snapshot

Open-Meteo answers with one array per measure: `{ "daily": { "time": ["2026-12-24", …], "temperature_2m_max": [0.0, …] } }`. There is no array of rows to split, so store the whole response and reshape it in the page.

```json site.json
{
  "format": 1,
  "name": "Beijing weather",
  "collections": {
    "weather": { "access": { "read": "anyone" } }
  },
  "sources": {
    "forecast": {
      "url": "https://api.open-meteo.com/v1/forecast?latitude=39.9&longitude=116.4&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=Asia%2FShanghai",
      "schedule": "0 */3 * * *",
      "into": "weather"
    }
  }
}
```

The document's data is `{ value, fetchedAt }`: the response as it came, and when.

```js
collection("weather").watch({}, ({ documents: [latest] }) => {
  if (!latest) return showMessage("The first forecast is on its way.");
  const { value, fetchedAt } = latest.data;
  const { time, temperature_2m_max: high, temperature_2m_min: low } = value.daily;
  const days = time.map((date, i) => ({ date, high: high[i], low: low[i] }));
  render(days, fetchedAt); // show how old the data is
});
```

## An API that needs a key

```json site.json
{
  "format": 1,
  "name": "Open tasks",
  "collections": { "tasks": { "access": { "read": "viewer" } } },
  "sources": {
    "tracker": {
      "url": "https://api.example.com/v1/tasks?state=open",
      "headers": { "Authorization": "Bearer {{secret:TRACKER_TOKEN}}" },
      "schedule": "0 * * * *",
      "into": "tasks",
      "mode": "rows",
      "items": "data",
      "key": "id"
    }
  }
}
```

The owner enters the value of `TRACKER_TOKEN` in the console. It is sent to that host only and nobody can read it back. Until then the source is `waiting`. Never ask for the value in the chat, and never put it in site.json or a page. Remember that whoever may read the collection sees what the API returned.

## When it fails

`get_site` shows each source's state and a message. The last good data stays. Show the page's visitors the data's age rather than an error.
