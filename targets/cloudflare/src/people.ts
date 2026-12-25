import { waitUntil } from "cloudflare:workers";
import type { People } from "@agent-sites/core";

/**
 * `People` asks Agent Access once for all requests that want the same answer at that moment. A Worker
 * drops what a request was doing when its browser goes away, and that question would then never be
 * answered, for anybody. So a request stays until its own questions are.
 */
export const answered = (people: People): People => ({
  ...people,
  ...{ who: lasting(people.who), handle: lasting(people.handle) },
  ...{ identity: lasting(people.identity), rules: lasting(people.rules) },
  roleOf: lasting(people.roleOf),
});

const lasting =
  <Given extends unknown[], Answer>(ask: (...given: Given) => Promise<Answer>) =>
  (...given: Given): Promise<Answer> => {
    const answer = ask(...given);
    waitUntil(answer.catch(() => {}));
    return answer;
  };
