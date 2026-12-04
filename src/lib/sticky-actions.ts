/** The focus ring's reach outside a control: a 3 px outline at a 2 px offset (globals.css). */
const FOCUS_RING = 5;

/**
 * Space kept between a focused control and a Table's sticky actions column: the focus ring and
 * the 12 px shadow at the column's edge (btc-sticky-actions in globals.css).
 */
export const STICKY_CLEARANCE = FOCUS_RING + 12;

/**
 * How far to scroll a `stickyActions` table's box to the right so that a focused control in
 * another column clears the sticky last column, or 0 when it already does. The column is opaque,
 * and browsers treat a control under it as visible, so they do not scroll it into view (WCAG 2.4.11
 * Focus Not Obscured). The scroll never moves the control's start (with its focus ring) out of the
 * box, so a control wider than the free space shows its start. Arguments are viewport x positions.
 */
export function stickyRevealDelta(control: { left: number; right: number }, stickyLeft: number, boxLeft: number, clearance = STICKY_CLEARANCE): number {
  const covered = control.right + clearance - stickyLeft;
  if (covered <= 0) return 0;
  return Math.max(0, Math.min(covered, control.left - FOCUS_RING - boxLeft));
}
