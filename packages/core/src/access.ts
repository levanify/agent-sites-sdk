/** What Agent Access answers, with its refusals as our own. */
import { AccessError } from "@agent-access/client";
import { type ErrorCode, isErrorCode, SiteError } from "./errors.ts";

export async function asked<Answer>(answer: Promise<Answer>): Promise<Answer> {
  try {
    return await answer;
  } catch (error) {
    if (!(error instanceof AccessError)) throw error;
    const code: ErrorCode = isErrorCode(error.code) ? error.code : "upstream";
    throw new SiteError(code, error.message);
  }
}
