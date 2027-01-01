// The zoom and place of a picture in the figure viewer (FigureViewer.tsx). Pure, so that `npm test` can run it.

/** How far in (1: all of it fits) and how far its middle is from the middle of the screen, in CSS pixels. */
export interface FigureView {
  zoom: number;
  x: number;
  y: number;
}
interface Size {
  w: number;
  h: number;
}

export const MAX_ZOOM = 10;

/** The view at another zoom, with the point (px, py) of the screen still on the same spot of the picture. */
export function zoomAt(v: FigureView, zoom: number, px: number, py: number): FigureView {
  const z = Math.min(MAX_ZOOM, Math.max(1, zoom));
  const by = z / v.zoom;
  return { zoom: z, x: px - (px - v.x) * by, y: py - (py - v.y) * by };
}

/** Kept on the screen: a side that fits is centred, and one that does not goes no further than its edge. */
export function boundView(v: FigureView, picture: Size, room: Size): FigureView {
  const bound = (at: number, size: number, space: number) => {
    const over = Math.max(0, (size * v.zoom - space) / 2 + (size * v.zoom > space ? 8 : 0));
    return Math.min(over, Math.max(-over, at)) || 0;
  };
  return { zoom: v.zoom, x: bound(v.x, picture.w, room.w), y: bound(v.y, picture.h, room.h) };
}
