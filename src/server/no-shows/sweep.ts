import "server-only";
import type { Sql } from "@/server/db/client";

/**
 * The rep no-show sweep (spec 6.3), run at the start of every /api/cron/salesforce-jobs run.
 * Work package I replaces the stub below with the selection of first checks and re-checks and
 * the rep_no_show_check enqueues; the name, options and report shape stay.
 */

export type SweepReport = { firstChecks: number; rechecks: number; mode: "off" | "record" | "notify" };

export async function runRepNoShowSweep(opts: { sql?: Sql; now?: Date } = {}): Promise<SweepReport> {
  void opts;
  return { firstChecks: 0, rechecks: 0, mode: "off" };
}
