// Zotero highlights: the eight-colour palette and what each colour means, mapping an annotation's hex
// to its colour class, annotation order, and the read depth Zotero activity implies. Shared by the
// CLI's reading loop (zoteroReading.ts, notesRender.ts, zoteroHighlights.ts), the viewer and its API.
import type { LitConfig } from "./litConfig.ts";
import type { Paper, ReadDepth } from "./schema.ts";

// ---------------------------------------------------------------------------------------------
// Colours
// ---------------------------------------------------------------------------------------------

export type ColourClass = "purple" | "yellow" | "green" | "red" | "blue" | "magenta" | "orange" | "grey";

/**
 * Zotero's eight annotation colours and the one tag each stands for, wherever it is used: on an
 * abstract, in a full text, in Focus Reading and in the Learn view's seven moves. The first five
 * describe the paper; green, red and magenta are the owner's stance.
 */
export interface PaletteColour {
  cls: ColourClass;
  hex: string;
  /** The tag's one-word name. */
  label: string;
  meaning: string;
}

export const PALETTE: PaletteColour[] = [
  { cls: "purple", hex: "#a28ae5", label: "Framing", meaning: "the problem and gap; in a full text, a section heading" },
  { cls: "yellow", hex: "#ffd400", label: "Claim", meaning: "what the authors found or contribute" },
  { cls: "green", hex: "#5fb236", label: "Use", meaning: "for my own writing: to build on or argue against" },
  { cls: "red", hex: "#ff6666", label: "Doubt", meaning: "the claim outruns the evidence, or I disagree" },
  { cls: "blue", hex: "#2ea8e5", label: "Link", meaning: "others' work: a citation, another paper, or the same idea in another field" },
  { cls: "magenta", hex: "#e56eee", label: "Question", meaning: "not understood yet, or to look up" },
  { cls: "orange", hex: "#f19837", label: "Concept", meaning: "a term, construct, framework or named artefact" },
  { cls: "grey", hex: "#aaaaaa", label: "Methods", meaning: "how they know: design and sample, system and test, or the theory relied on" },
];

export const COLOUR_ORDER: ColourClass[] = PALETTE.map((p) => p.cls);

/** Every colour class (Zotero's eight annotation colours). */
export const COLOUR_CLASSES: ReadonlySet<ColourClass> = new Set(COLOUR_ORDER);

/** Zotero 7's hex for each colour class (what an annotation made from the viewer is given). */
export const ZOTERO_HEX: Record<ColourClass, string> = Object.fromEntries(PALETTE.map((p) => [p.cls, p.hex])) as Record<ColourClass, string>;

/** The palette with a lit.config.yaml's overrides (zotero.highlight_palette) applied. */
export function effectivePalette(config?: LitConfig): PaletteColour[] {
  const overrides = config?.zotero?.highlight_palette;
  if (!overrides) return PALETTE;
  return PALETTE.map((p) => {
    const ov = overrides[p.cls];
    if (!ov) return p;
    return {
      cls: p.cls,
      label: p.label,
      hex: ov.hex ?? p.hex,
      meaning: ov.label ?? p.meaning,
    };
  });
}

function hexToRgb(hex: string): [number, number, number] | null {
  let h = hex.trim().replace(/^#/, "").toLowerCase();
  if (/^[0-9a-f]{3}$/.test(h)) h = h.split("").map((c) => c + c).join("");
  if (/^[0-9a-f]{8}$/.test(h)) h = h.slice(0, 6);
  if (!/^[0-9a-f]{6}$/.test(h)) return null;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function hueSat(rgb: [number, number, number]): { h: number; s: number; l: number } {
  const [r, g, b] = rgb.map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h, s, l };
}

/**
 * The palette colour nearest to `hex`. Nearest by hue (the way the colours are told apart by eye):
 * a washed-out colour (low saturation, or nearly black or white) is grey; anything else takes the
 * chromatic palette colour with the closest hue. Grey also when the colour cannot be read.
 */
export function colourClassOf(hex: string | null | undefined, palette: PaletteColour[] = PALETTE): ColourClass {
  const rgb = hex ? hexToRgb(hex) : null;
  if (!rgb) return "grey";
  const { h, s, l } = hueSat(rgb);
  if (s < 0.2 || l < 0.08 || l > 0.95) return "grey";
  let best: ColourClass = "grey";
  let bestD = Infinity;
  for (const p of palette) {
    if (p.cls === "grey") continue;
    const pRgb = hexToRgb(p.hex);
    if (!pRgb) continue;
    const ph = hueSat(pRgb).h;
    const d = Math.min(Math.abs(h - ph), 360 - Math.abs(h - ph));
    if (d < bestD) {
      bestD = d;
      best = p.cls;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Annotation order
// ---------------------------------------------------------------------------------------------

/** The fields of a Zotero annotation that ordering and page labels read. */
export interface OrderedAnnotation {
  key: string;
  attachment_key: string;
  sort_index: string | null;
  page_index: number | null;
  page_label: string | null;
}

/** The page an annotation is on, as the reader shows it: Zotero's label, else the 1-based index. */
export function pageOf(a: Pick<OrderedAnnotation, "page_label" | "page_index">): string | null {
  if (a.page_label) return a.page_label;
  if (a.page_index !== null && a.page_index !== undefined) return String(a.page_index + 1);
  return null;
}

const cmp = (a: string | null | undefined, b: string | null | undefined): number =>
  String(a ?? "") < String(b ?? "") ? -1 : String(a ?? "") > String(b ?? "") ? 1 : 0;

/** Annotations in reading order: the paper's main PDF first, then other attachments, each by Zotero's sort index. */
export function documentOrder<T extends Pick<OrderedAnnotation, "key" | "attachment_key" | "sort_index">>(anns: T[], mainAttachment?: string): T[] {
  return [...anns].sort(
    (a, b) =>
      Number(b.attachment_key === mainAttachment) - Number(a.attachment_key === mainAttachment) ||
      cmp(a.attachment_key, b.attachment_key) ||
      cmp(a.sort_index, b.sort_index) ||
      cmp(a.key, b.key)
  );
}

// ---------------------------------------------------------------------------------------------
// Read depth
// ---------------------------------------------------------------------------------------------

export type ZoteroReadDepth = "unread" | "abstract_read" | "skimmed" | "deep_read";

/** Tags on a Zotero item that set its read depth by hand. */
export const OVERRIDE_TAGS: Record<string, ZoteroReadDepth> = { "#deep": "deep_read", "#skimmed": "skimmed", "#unread": "unread" };

/** The read-depth override on a Zotero item's tags (the deepest wins), or null. */
export function overrideTagOf(tags: Array<{ tag?: string | null } | null> | null | undefined): string | null {
  const present = new Set((tags ?? []).map((t) => String(t?.tag ?? "").trim().toLowerCase()));
  // The deepest wins when several are present.
  for (const t of ["#deep", "#skimmed", "#unread"]) if (present.has(t)) return t;
  return null;
}

export const HUMAN_DEPTHS: ReadonlySet<ReadDepth> = new Set<ReadDepth>(["human_skimmed", "human_read_deep"]);

/**
 * papers.read_depth for a Zotero-derived depth. The viewer knows five values; the mapping is:
 *   deep_read      -> human_read_deep
 *   skimmed        -> human_skimmed
 *   abstract_read  -> the machine value (abstract_only, fulltext_unread or agent_extracted): an
 *   unread         -> abstract-page highlight is not a reading of the paper. A human_* mark that
 *                     Zotero does not back is reset to fulltext_unread (Markdown held) or abstract_only.
 * The fine grained value (including abstract_read) is in paper_reading_state.
 */
export function paperReadDepthFor(
  p: Pick<Paper, "read_depth" | "markdown_path">,
  depth: ZoteroReadDepth,
  machineDepth: ReadDepth | null = null,
  hasAgentExtraction = false
): ReadDepth {
  if (depth === "deep_read") return "human_read_deep";
  if (depth === "skimmed") return "human_skimmed";
  if (!HUMAN_DEPTHS.has(p.read_depth)) return p.read_depth;
  // An agent extraction made before Zotero raised the mark is still there. Marks set before the
  // reading state existed have no machine_read_depth: an extraction on disk stands in for it.
  if (machineDepth === "agent_extracted") return "agent_extracted";
  if (machineDepth === null && hasAgentExtraction) return "agent_extracted";
  return p.markdown_path ? "fulltext_unread" : "abstract_only";
}
