"use client";

import { useActionState } from "react";
import { CopyButton } from "@/components/app/CopyButton";
import { Spinner } from "@/components/ui/Spinner";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";
import { createApiKeyAction, type NewKeyState } from "../../settings/_actions";

const IDLE: NewKeyState = { status: "idle" };

/** Creates an API key. `blocked` disables the form while an admin is signed in as the user. */
export function NewApiKey({ blocked = false }: { blocked?: boolean }) {
  const [state, action, pending] = useActionState(createApiKeyAction, IDLE);
  return (
    <div className="space-y-4">
      <form action={action} className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <label className="flex-1 text-sm">
          <span className="block font-semibold text-ink">Key name</span>
          <input
            name="name"
            required
            maxLength={100}
            disabled={blocked}
            placeholder="For example: n8n workflows"
            className="mt-1 h-10 w-full rounded-lg border border-border px-3 disabled:opacity-60"
          />
        </label>
        <label className="text-sm">
          <span className="block font-semibold text-ink">Expires</span>
          <select name="expires" defaultValue="90" disabled={blocked} className="mt-1 h-10 rounded-lg border border-border px-3 disabled:opacity-60">
            <option value="30">In 30 days</option>
            <option value="90">In 90 days</option>
            <option value="365">In 1 year</option>
          </select>
        </label>
        <button
          type="submit"
          disabled={pending || blocked}
          className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-hover disabled:opacity-60"
        >
          {pending ? <Spinner /> : null}
          {pending ? "Creating…" : "Create API key"}
        </button>
      </form>
      {blocked ? <p className="text-xs text-muted">{IMPERSONATION_BLOCKED}</p> : null}
      {state.status === "error" ? (
        <p role="alert" className="text-sm text-danger">
          {state.message}
        </p>
      ) : null}
      {state.status === "success" && state.key ? (
        <div role="status" className="rounded-lg border border-warning/40 bg-warning/5 p-4 text-sm">
          <p className="font-semibold text-ink">{state.message}</p>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
            <code className="block flex-1 overflow-x-auto rounded bg-surface-alt px-3 py-2 font-mono text-xs">{state.key}</code>
            <CopyButton text={state.key} label="Copy" size="md" copiedMessage="API key copied to clipboard" failedMessage="Could not copy the API key" />
          </div>
        </div>
      ) : null}
    </div>
  );
}
