/**
 * Joins the JavaScript modules of a page into one script. Chats let a preview run inline scripts,
 * but not load a module from anywhere, not even from a data: address.
 *
 * Unlike in a browser, an import keeps the value that it had when the other module had run.
 */
import { parse } from "es-module-lexer/js";
import { resolvePath } from "./shared.ts";

/** `run` runs a module once. `chain` are the modules waiting for it, so that a circle ends. */
const RUNTIME = `const __modules = {};
const __preview = {
  running: {},
  run(path, chain) {
    const known = this.running[path];
    if (known) return chain.includes(path) ? known.exports : known.done;
    if (!Object.hasOwn(__modules, path))
      return Promise.reject(new Error("The preview cannot load " + path));
    const exports = {};
    const module = this.running[path] = { exports };
    module.done = __modules[path].call(undefined, exports, (next) => this.run(next, [...chain, path]))
      .then(() => exports);
    return module.done;
  },
  export(exports, getters) {
    for (const [name, get] of Object.entries(getters))
      Object.defineProperty(exports, name, { get, enumerable: true, configurable: true });
  },
};`;

interface Edit {
  start: number;
  end: number;
  text: string;
}

const NAME = "[^\\s,{}*]+";
const CLAUSE = new RegExp(
  `^(?:(${NAME})\\s*,?\\s*)?(?:\\*\\s*as\\s+(${NAME})|\\{([^}]*)\\})?$`,
  "u",
);

/** `a, b as c` as pairs of the name outside and the name inside. */
const pairs = (list: string) =>
  list
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const [from = "", to = from] = item.split(/\s+as\s+/);
      return [from, to] as const;
    });

function convert(source: string, path: string): { code: string; needs: string[] } {
  const [imports, exports] = parse(source, path);
  const edits: Edit[] = [];
  const start: string[] = [];
  const getters: string[] = [];
  const needs = new Set<string>();
  const key = (name: string) => JSON.stringify(name.replace(/^(["'])(.*)\1$/, "$2"));
  const target = (specifier: string) => {
    const found = resolvePath(specifier, `/${path}`, { bare: false });
    if (found) needs.add(found.slice(1));
    return JSON.stringify(found?.slice(1) ?? specifier);
  };
  const reexports = new Set<number>();

  for (const [index, { n, s, ss, se, d }] of imports.entries()) {
    if (d === -2) {
      edits.push({ start: ss, end: se, text: `({ url: ${JSON.stringify(`/${path}`)} })` });
      continue;
    }
    if (d >= 0) {
      const argument = source.slice(d + 1, se - 1);
      edits.push({
        start: ss,
        end: se,
        text: n === undefined ? `__import(${argument})` : `__import(${target(n)})`,
      });
      continue;
    }
    edits.push({ start: ss, end: se, text: "" });
    const from = target(n ?? "");
    const isExport = source.startsWith("export", ss);
    const clause = source
      .slice(ss + 6, s - 1)
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, " ")
      .trim()
      .replace(/\s*\bfrom$/, "")
      .trim();
    const module = `__m${index}`;
    start.push(`const ${module} = await __load(${from});`);
    if (isExport) reexports.add(ss);
    if (isExport && clause === "*") {
      start.push(
        `for (const name of Object.keys(${module})) if (name !== "default" && !Object.hasOwn(__exports, name)) __preview.export(__exports, { [name]: () => ${module}[name] });`,
      );
      continue;
    }
    const [, single, all, list] = CLAUSE.exec(clause) ?? [];
    if (isExport) {
      if (all) getters.push(`${key(all)}: () => ${module}`);
      for (const [outer, inner] of pairs(list ?? ""))
        getters.push(`${key(inner)}: () => ${module}[${key(outer)}]`);
      continue;
    }
    if (single) start.push(`const ${single} = ${module}.default;`);
    if (all) start.push(`const ${all} = ${module};`);
    if (list?.trim())
      start.push(
        `const { ${pairs(list)
          .map(([outer, inner]) => `${key(outer)}: ${inner}`)
          .join(", ")} } = ${module};`,
      );
  }

  const cut = new Set<number>();
  for (const { n, ln, ss } of exports) {
    if (reexports.has(ss)) continue;
    if (ln !== undefined) getters.push(`${key(n)}: () => ${ln}`);
    if (cut.has(ss)) continue;
    cut.add(ss);
    const statement = source.slice(ss);
    const list = /^export\s*\{[^}]*\}/.exec(statement);
    const byDefault = /^export\s+default\b/.exec(statement);
    const [removed] = list ?? byDefault ?? /^export\s+/.exec(statement) ?? [""];
    edits.push({
      start: ss,
      end: ss + removed.length,
      text: byDefault && ln === undefined ? "__exports.default =" : list ? ";" : "",
    });
  }

  let code = source;
  for (const { start: at, end, text } of edits.sort((a, b) => b.start - a.start))
    code = code.slice(0, at) + text + code.slice(end);
  return {
    code: `"use strict"; const __import = (to) => __load(to);
${getters.length ? `__preview.export(__exports, { ${getters.join(", ")} });` : ""}
${start.join("\n")}
${code}`,
    needs: [...needs],
  };
}

/**
 * Classic scripts that run these modules in order. A script for each, so that one with a mistake in
 * it stops only what needs it. `inline` are scripts written in the page itself, by a path of their own.
 */
export function joinModules(
  entries: string[],
  inline: ReadonlyMap<string, string>,
  read: (path: string) => string | undefined,
): string[] {
  const done = new Map<string, string>();
  const todo = [...entries];
  for (let path = todo.pop(); path !== undefined; path = todo.pop()) {
    if (done.has(path)) continue;
    const source = inline.get(path) ?? read(path);
    if (source === undefined) continue;
    try {
      const { code, needs } = convert(source, path);
      done.set(
        path,
        `__modules[${JSON.stringify(path)}] = async function (__exports, __load) {\n${code}\n};`,
      );
      todo.push(...needs);
    } catch {
      // As it is, for the browser to say what is wrong with it.
      done.set(path, source);
    }
  }
  const run = `(async () => {
  for (const path of ${JSON.stringify(entries)})
    await __preview.run(path, []).catch((error) => { reportError(error); });
})();`;
  return [RUNTIME, ...done.values(), run];
}
