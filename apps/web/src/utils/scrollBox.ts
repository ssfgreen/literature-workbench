/**
 * The box an element scrolls in: the nearest one around it (or itself) that scrolls up and down. The
 * full text has its own pane on a wide screen and leaves the scrolling to the page around it on phones
 * and tablets (projects.css), so what scrolls is looked for, not assumed.
 */
export function scrollBox(el: HTMLElement): HTMLElement {
  for (let box: HTMLElement | null = el; box; box = box.parentElement)
    if (/auto|scroll/.test(getComputedStyle(box).overflowY)) return box;
  return el;
}
