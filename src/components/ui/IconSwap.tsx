import type { ReactNode } from "react";

const LAYER = "[grid-area:1/1] transition-[opacity,filter,transform] duration-200 ease-enter";
const SHOWN = "opacity-100 blur-0 scale-100";
const HIDDEN = "opacity-0 blur-[2px] scale-75";

/**
 * Two icons stacked in one cell that crossfade with a slight blur and scale when `swapped`
 * changes (for example copy → check), so the change reads as one icon changing state. Both icons
 * are decorative; keep the control's accessible name in sync with the state.
 */
export function IconSwap({ from, to, swapped }: { from: ReactNode; to: ReactNode; swapped: boolean }) {
  return (
    <span aria-hidden="true" className="grid shrink-0 place-items-center">
      <span className={`${LAYER} ${swapped ? HIDDEN : SHOWN}`}>{from}</span>
      <span className={`${LAYER} ${swapped ? SHOWN : HIDDEN}`}>{to}</span>
    </span>
  );
}
