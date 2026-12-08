// Node sizes in the author graph: seven steps, spaced evenly on a log scale between the least and
// the most cited author shown, so the long tail of citation counts still reads as distinct sizes.

/** Radius of each step at zoom 1, smallest first. */
export const SIZE_RADII = [3, 5, 7.5, 10.5, 14, 18, 22.5] as const;
export const SIZE_STEPS = SIZE_RADII.length;

export interface SizeScale {
  /** Lowest citation count of each step, smallest first (one per step actually reachable). */
  bounds: number[];
  /** Step index (0 to 6) for a citation count. */
  step(cited: number): number;
  /** Radius at zoom 1 for a citation count. */
  radius(cited: number): number;
}

export function sizeScale(citedCounts: number[]): SizeScale {
  const vals = citedCounts.filter((c) => c > 0);
  const lo = vals.length ? Math.min(...vals) : 1;
  const hi = vals.length ? Math.max(...vals) : 1;
  const span = Math.log(hi) - Math.log(lo);
  const step = (cited: number): number => {
    if (span <= 0 || cited <= lo) return span <= 0 && cited > 0 ? SIZE_STEPS - 1 : 0;
    const f = (Math.log(cited) - Math.log(lo)) / span;
    return Math.min(SIZE_STEPS - 1, Math.max(0, Math.floor(f * SIZE_STEPS)));
  };
  // The smallest count that lands in each step, rounded up to whole citations.
  const bounds: number[] = [];
  if (span <= 0) bounds.push(hi);
  else
    for (let i = 0; i < SIZE_STEPS; i++) {
      let b = Math.ceil(Math.exp(Math.log(lo) + (span * i) / SIZE_STEPS) - 1e-9);
      while (step(b) < i) b++;
      if (step(b) === i && b <= hi && (bounds.length === 0 || b > bounds[bounds.length - 1])) bounds.push(b);
    }
  return { bounds, step, radius: (cited: number) => SIZE_RADII[step(cited)] };
}
