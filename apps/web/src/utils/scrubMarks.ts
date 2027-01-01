// Where the sections' names go beside the scrub handle (ScrubHandle.tsx). Pure: no DOM.

/**
 * Places for labels along a track of `length` px, each as near its own place (`at`, in the text's
 * order) as leaves `gap` px between two of them. When there are more than fit, those closest behind
 * another are left out (null).
 */
export function spreadMarks(at: number[], gap: number, length: number): (number | null)[] {
  const kept = at.map((_, i) => i);
  const room = Math.max(1, Math.floor(length / gap) + 1);
  while (kept.length > room) {
    let closest = 1;
    for (let k = 2; k < kept.length; k++) if (at[kept[k]] - at[kept[k - 1]] < at[kept[closest]] - at[kept[closest - 1]]) closest = k;
    kept.splice(closest, 1);
  }
  const out: (number | null)[] = at.map(() => null);
  // Down the track, each clear of the one before; then up it, so that the last ones are still on it.
  let edge = 0;
  for (const i of kept) {
    const y = Math.max(edge, at[i]);
    out[i] = y;
    edge = y + gap;
  }
  edge = length;
  for (const i of [...kept].reverse()) {
    const y = Math.min(edge, out[i]!);
    out[i] = y;
    edge = y - gap;
  }
  return out;
}
