/** A stand-in for Agent Access: what its API and its sign-in answer, over people kept in memory. */
import type {
  Api,
  Identity,
  Listed,
  OrganizationRole,
  Principal,
  Rules,
  Scope,
} from "@agent-access/client";
import type { Config } from "../src/ports.ts";
import { httpsConfig } from "./http-support.ts";

export const ACCESS = "https://access.example.com";
const settings = { url: ACCESS, id: "sites", secret: "secret-of-sites" };
export const accessConfig: Config = { ...httpsConfig, ownerKey: "", access: settings };

interface Organization {
  name: string;
  people: Map<string, OrganizationRole>;
  rules: Rules;
}
interface Token {
  person: string;
  organization: string;
  scopes: Scope[];
}

export function fakeAccess() {
  const organizations = new Map<string, Organization>();
  const groups = new Map<string, { organization: string; people: string[] }>();
  /** Invited from outside, and by now accepted. */
  const invites = new Map<string, { organization: string; person: string }>();
  const people = new Map<string, { signedOutAt: string | null }>();
  const tokens = new Map<string, Token>();
  const codes = new Map<string, { person: string; nonce: string }>();
  const state = { reachable: true, asked: [] as string[] };

  function identity(id: string, only?: string): Identity | null {
    const person = people.get(id);
    if (!person) return null;
    const mine = [...organizations].filter(
      ([key, { people }]) => people.has(id) && (!only || key === only),
    );
    const inside = (organization: string) => mine.some(([key]) => key === organization);
    return {
      person: {
        id,
        name: id[0]?.toUpperCase() + id.slice(1),
        email: `${id}@example.com`,
        confirmed: true,
      },
      organizations: mine.map(([key, { name, people, rules }]) => ({
        ...{ id: key, name, rules },
        role: people.get(id) as OrganizationRole,
      })),
      principals: [
        ...(only ? [] : [`person:${id}` as const]),
        ...mine.flatMap(([key]): Principal[] => [`organization:${key}`, `member:${key}:${id}`]),
        ...[...groups]
          .filter(([, group]) => group.people.includes(id) && inside(group.organization))
          .map(([key]): Principal => `group:${key}`),
        ...[...invites]
          .filter(([, invite]) => invite.person === id && !only)
          .map(([key]): Principal => `invite:${key}`),
      ],
      signedOutAt: person.signedOutAt,
    };
  }

  function listed(principal: Principal): Listed {
    const [kind, first = "", second = ""] = principal.split(":");
    const base = { principal, detail: "", waiting: false, organization: null };
    const name = (id: string) => identity(id)?.person.name ?? "Deleted account";
    if (kind === "member")
      return { ...base, kind: "person", name: name(second), organization: first };
    if (kind === "group")
      return { ...base, kind, name: first, organization: groups.get(first)?.organization ?? null };
    if (kind === "organization")
      return { ...base, kind, name: organizations.get(first)?.name ?? "", organization: first };
    if (kind === "invite") {
      const invite = invites.get(first);
      return {
        ...base,
        kind,
        name: name(invite?.person ?? ""),
        organization: invite?.organization ?? null,
      };
    }
    return { ...base, kind: kind === "everyone" ? kind : "person", name: name(first) };
  }

  const refuse = (status: number, code: string) =>
    Response.json({ error: { code, message: `Refused: ${code}` } }, { status });

  async function answer(operation: string, input: never): Promise<Response> {
    switch (operation) {
      case "identity": {
        const found = identity((input as Api["identity"]["input"]).person);
        return found ? Response.json(found) : refuse(404, "not_found");
      }
      case "agent": {
        const token = tokens.get((input as Api["agent"]["input"]).token);
        const found = token && identity(token.person, token.organization);
        if (!found?.organizations.length) return refuse(404, "not_found");
        const { scopes, organization } = token as Token;
        return Response.json({
          ...found,
          scopes,
          organization,
          agent: { id: "conn_1", name: "Codex" },
        });
      }
      case "describe":
        return Response.json((input as Api["describe"]["input"]).principals.map(listed));
      case "rules": {
        const { organization } = input as Api["rules"]["input"];
        return Response.json(organizations.get(organization)?.rules);
      }
      case "invite": {
        const { organization, email } = input as Api["invite"]["input"];
        const person = email.split("@")[0] ?? "";
        const inside = organizations.get(organization)?.people.has(person);
        if (inside)
          return Response.json({ listed: listed(`member:${organization}:${person}`), url: null });
        const id = `inv${invites.size + 1}`;
        invites.set(id, { organization, person });
        return Response.json({
          listed: listed(`invite:${id}`),
          url: `${ACCESS}/invitations/${id}`,
        });
      }
      default:
        return refuse(400, "invalid");
    }
  }

  return {
    organizations,
    groups,
    people,
    tokens,
    state,
    addPerson: (...ids: string[]) => ids.map((id) => people.set(id, { signedOutAt: null })),
    addOrganization(id: string, members: Record<string, OrganizationRole>) {
      const rules = { shareOutside: true, sharePublicly: true };
      organizations.set(id, {
        name: id.toUpperCase(),
        people: new Map(Object.entries(members)),
        rules,
      });
    },
    /** Both what our server asks and where a browser is sent to. */
    async fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (!state.reachable) throw new TypeError("fetch failed");
      if (url.pathname.startsWith("/v1/")) {
        const operation = url.pathname.slice(4);
        state.asked.push(operation);
        return answer(operation, (await request.json()) as never);
      }
      if (url.pathname === "/oauth2/authorize") {
        const person = /person=(\w+)/.exec(request.headers.get("cookie") ?? "")?.[1];
        if (!person) return new Response("Sign in to Agent Access");
        const code = `code${codes.size + 1}`;
        codes.set(code, { person, nonce: url.searchParams.get("nonce") ?? "" });
        const back = new URL(url.searchParams.get("redirect_uri") ?? "");
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state") ?? "");
        return new Response(null, { status: 303, headers: { location: back.href } });
      }
      if (url.pathname === "/oauth2/token") {
        const { person, nonce } = codes.get(String((await request.formData()).get("code"))) ?? {};
        const claims = { iss: ACCESS, aud: settings.id, sub: person, nonce, exp: 9_999_999_999 };
        return Response.json({ id_token: `x.${btoa(JSON.stringify(claims))}.x` });
      }
      return new Response("Not found", { status: 404 });
    },
  };
}
