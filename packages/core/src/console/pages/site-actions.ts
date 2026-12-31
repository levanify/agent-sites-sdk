import { Effect } from "effect";
import { Sites, Sources, Transfer } from "../../contracts.ts";
import { refuse } from "../../errors.ts";
import { done, redirect, text, unknownForm, type Visit } from "./shared.tsx";

const isVersion = (value: number | undefined): value is number =>
  value !== undefined && Number.isInteger(value) && value > 0;

export const change = Effect.fnUntraced(function* (visit: Visit, id: string, form: FormData) {
  const { user, config } = visit;
  const sites = yield* Sites;
  const sources = yield* Sources;
  /** A field that has to be filled in. `what` is how a person would call it. */
  const field = (name: string, what: string) => Effect.fromResult(text(form, name, what));
  const here = `/sites/${id}`;
  switch (form.get("do")) {
    case "approve-agent": {
      yield* sites.approvePublication(
        user,
        id,
        Number(form.get("version")),
        Number(form.get("live")) || null,
        String(form.get("address")),
      );
      return done(here, "approved");
    }
    case "publish": {
      const [version, draft, live] = ["version", "draft", "live"].map((name) =>
        Number(form.get(name) ?? Number.NaN),
      );
      if (!isVersion(version) || !isVersion(draft) || !(live === 0 || isVersion(live)))
        return yield* unknownForm();
      // As the page showed them: a colleague may have saved or published since.
      yield* sites.publish(user, id, version, { draft, live: live || null });
      return done(here, "published");
    }
    case "open":
      yield* sites.share(user, id, { principal: "everyone", role: "viewer" });
      return done(here, "opened");
    case "close":
      yield* sites.unshare(user, id, "everyone");
      return done(here, "closed");
    case "allow-host":
      yield* sites.setHostApproval(user, id, yield* field("host", "the host"), true);
      return done(here, "allowed");
    case "remove-host":
      yield* sites.setHostApproval(user, id, yield* field("host", "the host"), false);
      return done(here, "blocked");
    case "refresh": {
      const status = yield* sources.refresh(user, id, yield* field("source", "the source"));
      return done(here, status.state === "ok" ? "refreshed" : "refresh-failed");
    }
    case "secret":
      yield* sources.setSecret(user, id, {
        name: yield* field("name", "the name of the secret"),
        host: yield* field("host", "the host it is for"),
        value: yield* field("value", "the value of the secret"),
      });
      return done(here, "secret");
    case "delete-secret":
      yield* sources.deleteSecret(user, id, yield* field("name", "the name of the secret"));
      return done(here, "secret-deleted");
    case "rename": {
      const renamed = yield* sites.rename(user, id, {
        name: yield* field("name", "a name"),
        // Editors get no address field; only the owner may change it.
        ...(form.has("slug") && { slug: yield* field("slug", "an address") }),
      });
      // `here` may be the old address.
      return done(`/sites/${renamed.id}`, "renamed");
    }
    case "trash":
      yield* sites.trash(user, id);
      return done("/trash", "trashed");
    case "download": {
      const { url } = yield* (yield* Transfer).createDownload(user, id, {
        includeData: form.get("data") === "yes",
      });
      if (new URL(url).origin !== config.appOrigin)
        return yield* refuse("upstream", "The download link was not for this server.");
      return redirect(url);
    }
    default:
      return yield* unknownForm();
  }
});
