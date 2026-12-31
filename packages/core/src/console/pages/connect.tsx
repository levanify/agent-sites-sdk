import { Effect } from "effect";
import { People } from "../../people.ts";
import { Copy, htmlPage } from "../layout.tsx";
import { AgentInstructions } from "./agents.tsx";
import { type PageHandler, Section, unknownForm } from "./shared.tsx";

/** How to connect an agent. Which ones are connected, and keys, are Agent Access's. */
export const connectPage: PageHandler = Effect.fn("console.connect")(function* (
  { user, viewer, config },
  form,
) {
  if (form) return yield* unknownForm();
  const connecting = yield* (yield* People).connecting(user.identity);
  const { address, page, key } = connecting;
  return htmlPage({
    title: "Agents",
    user: viewer,
    tab: "connect",
    children: (
      <>
        <div class="stack prose">
          <h1>Connect an agent</h1>
          <p>
            Every agent connects to the same address and works on the same sites. It can do what you
            allow and never more than you can do yourself.
          </p>
          <Copy text={address} label="the address of this server" />
        </div>
        <Section id="agents" title="How to connect">
          <AgentInstructions appOrigin={config.appOrigin} connecting={connecting} />
        </Section>
        {page && (
          <Section id="connections" title="Your agents">
            <p class="prose">
              See what each of them may do, and disconnect it. For the command line and for scripts,
              which cannot sign in through a browser, make a key there.
            </p>
            <a class="button" href={page}>
              Open your agents
            </a>
          </Section>
        )}
        {key && (
          <Section id="key" title="Your key">
            <p class="prose">
              For the command line and for scripts. Send it as <code>Authorization: Bearer</code>.
              Anyone who has it can do with your sites what an agent can. A new owner key makes this
              one useless.
            </p>
            <details>
              <summary>Show the key</summary>
              <div class="inside">
                <Copy text={key} label="the key" />
              </div>
            </details>
          </Section>
        )}
      </>
    ),
  });
});
