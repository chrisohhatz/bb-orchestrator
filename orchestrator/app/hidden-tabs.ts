import { HOW_IT_WORKS } from "./guide.ts";

export const UNTIL_USED: readonly string[] = ["multiplayer", "coderabbit", "gameboy", "cloud", "factory"];
export const LINKED_ONLY: readonly string[] = [HOW_IT_WORKS.id, "more"];

/** Which of UNTIL_USED are in use, from the server's state and the owner's two Tools settings (config read). */
export function shownUntilUsed(u: { boards: number; queueSetUp: boolean; gameboy: boolean; cloud: boolean; factory?: boolean }): string[] {
  return [u.boards > 0 && "multiplayer", u.queueSetUp && "coderabbit", u.gameboy && "gameboy", u.cloud && "cloud", u.factory && "factory"].filter((x): x is string => !!x);
}

export function shownTabs<V extends { id: string; label: string }>(views: readonly V[], hidden: ReadonlySet<string>, onPanes: ReadonlySet<string>, on: ReadonlySet<string> = new Set(), keep: ReadonlySet<string> = new Set()): readonly V[] {
  const named = (v: V) => !keep.has(v.id) && !LINKED_ONLY.includes(v.id) && (hidden.has(v.id) || hidden.has(v.label.toLowerCase()));
  const unused = (v: V) => (UNTIL_USED.includes(v.id) && !on.has(v.id)) || LINKED_ONLY.includes(v.id);
  const reached = (v: V) => onPanes.has(v.id) && !named(v);
  const rest = views.filter((v) => !unused(v));
  if (rest.every(named)) return views.filter((v) => !unused(v) || reached(v));
  return views.filter((v) => (unused(v) ? reached(v) : !named(v)));
}
