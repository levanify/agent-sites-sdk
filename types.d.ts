/**
 * Parsed JSON is `unknown` here, not `any`: `any` switches the type checker off for everything it
 * touches. Check what comes from outside with a Schema. Say what our own rows hold with `as`.
 */
interface JSON {
  parse(text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown): unknown;
}
interface Body {
  json(): Promise<unknown>;
}
