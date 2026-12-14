import { MangosteenError } from "../../core/errors.ts";
import type { ElicitationResponsePayload } from "../../core/types.ts";
import { jsonResponse, readBody, type ProjectApiContext } from "./shared.ts";

export async function handleRunElicitationRoutes(
  req: Request,
  _url: URL,
  method: string,
  pathname: string,
  _base: string,
  ctx: ProjectApiContext,
): Promise<Response | null> {
  const elicitMatch = /^\/api\/runs\/([A-Za-z0-9._-]+)\/elicitations\/([A-Za-z0-9._-]+)$/.exec(pathname);
  if (method === "POST" && elicitMatch) {
    const runId = elicitMatch[1]!;
    const elicitationId = elicitMatch[2]!;
    const body = await readBody<ElicitationResponsePayload>(req);
    if (body.action !== "accept" && body.action !== "decline" && body.action !== "cancel") {
      throw new MangosteenError("invalid_input", `无效的提问响应动作: ${String(body.action)}`);
    }
    const payload = ctx.executor.resolveElicitation(runId, elicitationId, body);
    return jsonResponse(payload);
  }

  return null;
}
