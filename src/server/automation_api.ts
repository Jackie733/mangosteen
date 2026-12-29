import { MangosteenError } from "../core/errors.ts";
import type { AutomationService } from "../hub/automations.ts";
import { jsonResponse, readBody } from "./project_api.ts";

export async function handleAutomationApi(req: Request, pathname: string, service: AutomationService) {
  const method = req.method;
  const body = async () => {
    const value = await readBody(req);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new MangosteenError("invalid_input", "请提供自动化配置");
    return value;
  };
  if (pathname === "/api/hub/automations") {
    if (method === "GET") return jsonResponse({ rules: service.list(), loadFailures: service.loadFailures });
    if (method === "POST") return jsonResponse({ rule: service.save(await body()) }, 201);
  }
  if (pathname === "/api/hub/automations/preview" && method === "POST") {
    return jsonResponse({ report: await service.preview(await body(), req.signal) });
  }
  const match = /^\/api\/hub\/automations\/([a-f0-9-]{36})(?:\/(run|history))?$/.exec(pathname);
  if (match) {
    const [, id, command] = match;
    if (command === "run" && method === "POST") return jsonResponse({ rule: service.run(id) }, 202);
    if (command === "history" && method === "GET") return jsonResponse({ runs: service.history(id) });
    if (!command && method === "PUT") return jsonResponse({ rule: service.save(await body(), id) });
    if (!command && method === "DELETE") {
      service.remove(id);
      return jsonResponse({ ok: true });
    }
  }
  throw new MangosteenError("not_found", "未知的自动化操作");
}
