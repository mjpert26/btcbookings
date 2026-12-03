import { CopyButton } from "@/components/app/CopyButton";

/** Copies the user's own booking page URL (`${APP_BASE_URL}/<slug>`), the page "View my booking page" opens. */
export function CopyMyLink({ url }: { url: string }) {
  // h-11: a 44 px target, the height of the search button next to it.
  return <CopyButton text={url} label="Copy my link" variant="secondary" size="md" iconOnlyBelowSm className="h-11 max-sm:w-11 max-sm:px-0" />;
}
