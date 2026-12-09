import "server-only";
import { DeferJobError, PermanentJobError, type JobContext, type JobHandler, type JobRow } from "@/server/jobs/types";
import { postLeadAction, throwLeadActionFailure, type LeadActionDeps } from "@/server/salesforce/n8n-client";
import { service, type Sql } from "@/server/db/client";
import type { RepNoShowTaskJobResult } from "@/server/salesforce/lane-results";
import { launchSwitches } from "@/server/settings/switches";
import { TASK_SKIP_REASONS, type TaskSkipReason } from "@/lib/launch-reasons";
import { normalizeSalesforceId } from "@/lib/salesforce-id";
import { repNoShowTaskKey, repNoShowTaskPayloadSchema } from "@/server/no-shows/job-enqueue";
import { clearTaskRequest, createTaskRequest } from "@/server/no-shows/lead-action-payloads";

/**
 * sf_rep_no_show_task handler (spec 6.4, 6.5 and 8.5): the "BTC Scheduler: Rep No-Show" Task on
 * the Lead of a notify-mode rep no-show. n8n builds the Task; the request carries Ids, UTC times,
 * the rep's zone and email only.
 *
 * - create: on its first attempt a cleared record is skipped without a request (`skipped:
 *   cleared`); a retry still sends create_task, because an earlier attempt may have written the
 *   Task although the app saw a timeout or error, and n8n then answers with its Id. A record-mode
 *   row is skipped (`no_task`), and so is any record while REP_NO_SHOW_MODE is not notify or
 *   REP_NO_SHOW_SF_TASK is off at run time, so either switch stops Task writes that are still
 *   queued. A converted Lead gets no Task (n8n answers `skipped: converted_lead`). The Task Id is
 *   stored in booking_no_shows.sf_task_id, also when the record was cleared during the request,
 *   so the clear job finds it.
 * - clear: waits (DeferJobError, 5 minutes) while the create job of the same record is open
 *   (pending, failed or running), then reads sf_task_id fresh; without one there is nothing to
 *   rename (`skipped: no_task`). It runs whatever the switches say: it only renames a Task BTC
 *   wrote to "(cleared)", as an admin asked.
 *
 * Transient n8n failures are retried (throwLeadActionFailure with the job row); results hold Ids
 * and reason codes only.
 */

export type RepNoShowTaskDeps = LeadActionDeps & { sql?: Sql };

/** While the create job of a record is open, the clear job waits this long between looks. */
export const CLEAR_WAIT_SECONDS = 5 * 60;

type Row = {
  kind: string;
  mode: string | null;
  undone_at: Date | null;
  sf_task_id: string | null;
  sf_lead_id: string | null;
  start_at: Date;
  end_at: Date;
  email: string;
  timezone: string;
  sf_user_id: string | null;
};

const isTaskSkipReason = (r: string | null): r is TaskSkipReason => !!r && (TASK_SKIP_REASONS as readonly string[]).includes(r);

async function runTask(job: JobRow, ctx: JobContext, deps: RepNoShowTaskDeps) {
  const parsed = repNoShowTaskPayloadSchema.safeParse(job.payload);
  if (!parsed.success) throw new PermanentJobError("Invalid sf_rep_no_show_task payload");
  const { bookingId, noShowId, action } = parsed.data;
  const sql = deps.sql ?? service();
  const result = (r: Omit<RepNoShowTaskJobResult, "action" | "noShowId">, extra: Record<string, unknown> = {}) => ({
    result: { action, noShowId, ...r, ...extra } satisfies RepNoShowTaskJobResult,
  });
  const skip = (reason: TaskSkipReason) => result({ status: "skipped", reason, taskId: null, replayed: false });

  const load = async () =>
    (
      await sql<Row[]>`
        select n.kind, n.mode, n.undone_at, n.sf_task_id, b.sf_lead_id, b.start_at, b.end_at, u.email, u.timezone, l.sf_user_id
        from app.booking_no_shows n
        join app.bookings b on b.id = n.booking_id
        join app.users u on u.id = n.user_id
        left join app.salesforce_user_links l on l.user_id = n.user_id
        where n.id = ${noShowId} and n.booking_id = ${bookingId}
      `
    )[0];
  const row = await load();
  if (!row || row.kind !== "rep") throw new PermanentJobError("The rep no-show record does not exist");
  const leadId = () => {
    const id = normalizeSalesforceId(row.sf_lead_id, "00Q");
    if (!id) throw new PermanentJobError("The booking has no Salesforce Lead");
    return id;
  };

  if (action === "create") {
    // A retry may follow an attempt that wrote the Task although the app saw a failure, so only
    // the first attempt skips a cleared record without asking n8n. The retry learns the Task Id
    // (n8n answers existing) and the waiting clear job renames it.
    if (row.undone_at && job.attempts <= 1) return skip("cleared");
    if (row.mode !== "notify") return skip("no_task");
    if (row.sf_task_id) return result({ status: "existing", reason: null, taskId: row.sf_task_id, replayed: false });
    const switches = await launchSwitches();
    if (switches.repNoShowMode !== "notify" || !switches.repNoShowSfTask) return skip("no_task");

    const outcome = await postLeadAction(
      createTaskRequest({
        bookingId,
        leadId: leadId(),
        noShowId,
        owner: { email: row.email, sfUserId: row.sf_user_id },
        start: row.start_at,
        end: row.end_at,
        timezone: row.timezone,
      }),
      { fetch: deps.fetch, now: deps.now, timeoutMs: deps.timeoutMs, log: ctx.log },
    );
    if (!outcome.ok) throwLeadActionFailure(outcome, job);
    const r = outcome.response;
    if (r.status === "created" || r.status === "existing") {
      const taskId = normalizeSalesforceId(r.taskId, "00T");
      if (!taskId) throw new PermanentJobError(`n8n answered ${r.status} without a valid Task Id`, { action, noShowId, status: r.status });
      await sql`update app.booking_no_shows set sf_task_id = ${taskId} where id = ${noShowId} and sf_task_id is null`;
      return result({ status: r.status, reason: null, taskId, replayed: r.replayed });
    }
    if (r.status === "skipped") {
      return result({ status: "skipped", reason: isTaskSkipReason(r.reason) ? r.reason : null, taskId: null, replayed: r.replayed }, isTaskSkipReason(r.reason) ? {} : { n8nReason: r.reason });
    }
    throw new PermanentJobError(`n8n create_task failed: ${r.error ?? "unknown error"}`.slice(0, 300));
  }

  // clear
  if (!row.undone_at) throw new PermanentJobError("The rep no-show record is not cleared");
  const [open] = await sql`
    select 1 from app.jobs
    where kind = 'sf_rep_no_show_task' and idempotency_key = ${repNoShowTaskKey({ bookingId, noShowId, action: "create" })}
      and status in ('pending', 'failed', 'running')
  `;
  if (open) throw new DeferJobError("Waiting for the Task create job of this record", CLEAR_WAIT_SECONDS);
  const fresh = await load();
  if (!fresh?.sf_task_id) return skip("no_task");

  const outcome = await postLeadAction(clearTaskRequest({ bookingId, leadId: leadId(), noShowId, taskId: fresh.sf_task_id }), {
    fetch: deps.fetch,
    now: deps.now,
    timeoutMs: deps.timeoutMs,
    log: ctx.log,
  });
  if (!outcome.ok) throwLeadActionFailure(outcome, job);
  const r = outcome.response;
  if (r.status === "cleared") return result({ status: "cleared", reason: null, taskId: fresh.sf_task_id, replayed: r.replayed });
  if (r.status === "skipped") {
    return result({ status: "skipped", reason: isTaskSkipReason(r.reason) ? r.reason : null, taskId: fresh.sf_task_id, replayed: r.replayed }, isTaskSkipReason(r.reason) ? {} : { n8nReason: r.reason });
  }
  throw new PermanentJobError(`n8n clear_task failed: ${r.error ?? "unknown error"}`.slice(0, 300));
}

export function createRepNoShowTaskHandlers(deps: RepNoShowTaskDeps = {}): Record<string, JobHandler> {
  return { sf_rep_no_show_task: (job, ctx) => runTask(job, ctx, deps) };
}

/** Job handlers owned by the rep no-show Task module. Keys are job kinds. */
export const repNoShowTaskHandlers: Record<string, JobHandler> = createRepNoShowTaskHandlers();
