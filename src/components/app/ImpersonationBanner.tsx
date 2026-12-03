/**
 * Shown at the top of every internal page while an admin is signed in as someone else
 * ("Sign in as"). A server component: the text, including the minutes left, is rendered on the
 * server, so nothing can differ at hydration. It is a status region and does not take focus.
 */
export function ImpersonationBanner({ text, returnAction }: { text: string; returnAction: () => Promise<void> }) {
  return (
    <div role="status" className="border-b border-warning bg-warning text-white">
      <div className="mx-auto flex max-w-7xl flex-col gap-2 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8">
        <p className="text-sm font-semibold">{text}</p>
        <form action={returnAction}>
          <button
            type="submit"
            className="inline-flex h-9 shrink-0 items-center justify-center rounded-lg bg-white px-4 text-sm font-semibold text-warning hover:bg-surface-alt focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-white"
          >
            Return to admin
          </button>
        </form>
      </div>
    </div>
  );
}
