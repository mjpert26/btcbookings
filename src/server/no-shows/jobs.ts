import "server-only";
import { DeferJobError, type JobHandler } from "@/server/jobs/types";
import type { LeadActionDeps } from "@/server/salesforce/n8n-client";
import type { Sql } from "@/server/db/client";

/**
 * rep_no_show_check and rep_no_show_followup handlers (spec 6.3 and 6.7). Work package I
 * replaces the stubs below; the factory name, its deps and the handler keys stay.
 */

export type RepNoShowJobDeps = LeadActionDeps & { sql?: Sql; clock?: () => Date };

export function createRepNoShowHandlers(deps: RepNoShowJobDeps = {}): Record<string, JobHandler> {
  void deps;
  const notReady = (kind: string): JobHandler => async () => {
    throw new DeferJobError(`The ${kind} handler is not available in this build`, 3600);
  };
  return { rep_no_show_check: notReady("rep_no_show_check"), rep_no_show_followup: notReady("rep_no_show_followup") };
}

/** Job handlers owned by the no-shows module. Keys are job kinds. */
export const repNoShowHandlers: Record<string, JobHandler> = createRepNoShowHandlers();
