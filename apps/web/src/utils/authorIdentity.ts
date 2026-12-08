// Author identity: turns the free text author strings of the corpus into people.
// The data carries name strings only, no author ids. Spellings of one person are merged only when the
// rule finds exactly one candidate; initials that could be several people are kept apart (ambiguous).
// Pure functions only, so they can be unit tested without a browser.
import type { PaperNode } from "../types.ts";
import { AUTHOR_ALIASES } from "./authorAliases.ts";

export interface ParsedName {
  /** Lower case, particles included ("van der aalst"), hyphens as spaces. */
  surname: string;
  /** First given name, or its initial; "" for a surname only name. */
  first: string;
  /** First letter of each later given name. */
  mids: string[];
}

export interface AuthorIdentity {
  id: string;
  name: string;
  variants: string[];
  ambiguous: boolean;
}

export interface AuthorIndex {
  authors: Map<string, AuthorIdentity>;
  /** work id → distinct author ids in list order */
  byWork: Map<string, string[]>;
  idOfRaw: Map<string, string>;
}

const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "phd", "md", "ed", "eds", "editor"]);
const PARTICLES = new Set([
  "van", "von", "de", "der", "den", "del", "della", "di", "da", "dos", "du", "la", "le", "ten", "ter", "bin", "al", "el", "st",
]);
const CHAR_MAP: Record<string, string> = { ø: "o", ł: "l", ß: "ss", đ: "d", ı: "i", æ: "ae", œ: "oe" };

/** Step 1 of the parse: no accents, lower case, only a-z 0-9 comma hyphen and single spaces. */
export function normaliseName(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[øłßđıæœ]/g, (c) => CHAR_MAP[c] ?? c)
    .replace(/['’‘ʼ`]/g, "")
    .replace(/[^a-z0-9, -]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export const variantKey = (p: ParsedName): string => `${p.surname}|${p.first}|${p.mids.join("")}`;

export const applyAlias = (p: ParsedName, aliases: Record<string, string> = AUTHOR_ALIASES): ParsedName => {
  const alias = aliases[`${p.surname}|${p.first}`];
  return alias ? { ...p, first: alias } : p;
};

// Tokens made only of hyphens ("Rachid Ejjami -") are dropped.
const tokensOf = (s: string): string[] => s.split(" ").filter((t) => /[a-z0-9]/.test(t));

/** Parses one author string. Returns null when it cannot be read as one Latin script name. */
export function parseAuthorName(raw: string, aliases: Record<string, string> = AUTHOR_ALIASES): ParsedName | null {
  const norm = normaliseName(raw);
  if (!/[a-z]/.test(norm)) return null;
  const parts = norm
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  while (parts.length > 1 && SUFFIXES.has(parts[parts.length - 1])) parts.pop();
  if (parts.length > 2 || parts.length === 0) return null;
  let tokens: string[];
  if (parts.length === 2) {
    const a = tokensOf(parts[0]);
    const b = tokensOf(parts[1]);
    // "Surname, Given". Any other two part string is not one name.
    if (a.length > 2 || b.length > 3) return null;
    tokens = [...b, ...a];
  } else {
    tokens = tokensOf(parts[0]);
  }
  if (tokens.length > 6) return null;
  while (tokens.length > 1 && SUFFIXES.has(tokens[tokens.length - 1])) tokens.pop();
  let i = tokens.length - 1;
  while (i - 1 >= 1 && PARTICLES.has(tokens[i - 1])) i--;
  const surname = tokens.slice(i).join(" ").replace(/-/g, " ").replace(/\s+/g, " ").trim();
  if (!/[a-z0-9]/.test(surname)) return null;
  const given = tokens.slice(0, i).flatMap((t) => t.split("-")).filter(Boolean);
  if (given.length === 0) return { surname, first: "", mids: [] };
  return applyAlias({ surname, first: given[0], mids: given.slice(1).map((t) => t[0]) }, aliases);
}

const isInitial = (first: string) => first.length === 1;

/** Whether variant v can be the same person as the identity whose canonical variant is c. */
export function compatibleNames(v: ParsedName, c: ParsedName): boolean {
  const firstOk =
    v.first === c.first || (isInitial(v.first) && c.first[0] === v.first) || (isInitial(c.first) && v.first[0] === c.first);
  if (!firstOk) return false;
  const [short, long] = v.mids.length <= c.mids.length ? [v.mids, c.mids] : [c.mids, v.mids];
  for (let i = 0; i < short.length; i++) if (short[i] !== long[i]) return false;
  // "P. M. Durai Raj Vincent" must not join "Pascal Vincent".
  if (isInitial(v.first) && !isInitial(c.first) && v.mids.length > c.mids.length) return false;
  return true;
}

interface Variant {
  key: string;
  p: ParsedName;
  raws: string[];
  works: number;
}

interface Ident {
  id: string;
  canon: ParsedName | null;
  variants: Variant[];
  ambiguous: boolean;
}

interface Internal {
  /** surname → identities with a first name */
  bySurname: Map<string, Ident[]>;
}

/** Surnames with at least this many distinct full first names never take an initial only name. */
export const COMMON_SURNAME_SPREAD = 8;

const cache = new WeakMap<PaperNode[], AuthorIndex>();
const internals = new WeakMap<AuthorIndex, Internal>();

const displayName = (variants: Variant[], worksOfRaw: Map<string, number>): string => {
  const pick = (raws: string[]) => {
    let best = "";
    let bestN = -1;
    for (const r of raws) {
      const n = worksOfRaw.get(r) ?? 0;
      const t = r.trim();
      const b = best.trim();
      if (n > bestN || (n === bestN && (t.length > b.length || (t.length === b.length && t < b)))) {
        best = r;
        bestN = n;
      }
    }
    return best.trim();
  };
  const full = variants.filter((v) => v.p.first.length >= 2).flatMap((v) => v.raws);
  return pick(full.length ? full : variants.flatMap((v) => v.raws));
};

/** Resolves every author string of the corpus. Pass all nodes, never a filtered set. Cached per array. */
export function authorIndexOf(nodes: PaperNode[], aliases: Record<string, string> = AUTHOR_ALIASES): AuthorIndex {
  const useCache = aliases === AUTHOR_ALIASES;
  const hit = useCache ? cache.get(nodes) : undefined;
  if (hit) return hit;

  const worksOfRaw = new Map<string, number>();
  for (const n of nodes) {
    for (const raw of new Set(n.authors ?? [])) {
      if (!raw || !raw.trim()) continue;
      worksOfRaw.set(raw, (worksOfRaw.get(raw) ?? 0) + 1);
    }
  }

  const idents: Ident[] = [];
  const identOfRaw = new Map<string, Ident>();
  const variants = new Map<string, Variant>();
  const rawIdents = new Map<string, Ident>();
  for (const [raw, works] of worksOfRaw) {
    const p = parseAuthorName(raw, aliases);
    if (!p) {
      const key = raw.trim().toLowerCase();
      let id = rawIdents.get(key);
      if (!id) {
        id = { id: `raw:${key}`, canon: null, variants: [], ambiguous: false };
        rawIdents.set(key, id);
        idents.push(id);
      }
      let v = id.variants[0];
      if (!v) id.variants.push((v = { key, p: { surname: key, first: "", mids: [] }, raws: [], works: 0 }));
      v.raws.push(raw);
      v.works += works;
      identOfRaw.set(raw, id);
      continue;
    }
    const key = variantKey(p);
    let v = variants.get(key);
    if (!v) variants.set(key, (v = { key, p, raws: [], works: 0 }));
    v.raws.push(raw);
    v.works += works;
  }

  // Buckets by (surname, first letter); spread of full first names per surname.
  const buckets = new Map<string, Variant[]>();
  const spreadSets = new Map<string, Set<string>>();
  const surnameOnly: Variant[] = [];
  for (const v of variants.values()) {
    if (!v.p.first) {
      surnameOnly.push(v);
      continue;
    }
    const bk = `${v.p.surname}|${v.p.first[0]}`;
    let b = buckets.get(bk);
    if (!b) buckets.set(bk, (b = []));
    b.push(v);
    if (v.p.first.length >= 2) {
      let s = spreadSets.get(v.p.surname);
      if (!s) spreadSets.set(v.p.surname, (s = new Set()));
      s.add(v.p.first);
    }
  }

  const bySurname = new Map<string, Ident[]>();
  const addIdent = (id: Ident) => {
    idents.push(id);
    let l = bySurname.get(id.canon!.surname);
    if (!l) bySurname.set(id.canon!.surname, (l = []));
    l.push(id);
  };
  for (const b of buckets.values()) {
    b.sort(
      (x, y) =>
        Number(isInitial(x.p.first)) - Number(isInitial(y.p.first)) ||
        y.p.mids.length - x.p.mids.length ||
        y.works - x.works ||
        (x.key < y.key ? -1 : x.key > y.key ? 1 : 0),
    );
    const local: Ident[] = [];
    for (const v of b) {
      const candidates = local.filter((id) => !id.ambiguous && compatibleNames(v.p, id.canon!));
      // Common surname guard: an initial only name with any candidate counts as "more than one".
      const common = isInitial(v.p.first) && (spreadSets.get(v.p.surname)?.size ?? 0) >= COMMON_SURNAME_SPREAD;
      if (candidates.length === 1 && !common) {
        candidates[0].variants.push(v);
        continue;
      }
      const ambiguous = candidates.length > 1 || (common && candidates.length > 0);
      const id: Ident = { id: v.key, canon: v.p, variants: [v], ambiguous };
      local.push(id);
      addIdent(id);
    }
  }

  // Surname only names join the single identity with that surname, if there is exactly one.
  for (const v of surnameOnly) {
    const same = bySurname.get(v.p.surname) ?? [];
    if (same.length === 1 && !same[0].ambiguous) {
      same[0].variants.push(v);
      continue;
    }
    idents.push({ id: v.key, canon: v.p, variants: [v], ambiguous: same.length > 0 });
  }

  const authors = new Map<string, AuthorIdentity>();
  const idOfRaw = new Map<string, string>();
  for (const id of idents) {
    const raws = id.variants.flatMap((v) => v.raws);
    authors.set(id.id, { id: id.id, name: displayName(id.variants, worksOfRaw), variants: raws, ambiguous: id.ambiguous });
    for (const r of raws) idOfRaw.set(r, id.id);
  }
  for (const [raw, id] of identOfRaw) idOfRaw.set(raw, id.id);

  const byWork = new Map<string, string[]>();
  for (const n of nodes) {
    const ids: string[] = [];
    for (const raw of n.authors ?? []) {
      const id = idOfRaw.get(raw);
      if (id && !ids.includes(id)) ids.push(id);
    }
    byWork.set(n.id, ids);
  }

  const index: AuthorIndex = { authors, byWork, idOfRaw };
  internals.set(index, { bySurname });
  if (useCache) cache.set(nodes, index);
  return index;
}

/** For a URL id that no longer exists: parse it as a name and return the single compatible identity, else null. */
export function resolveAuthorId(index: AuthorIndex, id: string): string | null {
  if (index.authors.has(id)) return id;
  if (id.startsWith("raw:")) return null;
  const internal = internals.get(index);
  if (!internal) return null;
  const parts = id.split("|");
  let p: ParsedName | null;
  if (parts.length === 3) {
    p = parts[0] ? applyAlias({ surname: parts[0], first: parts[1], mids: parts[2].split("").filter(Boolean) }) : null;
  } else {
    p = parseAuthorName(id);
  }
  if (!p) return null;
  const same = internal.bySurname.get(p.surname) ?? [];
  if (!p.first) return same.length === 1 && !same[0].ambiguous ? same[0].id : null;
  const hits = same.filter((x) => !x.ambiguous && compatibleNames(p!, x.canon!));
  return hits.length === 1 ? hits[0].id : null;
}
