import { CITIES } from "./cities.js";
import { trip } from "./store.js";

/** WMO weather codes, as Open-Meteo uses them. */
const WORDS = [
  [[0], "Clear"],
  [[1, 2], "Some cloud"],
  [[3], "Overcast"],
  [[45, 48], "Fog"],
  [[51, 53, 55, 56, 57], "Drizzle"],
  [[61, 66, 80], "Light rain"],
  [[63, 81], "Rain"],
  [[65, 67, 82], "Heavy rain"],
  [[71, 73, 75, 77, 85, 86], "Snow"],
  [[95, 96, 99], "Thunderstorms"],
];
const words = (code) => WORDS.find(([codes]) => codes.includes(code))?.[1] ?? "";
const degrees = (value) => `${Math.round(value)}°`.replace("-", "−").replace("−0°", "0°");

function rowFor(city) {
  const away = (row) => Math.abs(row.longitude - CITIES[city].longitude);
  return trip.weather.filter((row) => away(row) < 1).sort((a, b) => away(a) - away(b))[0];
}

export function weatherNow(city) {
  const current = rowFor(city)?.current;
  return current && { temperature: degrees(current.temperature_2m), words: words(current.weather_code) };
}

/** Null when the day is outside the 16-day forecast. */
export function forecast(city, date) {
  const daily = rowFor(city)?.daily;
  const i = daily?.time.indexOf(date) ?? -1;
  if (i < 0 || daily.temperature_2m_max[i] === null) return null;
  const rain = daily.precipitation_probability_max[i];
  return [
    `${degrees(daily.temperature_2m_min[i])} to ${degrees(daily.temperature_2m_max[i])}`,
    words(daily.weather_code[i]).toLowerCase(),
    rain >= 20 && `${rain}% chance of rain`,
  ]
    .filter(Boolean)
    .join(", ");
}
