/**
 * User-chosen UI text size (issue #9). The stylesheet sizes text in rem, so
 * scaling the root font-size scales the whole UI. Stored per device in
 * localStorage; 100% is the default and leaves the browser's size alone.
 */

export const UI_SCALES = [90, 100, 110, 125, 150] as const;
const LS_UI_SCALE = 'notehub:uiScale';

/** The saved scale, or 100 when unset or not one of UI_SCALES. */
export function getUiScale(): number {
  const n = Number(localStorage.getItem(LS_UI_SCALE));
  return (UI_SCALES as readonly number[]).includes(n) ? n : 100;
}

/** Scale the root font-size; 100 removes the override. */
export function applyUiScale(pct: number = getUiScale()): void {
  document.documentElement.style.fontSize = pct === 100 ? '' : `${pct}%`;
}

export function setUiScale(pct: number): void {
  if (pct === 100) localStorage.removeItem(LS_UI_SCALE);
  else localStorage.setItem(LS_UI_SCALE, String(pct));
  applyUiScale(pct);
}
