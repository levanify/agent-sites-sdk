/**
 * Client ID metadata documents: the `client_id` is an https URL, and the JSON found there says what
 * the client is called and where it may be sent back to. better-auth stores and checks the client;
 * fetching is ours, because the URL comes from a stranger.
 */
import {
  type ClientDiscovery,
  type OAuthOptions,
  oauthClientMetadataSchema,
} from "@better-auth/oauth-provider";
import {
  isForbiddenCimdClientMetadataField,
  registerClientMetadataDocument,
} from "@better-auth/oauth-provider/internal";
import { SiteError } from "../errors.ts";
import type { Ports } from "../ports.ts";
import { readText } from "./request.ts";

const DISCOVERY_ID = "cimd";
const REFETCH_AFTER_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 5_000;
/** What a client says about itself is a few names and addresses. */
const MAX_BYTES = 5 * 1024;

/** The part of a registration we use. The rest is dropped, so nothing else can have an effect. */
const REGISTERED = [
  "client_name",
  "redirect_uris",
  "grant_types",
  "response_types",
  "scope",
  "application_type",
  "token_endpoint_auth_method",
  "jwks",
];

export async function readRegistration(request: Request): Promise<string> {
  let given: unknown;
  try {
    given = JSON.parse(await readText(request, MAX_BYTES));
  } catch (error) {
    if (error instanceof SiteError) throw error;
  }
  if (typeof given !== "object" || given === null)
    throw new SiteError("invalid", "Send the client's metadata as a JSON object.");
  // better-auth would fetch it, from inside our network and without the outbound port.
  if ("jwks_uri" in given)
    throw new SiteError("invalid", "jwks_uri is not supported. Send the keys themselves as jwks.");
  return JSON.stringify(
    Object.fromEntries(Object.entries(given).filter(([name]) => REGISTERED.includes(name))),
  );
}

/** A page on a public host, written the one canonical way. The outbound port checks addresses again. */
function isDocumentUrl(clientId: string): boolean {
  if (!URL.canParse(clientId)) return false;
  const url = new URL(clientId);
  return (
    url.href === clientId &&
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.hash &&
    !url.port &&
    url.pathname !== "/" &&
    /^([a-z0-9-]+\.)+[a-z]{2,}$/.test(url.hostname) &&
    !/\.(localhost|local|internal)$/.test(url.hostname)
  );
}

async function fetchDocument(ports: Ports, clientId: string) {
  const response = await ports.outbound(
    new Request(clientId, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }),
  );
  if (response.status !== 200) throw new Error(`status ${response.status}`);
  const document = oauthClientMetadataSchema.parse(JSON.parse(await readText(response, MAX_BYTES)));
  if (document.client_id !== clientId) throw new Error("client_id does not match the URL");
  const forbidden = Object.keys(document).find(isForbiddenCimdClientMetadataField);
  if (forbidden) throw new Error(`must not contain ${forbidden}`);
  const { redirect_uris } = document;
  if (!redirect_uris) throw new Error("redirect_uris is missing");
  return { ...document, redirect_uris };
}

export const metadataDocuments = (ports: Ports): ClientDiscovery => ({
  id: DISCOVERY_ID,
  matches: (clientId) => clientId.startsWith("https://"),
  discoveryMetadata: { client_id_metadata_document_supported: true },
  // For clients that sign in with a key published at `jwks_uri`.
  fetchClientMetadataResource: (input, init) =>
    ports.outbound(new Request(input, { ...init, redirect: "manual" })),
  async resolve(ctx, clientId, existing) {
    // Only a signed-in person reaches the authorize endpoint. Anywhere else, a stranger could use
    // us to send requests, so a client nobody has met yet is simply unknown there.
    if (ctx.path !== "/oauth2/authorize") return existing;
    if (existing && Date.now() - Number(existing.updatedAt) < REFETCH_AFTER_MS) return existing;
    if (!isDocumentUrl(clientId)) return null;
    try {
      const options = ctx.context.getPlugin("oauth-provider")?.options as OAuthOptions<string[]>;
      const { client } = await registerClientMetadataDocument(ctx, options, {
        metadata: await fetchDocument(ports, clientId),
        clientId,
        clientDiscoveryId: DISCOVERY_ID,
        existingClient: existing ?? undefined,
      });
      return client;
    } catch (error) {
      ctx.context.logger.warn(`Client metadata at ${clientId} was refused: ${error}`);
      return null;
    }
  },
});
