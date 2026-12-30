import { expect, test } from "vitest";
import { agentOf, ann, setup } from "./sites-support.ts";

test("delegated publication is tied to a person, destination, draft and live version", async () => {
  const { newSite, sites, later } = await setup();
  const { id, url } = await newSite();
  const agent = agentOf(ann, { delegated: true });
  const first = { draft: 1, live: null };
  await expect(sites.publish(agent, id, 1)).rejects.toMatchObject({ code: "invalid" });
  await expect(sites.publish(agent, id, 1, first)).rejects.toMatchObject({ code: "conflict" });
  await expect(sites.approvePublication(ann, id, 1, null, url + "other")).rejects.toMatchObject({
    code: "conflict",
  });
  await sites.approvePublication(ann, id, 1, null, url);
  later(11);
  await expect(sites.publish(agent, id, 1, first)).rejects.toMatchObject({ code: "conflict" });
  await sites.approvePublication(ann, id, 1, null, url);
  await expect(sites.publish(agent, id, 1, { draft: 2, live: null })).rejects.toMatchObject({
    code: "invalid",
  });
  await expect(sites.publish(agent, id, 1, first)).resolves.toMatchObject({ version: 1 });
  await expect(sites.publish(agent, id, 1, { draft: 1, live: 1 })).rejects.toMatchObject({
    code: "conflict",
  });
});
