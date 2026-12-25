import { handleProjectRoutes } from "./project_api/project_routes.ts";
import { handleRunElicitationRoutes } from "./project_api/run_elicitation_routes.ts";
import { createProjectApiContext, type ProjectApiDeps } from "./project_api/shared.ts";
import { handleTaskDeliveryRoutes } from "./project_api/task_delivery_routes.ts";
import { handleTaskRoutes } from "./project_api/task_routes.ts";

export {
  buildLocalProjectSnapshot,
  httpStatusForError,
  jsonResponse,
  readBody,
  readStringArray,
  type LocalProjectSnapshot,
  type ProjectApiDeps,
} from "./project_api/shared.ts";

export interface ProjectApiRequestContext {
  isLocal?: boolean;
}

/**
 * Unified project-scoped API handler shared by single-project and multi-project Hub modes.
 */
export function createProjectApiHandler(deps: ProjectApiDeps) {
  const ctx = createProjectApiContext(deps);

  return async function handleProjectApi(
    req: Request,
    url: URL,
    base: string,
    reqCtx?: ProjectApiRequestContext,
  ): Promise<Response | null> {
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    const projectRes = await handleProjectRoutes(req, url, method, pathname, base, ctx, reqCtx);
    if (projectRes) return projectRes;

    for (const handler of [
      handleRunElicitationRoutes,
      handleTaskRoutes,
      handleTaskDeliveryRoutes,
    ]) {
      const res = await handler(req, url, method, pathname, base, ctx);
      if (res) return res;
    }

    return null;
  };
}
