import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { Cause, Effect, Result } from "effect";
import packageJson from "../package.json" with { type: "json" };
import * as commands from "./commands.ts";
import { CliError, EXIT, failed, usage } from "./errors.ts";
import { noColour } from "./settings.ts";

const HELP = `agent-sites ${packageJson.version}: move sites between folders and any Agent Sites server

  login <server>                 Save a key, from the server's Agents page
  list                           Sites you can open
  create <folder>                New site from a folder, or from a starter if it is empty
         [--name <name>] [--starter blank|tracker]
  pull <site> [folder]           Get a site's newest version to edit here
         [--data]                Also get its data, to read
  push [folder]                  Save the folder as a new draft version
         [--message <text>] [--publish]
  validate [folder]              Look for problems without sending anything
  export <site> [file]           Files and data as one .tar.gz
  import <what>                  New site from an export, a folder of built files or one .html page
         [--name <name>] [--data <file.json|file.csv> --collection <name>]
  move <site> --to <server>      Copy a site to another server, data included, and compare
         [--name <name>]
  plugin <server> <folder>       Write an agent plugin that connects to that server

  <site> is an id, a slug or a link.

  --server <url>   Use this server (default: the one the folder came from, or the last sign-in)
  --json           Print one JSON object
  --help, --version

  AGENT_SITES_URL and AGENT_SITES_KEY sign in without a saved key.
  Exit codes: 0 done, 1 failed, 2 wrong usage, 3 conflict, 4 not signed in.`;

const OPTIONS = {
  server: { type: "string" },
  name: { type: "string" },
  starter: { type: "string" },
  message: { type: "string", short: "m" },
  collection: { type: "string" },
  to: { type: "string" },
  publish: { type: "boolean" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

type Values = Result.Result.Success<ReturnType<typeof parse>>["values"];

interface Command {
  /** Names of the arguments that must be there, then how many more may be. */
  needs: string[];
  optional?: number;
  options: (keyof Values)[];
  run(args: string[], values: Values): Effect.Effect<commands.Output, CliError>;
}

const COMMANDS: Record<string, Command> = {
  login: {
    needs: ["server"],
    options: [],
    run: ([server = ""]) => commands.login(server, askKey),
  },
  list: { needs: [], options: ["server"], run: (_, values) => commands.list(values) },
  create: {
    needs: ["folder"],
    options: ["server", "name", "starter"],
    run: ([folder = ""], values) => commands.create(folder, values),
  },
  pull: {
    needs: ["site"],
    optional: 1,
    options: ["server", "data"],
    run: ([site = "", folder], values) =>
      commands.pull(site, folder, { server: values.server, data: values.data === true }),
  },
  push: {
    needs: [],
    optional: 1,
    options: ["message", "publish"],
    run: ([folder = "."], values) => commands.push(folder, values),
  },
  validate: {
    needs: [],
    optional: 1,
    options: [],
    run: ([folder = "."]) => commands.validate(folder),
  },
  export: {
    needs: ["site"],
    optional: 1,
    options: ["server"],
    run: ([site = "", file], values) => commands.exportSite(site, file, values),
  },
  import: {
    needs: ["what"],
    options: ["server", "name", "data", "collection"],
    run: ([what = ""], values) =>
      commands.importSite(what, { ...values, data: values.data as string | undefined }),
  },
  move: {
    needs: ["site"],
    options: ["server", "to", "name"],
    run: ([site = ""], { to, ...values }) =>
      to
        ? commands.move(site, { ...values, to })
        : Effect.fail(usage("Say where to: agent-sites move <site> --to <server>")),
  },
  plugin: {
    needs: ["server", "folder"],
    options: [],
    run: ([server = "", folder = ""]) => commands.plugin(server, folder),
  },
};

function parse(args: string[], command: string | undefined) {
  // `pull --data` is a switch; `import --data <file>` takes a file.
  const data = { type: command === "import" ? "string" : "boolean" } as const;
  return Result.try({
    try: () => parseArgs({ args, allowPositionals: true, options: { ...OPTIONS, data } }),
    catch: (error) => usage((error as Error).message),
  });
}

const main = Effect.fn("main")(function* (argv: string[]) {
  const name = argv.find((arg) => !arg.startsWith("-"));
  const { values, positionals } = yield* Effect.fromResult(parse(argv, name));
  const json = values.json === true;
  if (values.version)
    return { json, output: { text: packageJson.version, json: packageJson.version } };
  if (values.help || !name) return { json: false, output: { text: HELP, json: null } };

  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command) return yield* usage(`There is no command "${name}". See: agent-sites --help`);
  // An option before the command would be read as part of it, so take the command out by name.
  const args = positionals.filter((_, index) => index !== positionals.indexOf(name));
  const { needs, optional = 0, options } = command;
  if (args.length < needs.length)
    return yield* usage(`Missing <${needs[args.length]}>. See: agent-sites --help`);
  if (args.length > needs.length + optional)
    return yield* usage(`Unexpected "${args[needs.length + optional]}". See: agent-sites --help`);
  const extra = (Object.keys(values) as (keyof Values)[]).find(
    (option) => option !== "json" && !options.includes(option),
  );
  if (extra) return yield* usage(`"${name}" has no option --${extra}. See: agent-sites --help`);
  return { json, output: yield* command.run(args, values) };
});

/** Typed keys are not shown. A pipe works too: agent-sites login <server> < key.txt */
const askKey = (origin: string) => {
  const { stdin, stderr } = process;
  if (!stdin.isTTY)
    return Effect.tryPromise({
      try: () => text(stdin),
      catch: (error) => failed((error as Error).message),
    });
  return Effect.callback<string>((resume) => {
    stderr.write(`Make a key at ${origin}/connect and paste it here (it will not show): `);
    const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
    const prompt = createInterface({ input: stdin, output: silent, terminal: true });
    // Ctrl-C and Ctrl-D end it without an answer. Only the first answer counts.
    prompt.on("close", () => {
      stderr.write("\n");
      resume(Effect.succeed(""));
    });
    prompt.question("", (answer) => {
      resume(Effect.succeed(answer));
      prompt.close();
    });
  });
};

const args = process.argv.slice(2);

const showFailure = Effect.fn("showFailure")(function* (cause: Cause.Cause<CliError>) {
  const error = Cause.squash(cause);
  const { code, message, details } = error instanceof CliError ? error : failed(String(error));
  const plain = !process.stderr.isTTY || (yield* Effect.orDie(noColour));
  process.exitCode = EXIT[code];
  if (args.includes("--json"))
    process.stdout.write(`${JSON.stringify({ error: { code, message, ...details } }, null, 2)}\n`);
  else process.stderr.write(`${plain ? "Error:" : "\u001b[31mError:\u001b[39m"} ${message}\n`);
});

await Effect.runPromise(
  main(args).pipe(
    Effect.flatMap(({ output, json }) =>
      Effect.sync(() => {
        process.stdout.write(`${json ? JSON.stringify(output.json, null, 2) : output.text}\n`);
      }),
    ),
    Effect.catchCause(showFailure),
  ),
);
