import "server-only";
import { DeferJobError, type JobHandler } from "@/server/jobs/types";
import type { LeadActionDeps } from "@/server/salesforce/n8n-client";
import type { Sql } from "@/server/db/client";

/**
 * sf_rep_no_show_task handler (spec 6.4 and 6.5). Work package I replaces the stub below; the
 * factory name, its deps and the handler key stay.
 */

export type RepNoShowTaskDeps = LeadActionDeps & { sql?: Sql };

export function createRepNoShowTaskHandlers(deps: RepNoShowTaskDeps = {}): Record<string, JobHandler> {
  void deps;
  const handler: JobHandler = async () => {
    throw new DeferJobError("The sf_rep_no_show_task handler is not available in this build", 3600);
  };
  return { sf_rep_no_show_task: handler };
}

/** Job handlers owned by the rep no-show Task module. Keys are job kinds. */
export const repNoShowTaskHandlers: Record<string, JobHandler> = createRepNoShowTaskHandlers();
