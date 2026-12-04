import { formatDateTime } from "@/lib/format";

/**
 * formatDateTime() ("Thu, Dec 3, 2026, 7:57 PM EST") that can wrap between the date and the time
 * but never inside either, so a table column holding it can narrow to fit beside the sidebar.
 */
export function DateTimeText({ at, zone }: { at: Date | string; zone: string }) {
  const text = formatDateTime(at, zone);
  // The format ends with ", h:mm a ZZZZ"; the date is everything before the last comma.
  const split = text.lastIndexOf(", ");
  return (
    <>
      <span className="whitespace-nowrap">{text.slice(0, split + 1)}</span> <span className="whitespace-nowrap">{text.slice(split + 2)}</span>
    </>
  );
}
