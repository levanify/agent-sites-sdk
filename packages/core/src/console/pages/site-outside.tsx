import type { SourceStatus } from "../../contracts.ts";
import { Field } from "../layout.tsx";
import { Act, Section, When } from "./shared.tsx";
import { declaredHosts, missingSecrets, type Props } from "./site-loaded.ts";

export function Sources({ page, visit }: Props) {
  const { sources, secrets } = page;
  const missing = missingSecrets(page);
  return (
    <Section id="sources" title="Sources">
      <p class="prose quiet">
        {sources.length
          ? "Data this server fetches for the site."
          : "This site fetches nothing from other servers on a schedule."}
      </p>
      <ul class="list">
        {sources.map((source) => (
          <li>
            <div class="stack tight">
              <h3>{source.name}</h3>
              <p>
                <SourceState source={source} now={visit.now} />
              </p>
              {source.message && source.state !== "waiting" && <small>{source.message}</small>}
            </div>
            <Act action="refresh" values={{ source: source.name }} label={`Refresh ${source.name}`}>
              Refresh now
            </Act>
          </li>
        ))}
      </ul>
      {secrets && (secrets.length > 0 || missing.length > 0 || sources.length > 0) && (
        <>
          <h3 id="secrets">Secrets</h3>
          <p class="prose quiet">
            Keys the sources use. Each is sent to one host only, and nobody can read it back: not
            you, not an agent, not the page.
          </p>
          {missing.map((secret) => (
            <SecretForm {...secret} />
          ))}
          <ul class="list">
            {secrets.map((secret) => (
              <li>
                <div>
                  <h3>{secret.name}</h3>
                  <small>
                    For {secret.host}, entered <When at={secret.createdAt} now={visit.now} />
                  </small>
                </div>
                <Act
                  action="delete-secret"
                  values={{ name: secret.name }}
                  look="text"
                  label={`Delete ${secret.name}`}
                  confirm={`Delete ${secret.name}? Sources that use it stop working until you enter it again.`}
                >
                  Delete
                </Act>
                <details class="wide">
                  <summary>Replace {secret.name}</summary>
                  <div class="inside">
                    <SecretForm name={secret.name} host={secret.host} />
                  </div>
                </details>
              </li>
            ))}
          </ul>
          <details>
            <summary>Add another secret</summary>
            <div class="inside">
              <SecretForm />
            </div>
          </details>
        </>
      )}
    </Section>
  );
}

function SourceState({ source, now }: { source: SourceStatus; now: Date }) {
  const next = source.nextRunAt && (
    <>
      {" "}
      Next: <When at={source.nextRunAt} now={now} />.
    </>
  );
  const last = source.lastRunAt && <When at={source.lastRunAt} now={now} />;
  switch (source.state) {
    case "never_run":
      return <>Has not run yet.{next}</>;
    case "ok":
      return (
        <>
          <span class="live">Working.</span> Refreshed {last}.{next}
        </>
      );
    case "failed":
      return (
        <>
          <span class="failed">Failed</span> {last}.{next}
        </>
      );
    case "waiting":
      return <>Waiting for a secret.</>;
  }
}

/** With a name it is for one secret, whose name and host are not up for editing. */
export function SecretForm({ name, host }: { name?: string; host?: string }) {
  return (
    <form method="post" class="stack" id={name && `secret-${name}`}>
      {name ? (
        <>
          <input type="hidden" name="name" value={name} />
          <input type="hidden" name="host" value={host} />
        </>
      ) : (
        <>
          <Field
            label="Name"
            name="name"
            id="new-secret-name"
            required
            pattern="[A-Z][A-Z0-9_]*"
            autocomplete="off"
            hint="As site.json refers to it, such as WEATHER_KEY."
          />
          <Field
            label="Host"
            name="host"
            id="new-secret-host"
            required
            autocomplete="off"
            hint="The only server it is sent to, such as api.example.com."
          />
        </>
      )}
      <Field
        label={name ? `${name} for ${host}` : "Value"}
        name="value"
        id={`value-${name ?? "new"}`}
        type="password"
        required
        autocomplete="off"
      />
      <button type="submit" name="do" value="secret" class="main">
        Save secret
      </button>
    </form>
  );
}

export function Hosts({ page }: Props) {
  const { site, approved } = page;
  const hosts = [...new Set([...declaredHosts(page), ...approved])];
  const owner = site.role === "owner";
  return (
    <Section id="hosts" title="Outside hosts">
      <p class="prose quiet">
        {hosts.length
          ? "Servers the page loads things from, such as maps or fonts. Browsers block all others."
          : "The page loads nothing from other servers."}
      </p>
      <ul class="list">
        {hosts.map((host) => {
          const allowed = approved.includes(host);
          return (
            <li>
              <div>
                <h3>{host}</h3>
                <small>{allowed ? "Allowed" : "Blocked until the owner allows it"}</small>
              </div>
              {owner && (
                <Act
                  action={allowed ? "remove-host" : "allow-host"}
                  values={{ host }}
                  look={allowed ? "text" : undefined}
                  label={`${allowed ? "Remove" : "Allow"} ${host}`}
                  confirm={
                    allowed
                      ? `Stop the page loading from ${host}? Parts of it may break.`
                      : undefined
                  }
                >
                  {allowed ? "Remove" : "Allow"}
                </Act>
              )}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
