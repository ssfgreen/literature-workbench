// What a PDF page draws besides its text: pictures, the lines and shapes of a chart, the rules of a
// table. Read from pdf.js's list of drawing operations as plain boxes, so that a figure or table can be
// found by what is on the page (learnText.ts) and not only by the gaps in the text around it.
//
// Pure functions only, so that `npm test` can run them directly: the operation codes are passed in.

/** A box drawn on the page, in PDF units with y measured up from the bottom. */
export interface PageGraphic {
  x: number;
  y: number;
  w: number;
  h: number;
  /** A picture (a photograph, a screenshot), not lines or shapes. */
  image?: boolean;
}

type Matrix = [number, number, number, number, number, number];
type Box = [number, number, number, number];

const times = (m: Matrix, n: ArrayLike<number>): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];

/** The upright box around a box moved by a matrix. */
function moved(m: Matrix, b: ArrayLike<number>): Box {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const x of [b[0], b[2]])
    for (const y of [b[1], b[3]]) {
      xs.push(m[0] * x + m[2] * y + m[4]);
      ys.push(m[1] * x + m[3] * y + m[5]);
    }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const meet = (a: Box, b: Box): Box => [
  Math.max(a[0], b[0]),
  Math.max(a[1], b[1]),
  Math.min(a[2], b[2]),
  Math.min(a[3], b[3]),
];

const isWhite = (args: unknown): boolean => {
  const a = args as ArrayLike<unknown> | null;
  if (!a) return false;
  if (typeof a[0] === "string") return /^#f{6}$/i.test(a[0]);
  return a.length >= 3 && Number(a[0]) >= 255 && Number(a[1]) >= 255 && Number(a[2]) >= 255;
};

/**
 * The boxes a page draws. `view` is the page's visible box; what is returned is measured from its corner.
 * White shapes and anything as large as the page (a background) are left out.
 */
export function pageGraphics(
  list: { fnArray: ArrayLike<number>; argsArray: ArrayLike<unknown> },
  ops: Record<string, number>,
  view: ArrayLike<number>,
): PageGraphic[] {
  const page: Box = [view[0], view[1], view[2], view[3]];
  const width = page[2] - page[0];
  const height = page[3] - page[1];
  interface State {
    m: Matrix;
    clip: Box;
    white: boolean;
  }
  let s: State = { m: [1, 0, 0, 1, 0, 0], clip: page, white: false };
  const stack: State[] = [];
  let clipNext = false;
  const seen = new Set<string>();
  const out: PageGraphic[] = [];
  const add = (box: Box, image: boolean) => {
    const b = meet(box, s.clip);
    const w = b[2] - b[0];
    const h = b[3] - b[1];
    if (!(w >= 0 && h >= 0) || Math.max(w, h) < 1) return;
    if (w > width * 0.92 && h > height * 0.92) return;
    // A chart of thousands of points comes to a few hundred different boxes.
    const key = `${b.map(Math.round).join()}${image ? "i" : ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ x: b[0] - page[0], y: b[1] - page[1], w, h, ...(image ? { image } : {}) });
  };
  const images = new Set([ops.paintImageXObject, ops.paintInlineImageXObject, ops.paintImageMaskXObject]);
  const fills = new Set([ops.fill, ops.eoFill]);
  const strokes = new Set([ops.stroke, ops.closeStroke, ops.fillStroke, ops.eoFillStroke, ops.closeFillStroke, ops.closeEOFillStroke]);
  for (let i = 0; i < list.fnArray.length; i++) {
    const fn = list.fnArray[i];
    const args = list.argsArray[i] as ArrayLike<unknown> | null;
    if (fn === ops.save) stack.push({ ...s });
    else if (fn === ops.restore || fn === ops.paintFormXObjectEnd || fn === ops.endGroup) s = stack.pop() ?? s;
    else if (fn === ops.transform) s.m = times(s.m, args as ArrayLike<number>);
    else if (fn === ops.beginGroup) {
      // A form that is a transparency group: its box comes here, and not with the form that follows.
      stack.push({ ...s });
      const group = args?.[0] as { matrix?: ArrayLike<number> | null; bbox?: ArrayLike<number> | null } | undefined;
      if (group?.bbox) s.clip = meet(s.clip, moved(group.matrix ? times(s.m, group.matrix) : s.m, group.bbox));
    } else if (fn === ops.paintFormXObjectBegin) {
      stack.push({ ...s });
      if (args?.[0]) s.m = times(s.m, args[0] as ArrayLike<number>);
      if (args?.[1]) s.clip = meet(s.clip, moved(s.m, args[1] as ArrayLike<number>));
    } else if (fn === ops.clip || fn === ops.eoClip) clipNext = true;
    else if (fn === ops.setFillRGBColor) s.white = isWhite(args);
    else if (fn === ops.setFillColorN) s.white = false;
    else if (images.has(fn)) add(moved(s.m, [0, 0, 1, 1]), true);
    else if (fn === ops.shadingFill) add(s.clip, false);
    else if (fn === ops.constructPath) {
      // pdf.js gives a path with what is done to it and the box around it.
      const how = Number(args?.[0]);
      const around = args?.[2] as ArrayLike<number> | null | undefined;
      if (around && Number.isFinite(around[0])) {
        const box = moved(s.m, around);
        if (strokes.has(how) || (fills.has(how) && !s.white)) add(box, false);
        if (clipNext) s.clip = meet(s.clip, box);
      }
      clipNext = false;
    }
  }
  return out;
}
