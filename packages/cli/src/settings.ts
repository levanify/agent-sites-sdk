/** What the environment says. An empty value counts as none. */
import { Config } from "effect";

const text = (name: string) => Config.String(name).pipe(Config.withDefault(""));

export const signIn = Config.all({ url: text("AGENT_SITES_URL"), key: text("AGENT_SITES_KEY") });
export const noColour = text("NO_COLOR").pipe(Config.map((value) => value !== ""));
