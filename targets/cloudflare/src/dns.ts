import { promises as dns } from "node:dns";

const NOTHING_THERE = new Set(["ENOTFOUND", "ENODATA"]);

export async function txtRecords(name: string): Promise<string[]> {
  try {
    return (await dns.resolveTxt(name)).map((parts) => parts.join(""));
  } catch (error) {
    if (NOTHING_THERE.has((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
}
