"use client";

import { useEffect, useId, useMemo, useState, useTransition } from "react";
import { Dialog, DialogCloseButton, useDialogClose } from "@/components/ui/Dialog";
import { ActionForm, useFormState } from "@/components/ui/Form";
import { controlClass, Input, Textarea } from "@/components/ui/Field";
import { Button } from "@/components/ui/Button";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Notice } from "@/components/ui/Toast";
import { cn } from "@/lib/cn";
import type { ChangeHostCandidate, ChangeHostHost } from "@/server/booking/swap-dialog";
import { changeHostAction, checkChangeHostAction, type ChangeHostCheck } from "./change-host-actions";
import { changeHostView, type HeldCheck } from "./change-host-view";

/**
 * The Change host dialog (spec 2.7): the host to replace (pre-selected and always sent), the new
 * host (a filterable list, the page's team members first), "Check availability", then "Change
 * host" when the person is free or "Assign anyway" with a reason when every conflict may be
 * overridden. Changing a choice clears the result, and an answer that arrives after a choice
 * changed is not used. The swap re-runs the check on the server.
 */
export function ChangeHost({ bookingId, hosts, candidates }: { bookingId: string; hosts: ChangeHostHost[]; candidates: ChangeHostCandidate[] }) {
  return (
    <Dialog trigger="Change host" title="Change host" description="Give this meeting to someone else. The invitee and both hosts are told by email.">
      <ChangeHostForm bookingId={bookingId} hosts={hosts} candidates={candidates} />
    </Dialog>
  );
}

const ROLE_LABEL: Record<ChangeHostHost["role"], string> = { primary: "primary host", collective: "co-host" };

/** Closes the dialog once the change succeeded (the page then shows the new host). */
function CloseOnSuccess() {
  const { state } = useFormState();
  const close = useDialogClose();
  useEffect(() => {
    if (state.status === "success") close();
  }, [state, close]);
  return null;
}

function ChangeHostForm({ bookingId, hosts, candidates }: { bookingId: string; hosts: ChangeHostHost[]; candidates: ChangeHostCandidate[] }) {
  const ids = useId();
  const [fromUserId, setFromUserId] = useState(hosts[0]?.userId ?? "");
  const [toUserId, setToUserId] = useState("");
  const [query, setQuery] = useState("");
  const [held, setHeld] = useState<HeldCheck | null>(null);
  const [checking, startCheck] = useTransition();

  // The chosen person stays in the list whatever the filter says.
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return candidates.filter((c) => c.userId === toUserId || !q || c.name.toLowerCase().includes(q));
  }, [candidates, query, toUserId]);
  const team = shown.filter((c) => c.teamMember);
  const others = shown.filter((c) => !c.teamMember);
  const grouped = team.length > 0 && others.length > 0;

  function runCheck() {
    // The answer is kept with the choices it was run for (see changeHostView).
    const choice = { fromUserId, toUserId };
    startCheck(async () => {
      let result: ChangeHostCheck;
      try {
        result = await checkChangeHostAction({ bookingId, ...choice });
      } catch {
        // An unexpected server error keeps the dialog usable instead of replacing the page.
        result = { status: "error", message: "Availability could not be checked. Try again." };
      }
      setHeld({ ...choice, result });
    });
  }

  const { result: check, checked, blocked, free, forceable } = changeHostView(held, fromUserId, toUserId);

  return (
    <ActionForm action={changeHostAction} className="space-y-4">
      <CloseOnSuccess />
      <input type="hidden" name="bookingId" value={bookingId} />

      {hosts.length > 1 ? (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${ids}-from`} className="text-sm font-medium text-navy">
            Host to replace
          </label>
          <select
            id={`${ids}-from`}
            name="fromUserId"
            value={fromUserId}
            onChange={(e) => {
              setFromUserId(e.target.value);
              setHeld(null);
            }}
            className={cn(controlClass, "pr-8")}
          >
            {hosts.map((h) => (
              <option key={h.userId} value={h.userId}>
                {h.name} ({ROLE_LABEL[h.role]})
              </option>
            ))}
          </select>
        </div>
      ) : (
        <p className="text-sm text-ink">
          <input type="hidden" name="fromUserId" value={fromUserId} />
          Host to replace: <span className="font-medium text-navy">{hosts[0]?.name}</span> ({hosts[0] ? ROLE_LABEL[hosts[0].role] : ""})
        </p>
      )}

      <Input
        label="Search people"
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        // Enter only filters: the form must be sent by "Change host" or "Assign anyway".
        onKeyDown={(e) => {
          if (e.key === "Enter") e.preventDefault();
        }}
        aria-controls={`${ids}-to`}
        autoComplete="off"
        hint={`${shown.length} ${shown.length === 1 ? "person" : "people"} in the list below.`}
      />
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${ids}-to`} className="text-sm font-medium text-navy">
          New host
        </label>
        <select
          id={`${ids}-to`}
          name="toUserId"
          value={toUserId}
          required
          onChange={(e) => {
            setToUserId(e.target.value);
            setHeld(null);
          }}
          className={cn(controlClass, "pr-8")}
        >
          <option value="">Choose a person</option>
          {grouped ? (
            <>
              <optgroup label="Team members">
                {team.map((c) => (
                  <option key={c.userId} value={c.userId}>
                    {c.name}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Other people">
                {others.map((c) => (
                  <option key={c.userId} value={c.userId}>
                    {c.name}
                  </option>
                ))}
              </optgroup>
            </>
          ) : (
            shown.map((c) => (
              <option key={c.userId} value={c.userId}>
                {c.name}
              </option>
            ))
          )}
        </select>
      </div>

      <Button variant="secondary" onClick={runCheck} disabled={!toUserId || !fromUserId || checking}>
        {checking ? "Checking…" : "Check availability"}
      </Button>

      <div aria-live="polite" className="space-y-3">
        {check?.status === "error" ? <Notice tone="danger">{check.message}</Notice> : null}
        {checked && blocked ? (
          <Notice tone="danger" title={`${checked.newHostName} cannot take this meeting`}>
            <ul className="list-disc space-y-1 pl-5">
              {checked.hardBlocks.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          </Notice>
        ) : null}
        {checked && free ? <Notice tone="success" title={`${checked.newHostName} is free at this time`} /> : null}
        {checked && !blocked && !checked.free ? (
          <Notice tone="warning" title={`${checked.newHostName} has conflicts at this time`}>
            <ul className="list-disc space-y-1 pl-5">
              {checked.conflicts.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
            {!checked.canForce ? <p className="mt-2">You cannot assign anyway over these conflicts. Choose someone else, or ask an admin.</p> : null}
          </Notice>
        ) : null}
        {checked && !blocked && checked.notes.length > 0 ? (
          <ul className="space-y-1 text-sm text-muted">
            {checked.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        ) : null}
      </div>

      {forceable && checked ? (
        <div className="space-y-2">
          <Textarea
            name="reason"
            label="Reason for assigning anyway"
            hint="Visible to admins only."
            required
            minLength={3}
            maxLength={500}
          />
          <p className="text-sm text-muted">{checked.forcedNote}</p>
        </div>
      ) : null}

      <div className="flex flex-wrap justify-end gap-2">
        <DialogCloseButton>Cancel</DialogCloseButton>
        {free ? (
          <SubmitButton name="force" value="false" pendingLabel="Changing…">
            Change host
          </SubmitButton>
        ) : null}
        {forceable ? (
          <SubmitButton name="force" value="true" variant="danger" pendingLabel="Assigning…">
            Assign anyway
          </SubmitButton>
        ) : null}
      </div>
    </ActionForm>
  );
}
