import type { Access, AccessLevel } from "@agent-sites/format";
import { attribute } from "../actors.ts";
import type { CanAccess, DataContext } from "../contracts.ts";
import { refuse } from "../errors.ts";
import { atLeast } from "../who.ts";

type Who = Pick<DataContext, "actor" | "membership">;

/** Also true for the host itself, which runs what an editor declared. */
export const isEditor = ({ actor, membership }: Who) =>
  actor.kind === "system" || atLeast(membership, "editor");

/** `authorId` is null when there is no document yet, which is why `author` then means `anyone`. */
export const canAccess: CanAccess = (level, who, authorId) => {
  if (isEditor(who)) return true;
  switch (level) {
    case "anyone":
      return true;
    case "signed-in":
      return who.actor.kind === "user" || who.actor.kind === "agent";
    case "viewer":
      return who.membership !== null;
    case "author":
      return authorId === null || authorId === attribute(who.actor, who.membership).id;
    case "editor":
      return false;
  }
};

const EDITORS_ONLY: Access = {
  read: "editor",
  create: "editor",
  update: "editor",
  delete: "editor",
};

// Object.hasOwn, because "constructor" is a valid collection name.
export const isDeclared = (ctx: DataContext, collection: string) =>
  Object.hasOwn(ctx.manifest.collections, collection);

/** What is left in a collection after it was removed from site.json is for editors only. */
export const rulesOf = (ctx: DataContext, collection: string): Access =>
  (isDeclared(ctx, collection) && ctx.manifest.collections[collection]?.access) || EDITORS_ONLY;

export const undeclared = (collection: string) =>
  refuse(
    "not_found",
    `site.json does not declare a collection "${collection}". Add it under "collections", with "access" rules for who may use it, and commit; a published page sees it after publishing.`,
    { collection },
  );

const NEEDS: Record<AccessLevel, string> = {
  anyone: "anyone who can open the site may",
  "signed-in": "only people who are signed in may. Sign in first",
  viewer: "only people the site is shared with may. Ask the site's owner to share it",
  author: "only the person who created the document, or an editor, may",
  editor: "only editors and owners may. Ask the site's owner for the editor role",
};

export const denied = (rule: keyof Access, collection: string, level: AccessLevel) =>
  refuse(
    "forbidden",
    `The "${rule}" rule of collection "${collection}" is "${level}": ${NEEDS[level]}. An editor can change the rule in site.json.`,
    { collection, rule, level },
  );
