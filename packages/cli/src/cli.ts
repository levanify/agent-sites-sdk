import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import packageJson from "../package.json" with { type: "json" };
import * as commands from "./commands.ts";
import { CliError, EXIT, UsageError } from "./errors.ts";

const HELP = `agent-sites ${packageJson.version}: move sites between folders and any Agent Sites server

  login <server>                 Save an API key, made on the server's Connect page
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

type Values = ReturnType<typeof parse>["values"];

interface Command {
  /** Names of the arguments that must be there, then how many more may be. */
  needs: string[];
  optional?: number;
  options: (keyof Values)[];
  run(args: string[], values: Values): Promise<commands.Output>;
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
    run: ([site = ""], { to, ...values }) => {
      if (!to) throw new UsageError("Say where to: agent-sites move <site> --to <server>");
      return commands.move(site, { ...values, to });
    },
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
  try {
    return parseArgs({ args, allowPositionals: true, options: { ...OPTIONS, data } });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

async function main(argv: string[]): Promise<{ output: commands.Output; json: boolean }> {
  const name = argv.find((arg) => !arg.startsWith("-"));
  const { values, positionals } = parse(argv, name);
  const json = values.json === true;
  if (values.version)
    return { json, output: { text: packageJson.version, json: packageJson.version } };
  if (values.help || !name) return { json: false, output: { text: HELP, json: null } };

  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command) throw new UsageError(`There is no command "${name}". See: agent-sites --help`);
  // An option before the command would be read as part of it, so take the command out by name.
  const args = positionals.filter((_, index) => index !== positionals.indexOf(name));
  const { needs, optional = 0, options } = command;
  if (args.length < needs.length)
    throw new UsageError(`Missing <${needs[args.length]}>. See: agent-sites --help`);
  if (args.length > needs.length + optional)
    throw new UsageError(`Unexpected "${args[needs.length + optional]}". See: agent-sites --help`);
  const extra = (Object.keys(values) as (keyof Values)[]).find(
    (option) => option !== "json" && !options.includes(option),
  );
  if (extra) throw new UsageError(`"${name}" has no option --${extra}. See: agent-sites --help`);
  return { json, output: await command.run(args, values) };
}

/** Typed keys are not shown. A pipe works too: agent-sites login <server> < key.txt */
async function askKey(origin: string): Promise<string> {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) {
    let text = "";
    for await (const chunk of stdin) text += chunk;
    return text;
  }
  stderr.write(`Make a key at ${origin}/connect and paste it here (it will not show): `);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const prompt = createInterface({ input: stdin, output: silent, terminal: true });
  return new Promise((resolve) => {
    // Ctrl-C and Ctrl-D end it without an answer.
    prompt.on("close", () => {
      stderr.write("\n");
      resolve("");
    });
    prompt.question("", (answer) => {
      resolve(answer);
      prompt.close();
    });
  });
}

const colour = process.stderr.isTTY && !process.env.NO_COLOR;
const red = (text: string) => (colour ? `\u001b[31m${text}\u001b[39m` : text);

const args = process.argv.slice(2);
try {
  const { output, json } = await main(args);
  console.log(json ? JSON.stringify(output.json, null, 2) : output.text);
} catch (error) {
  const known = error instanceof CliError;
  const { code, message, details } = known
    ? error
    : { code: "failed" as const, message: (error as Error).message, details: {} };
  if (args.includes("--json"))
    console.log(JSON.stringify({ error: { code, message, ...details } }, null, 2));
  else console.error(`${red("Error:")} ${message}`);
  process.exitCode = EXIT[code];
}
