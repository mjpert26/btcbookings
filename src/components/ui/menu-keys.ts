/**
 * The item a key moves focus to in a menu of `count` items, or null when the key does not move
 * focus. ArrowDown and ArrowUp wrap; Home and End jump. `current` is -1 when no item has focus.
 */
export function nextMenuIndex(key: string, current: number, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowDown":
      return current < 0 ? 0 : (current + 1) % count;
    case "ArrowUp":
      return current < 0 ? count - 1 : (current - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}
