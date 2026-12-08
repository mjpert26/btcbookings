import "server-only";
import { DeferJobError, type JobHandler } from "@/server/jobs/types";
import type { LeadActionDeps } from "@/server/salesforce/n8n-client";
import type { Sql } from "@/server/db/client";

/**
 * sf_lead_owner_sync handler (spec 3.3). Work package F replaces the stub below with the
 * level-triggered owner sync; the factory name, its deps and the handler key stay.
 */

export type OwnerSyncDeps = LeadActionDeps & { sql?: Sql };

export function createOwnerSyncHandlers(deps: OwnerSyncDeps = {}): Record<string, JobHandler> {
  void deps;
  const handler: JobHandler = async () => {
    throw new DeferJobError("The sf_lead_owner_sync handler is not available in this build", 3600);
  };
  return { sf_lead_owner_sync: handler };
}

/** Job handlers owned by the owner sync module. Keys are job kinds. */
export const ownerSyncHandlers: Record<string, JobHandler> = createOwnerSyncHandlers();
