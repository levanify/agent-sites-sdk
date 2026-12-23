/**
 * Where `wanted` starts in `text`, for the first `limit` places. Knuth-Morris-Pratt, which reads the
 * text once: `indexOf` and `includes` can take minutes on repetitive text. Use this when someone
 * else chooses both the text and what to look for.
 */
export function find(text: string, wanted: string, limit: number): number[] {
  if (wanted.length > text.length) return [];
  // For each start of `wanted`, how much of it could already be the start of another match.
  const overlap = new Int32Array(wanted.length);
  const extend = (matched: number, code: number) => {
    while (matched && wanted.charCodeAt(matched) !== code) matched = overlap[matched - 1] as number;
    return wanted.charCodeAt(matched) === code ? matched + 1 : 0;
  };
  for (let i = 1; i < wanted.length; i++)
    overlap[i] = extend(overlap[i - 1] as number, wanted.charCodeAt(i));

  const found: number[] = [];
  for (let i = 0, matched = 0; i < text.length && found.length < limit; i++) {
    matched = extend(matched, text.charCodeAt(i));
    if (matched === wanted.length) found.push(i + 1 - matched);
  }
  return found;
}
