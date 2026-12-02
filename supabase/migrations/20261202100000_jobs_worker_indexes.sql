-- Job worker indexes.
--
-- 1. jobs_running_lock_idx: the worker's claim query also picks up running jobs whose lock
--    has expired (their worker stopped). jobs_ready_idx covers only pending and failed jobs,
--    so without this index every claim read app.jobs sequentially.
-- 2. jobs_delta_open_idx: before adding a graph_delta_sync job, enqueueDeltaSync checks
--    whether the same user already has one waiting.
--
-- Both are partial indexes over a small number of rows. Additive and safe to apply before
-- the code that uses them is deployed.

create index if not exists jobs_running_lock_idx on app.jobs (locked_until) where status = 'running';

create index if not exists jobs_delta_open_idx on app.jobs ((payload ->> 'userId'))
  where kind = 'graph_delta_sync' and status in ('pending', 'running', 'failed');
