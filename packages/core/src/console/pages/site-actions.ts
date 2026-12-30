import { SiteError } from "../../errors.ts";
import { done, redirect, text, unknownForm, type Visit } from "./shared.tsx";

const isVersion = (value: number | undefined): value is number =>
  value !== undefined && Number.isInteger(value) && value > 0;

export async function change(visit: Visit, id: string, form: FormData): Promise<Response> {
  const { services, user, config } = visit;
  const { sites, sources, transfer } = services;
  const here = `/sites/${id}`;
  switch (form.get("do")) {
    case "approve-agent": {
      await sites.approvePublication(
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
        throw unknownForm();
      // As the page showed them: a colleague may have saved or published since.
      await sites.publish(user, id, version, { draft, live: live || null });
      return done(here, "published");
    }
    case "open":
      await sites.share(user, id, { principal: "everyone", role: "viewer" });
      return done(here, "opened");
    case "close":
      await sites.unshare(user, id, "everyone");
      return done(here, "closed");
    case "allow-host":
      await sites.setHostApproval(user, id, text(form, "host", "the host"), true);
      return done(here, "allowed");
    case "remove-host":
      await sites.setHostApproval(user, id, text(form, "host", "the host"), false);
      return done(here, "blocked");
    case "refresh": {
      const status = await sources.refresh(user, id, text(form, "source", "the source"));
      return done(here, status.state === "ok" ? "refreshed" : "refresh-failed");
    }
    case "secret":
      await sources.setSecret(user, id, {
        name: text(form, "name", "the name of the secret"),
        host: text(form, "host", "the host it is for"),
        value: text(form, "value", "the value of the secret"),
      });
      return done(here, "secret");
    case "delete-secret":
      await sources.deleteSecret(user, id, text(form, "name", "the name of the secret"));
      return done(here, "secret-deleted");
    case "rename": {
      const renamed = await sites.rename(user, id, {
        name: text(form, "name", "a name"),
        // Editors get no address field; only the owner may change it.
        ...(form.has("slug") && { slug: text(form, "slug", "an address") }),
      });
      // `here` may be the old address.
      return done(`/sites/${renamed.id}`, "renamed");
    }
    case "trash":
      await sites.trash(user, id);
      return done("/trash", "trashed");
    case "download": {
      const { url } = await transfer.createDownload(user, id, {
        includeData: form.get("data") === "yes",
      });
      if (new URL(url).origin !== config.appOrigin)
        throw new SiteError("upstream", "The download link was not for this server.");
      return redirect(url);
    }
    default:
      throw unknownForm();
  }
}
