// Pure parser: a structured reading list (Markdown-ish text) to a project seed.
// No file or network access. The JSON schema in src/utils/projectTypes.ts is the contract; this is one way to fill it.
//
// Layout it expects: a front matter block, a counts table, a "What the cluster
// structure changes" table, five themes (B1 to B3, Discussion, Set aside), each with Read in full / Skim / Cite only
// parts, and a Verification table. Table cells are one per line, as pasted.

export const ID_PATTERN = /^[\w.:-]{1,120}$/;

const STOP_WORDS = new Set(["the", "and", "for", "with", "from", "into", "are", "was", "its", "our", "but", "not", "you"]);

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const PRIORITY_HEADINGS = [
  { re: /^Read in full \((\d+)\)$/, priority: "full" },
  { re: /^Skim: abstract and one section \((\d+)\)$/, priority: "skim" },
  { re: /^Cite only \((\d+)\)$/, priority: "cite" },
];

const THEME_HEADINGS = [
  { re: /^(B\d)\. (.+) \((\d+)\)$/, make: (m) => ({ id: m[1].toLowerCase(), code: m[1], title: m[2], count: Number(m[3]) }) },
  { re: /^Discussion \((\d+)\)$/, make: (m) => ({ id: "discussion", code: "Discussion", title: "Discussion", count: Number(m[1]) }) },
  { re: /^Set aside \((\d+)\)$/, make: (m) => ({ id: "set-aside", code: "Set aside", title: "Set aside", count: Number(m[1]) }) },
];

const END_MARKER = /^Noddings, N\. \(1984\)/;

export const fold = (s) => s.normalize("NFKD").replace(/\p{M}/gu, "");

export function normaliseTitle(s) {
  return fold(String(s)).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function normaliseDoi(s) {
  return String(s)
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//, "")
    .replace(/^doi:\s*/, "")
    .replace(/\.$/, "");
}

function themeHeading(line) {
  for (const t of THEME_HEADINGS) {
    const m = t.re.exec(line);
    if (m) return t.make(m);
  }
  return null;
}

function priorityHeading(line) {
  for (const p of PRIORITY_HEADINGS) {
    const m = p.re.exec(line);
    if (m) return { priority: p.priority, count: Number(m[1]) };
  }
  return null;
}

function isoDate(s) {
  const m = /^(\d{1,2}) ([A-Za-z]{3})[a-z]* (\d{4})$/.exec(s.trim());
  if (!m) throw new Error(`Cannot read the pasted date "${s}"`);
  const month = MONTHS.indexOf(m[2].toLowerCase()) + 1;
  if (!month) throw new Error(`Cannot read the month in "${s}"`);
  return `${m[3]}-${String(month).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

/** Splits "Title. Container." at the first sentence break that is not "vs." or an initialism such as "U.S.". */
function splitTitle(head) {
  const re = /\. /g;
  let m;
  while ((m = re.exec(head))) {
    const before = head.slice(0, m.index);
    if (/\bvs$/i.test(before) || /\b[A-Z]\.[A-Z]$/.test(before)) continue;
    return { title: before, container: head.slice(m.index + 2).replace(/\.$/, "").trim() };
  }
  return { title: head.replace(/\.$/, "").trim(), container: "" };
}

/** Parses one citation: "Authors (Year). Title. Container. DOI-or-URL. hint". */
export function parseCitation(text) {
  const t = text.trim();
  let main = t;
  let companionText = null;
  const rw = t.indexOf(" Read with ");
  if (rw >= 0) {
    main = t.slice(0, rw).trim();
    companionText = t.slice(rw + " Read with ".length).trim();
  }
  const m = /^(.*?) \((\d{4})\)[.,]? (.*)$/s.exec(main);
  if (!m) throw new Error(`Cannot find "Authors (Year)." in: ${text}`);
  const authors = m[1].trim();
  const year = Number(m[2]);
  const rest = m[3];

  // Identifier tokens, in order of appearance.
  const tokens = [];
  const add = (re, kind, group) => {
    const g = new RegExp(re.source, "g");
    let x;
    while ((x = g.exec(rest))) tokens.push({ kind, start: x.index, end: x.index + x[0].length, value: group ? x[group] : x[0] });
  };
  add(/https?:\/\/[^\s]+?(?=\.?(?:\s|$))/, "url");
  add(/arXiv:(\d{4}\.\d{4,5})(?:v\d+)?\.?/, "arxiv", 1);
  add(/ISBN\s+([\d-]+)\.?/, "isbn", 1);
  add(/No (?:publisher )?DOI\.?/, "nodoi");
  tokens.sort((a, b) => a.start - b.start);

  const out = { authors, year };
  const first = tokens.length ? tokens[0].start : rest.length;
  const { title, container } = splitTitle(rest.slice(0, first).trim());
  // A trailing report descriptor ("..., evaluation report") belongs with the publisher, not the title, so that
  // the title is the one the catalogue holds for the work.
  const rep = /^(.*\S),\s+((?:evaluation |technical )?report)$/i.exec(title);
  out.title = rep ? rep[1] : title;
  const cont = rep ? [rep[2], container].filter(Boolean).join(", ") : container;
  if (cont) out.container = cont;
  for (const tk of tokens) {
    if (tk.kind === "url") {
      if (/^https?:\/\/(dx\.)?doi\.org\//.test(tk.value)) out.doi = normaliseDoi(tk.value);
      else out.url = tk.value.replace(/\.$/, "");
    } else if (tk.kind === "arxiv") out.arxiv = tk.value;
    else if (tk.kind === "isbn") out.isbn = tk.value;
  }
  const lastEnd = tokens.length ? Math.max(...tokens.map((tk) => tk.end)) : rest.length;
  const hint = rest.slice(lastEnd).replace(/^[\s.]+/, "").trim();
  if (hint && tokens.length) out.reading_hint = hint;

  const result = { ...out, citation: t };
  if (companionText) {
    const c = parseCitation(companionText);
    result.companion = {
      citation: companionText,
      authors: c.authors,
      year: c.year,
      title: c.title,
      ...(c.doi ? { doi: c.doi } : {}),
    };
  }
  return result;
}

function firstSurname(authors) {
  const first = authors.split(",")[0].trim();
  return fold(first);
}

/** Candidate names for matching a verification row: the surname, or for an organisation also its acronym. */
function nameCandidates(authors) {
  const first = firstSurname(authors);
  if (authors.includes(",")) return [first];
  const words = first.split(/\s+/);
  const org = first.split(/ and /)[0].split(/\s+/);
  const acronym = org.filter((w) => /^[A-Z]/.test(w)).map((w) => w[0]).join("");
  return [words[0], acronym].filter((x) => x.length > 1);
}

function idBase(authors, year, title) {
  // An organisation has no comma: use its first word ("education2026aila").
  const name = authors.includes(",") ? firstSurname(authors) : firstSurname(authors).split(/\s+/)[0];
  const surname = fold(name).toLowerCase().replace(/[^a-z]/g, "");
  const words = fold(title.replace(/['’]/g, "")).toLowerCase().match(/[a-z0-9]+/g) || [];
  const word = words.find((w) => w.length >= 3 && !STOP_WORDS.has(w)) || words[0] || "work";
  return `${surname}${year}${word}`;
}

function sectionBetween(lines, from, to) {
  return lines.slice(from, to);
}

/**
 * @param {string} text the pasted source
 * @param {{ previous?: object, overrides?: Record<string,string>, id?: string, title?: string, readingListTag?: string }} [opts]
 *   previous: an earlier seed, used to keep entry ids frozen.
 */
export function parseReadingList(text, opts = {}) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => l.trim() !== "")
    .map((l) => l.trim());

  const rule = lines.indexOf("---");
  const docTitle = lines[rule + 1];
  const pasted = isoDate(lines[rule + 2]);

  const at = (s) => {
    const i = lines.indexOf(s);
    if (i < 0) throw new Error(`Missing line "${s}"`);
    return i;
  };
  const brief = lines.slice(at("The list in brief") + 1, at("Where it is used")).join("\n");
  const find = (prefix) => {
    const l = lines.find((x) => x.startsWith(prefix));
    if (!l) throw new Error(`Missing paragraph starting "${prefix}"`);
    return l;
  };
  const reading_order = find("Reading order.");
  const tag_legend = find("Tags.");
  const caveat = find("I have not read");

  // Counts table, used as a cross check.
  const tableCounts = {};
  {
    let i = at("Where it is used") + 4;
    for (; i < lines.length; i++) {
      const l = lines[i];
      const key = /^(B\d)\. /.exec(l)?.[1] ?? (l === "Discussion" ? "Discussion" : null);
      if (key) {
        tableCounts[key] = lines.slice(i + 1, i + 5).map(Number);
        i += 4;
      } else if (l === "Set aside") {
        tableCounts["Set aside"] = [0, 0, 0, Number(lines[i + 1])];
        break;
      }
    }
  }

  // What the cluster structure changes.
  const changesAt = at("What the cluster structure changes");
  const firstTheme = lines.findIndex((l, i) => i > changesAt && themeHeading(l));
  if (firstTheme < 0) throw new Error("No theme headings found");
  let changeLines = sectionBetween(lines, changesAt + 2, firstTheme); // skip the heading and its intro line
  if (changeLines[changeLines.length - 1]?.startsWith("The earlier version")) changeLines = changeLines.slice(0, -1);
  if (changeLines[0] !== "Change" || changeLines[1] !== "Works" || changeLines[2] !== "Reason") {
    throw new Error("The 'what changed' table header was not found");
  }
  changeLines = changeLines.slice(3);
  if (changeLines.length % 3) throw new Error("The 'what changed' table does not divide into rows of three cells");
  const changes = [];
  for (let i = 0; i < changeLines.length; i += 3) {
    changes.push({ change: changeLines[i], works: changeLines[i + 1], reason: changeLines[i + 2] });
  }

  // Verification table.
  const verAt = lines.findIndex((l, i) => i > firstTheme && l === "Verification");
  if (verAt < 0) throw new Error("No Verification section");
  const hdr = lines.indexOf("Work", verAt);
  const intro = lines.slice(verAt + 1, hdr);
  const cells = lines.slice(hdr + 3);
  const vrows = [];
  for (let i = 0; i + 2 < cells.length; i += 3) {
    vrows.push({ work: cells[i], used_in: cells[i + 1], not_confirmed: cells[i + 2] });
  }
  const leftover = cells.length % 3;
  const truncated = leftover !== 0 || !/[.!?]$/.test(vrows[vrows.length - 1]?.not_confirmed ?? "");

  // Themes and entries.
  const endAt = lines.findIndex((l, i) => i > firstTheme && (END_MARKER.test(l) || l === "Verification"));
  const body = lines.slice(firstTheme, endAt);

  const themes = [];
  const raw = [];
  let theme = null;
  let themeCounts = null;
  let priority = null;
  let current = null;
  let tableState = null; // { cells, per, labels }
  let pendingNotes = []; // lines before the first entry of a priority part
  let group = null;

  const flushTable = () => {
    if (!tableState) return;
    const { cells: c, per } = tableState;
    if (c.length % per) throw new Error(`${theme.id} ${priority}: ${c.length} table cells do not divide by ${per}`);
    for (let i = 0; i < c.length; i += per) {
      const entry = { theme: theme.id, priority, group: undefined, citationLine: c[i], notes: [] };
      const labels = tableState.labels;
      for (let k = 1; k < per; k++) {
        const label = labels[k - 1];
        // The source's own "If ..." would read "Comes back if If ...": drop the repeated word.
        const text = label === "Comes back if" ? c[i + k].replace(/^If\s+/, "") : c[i + k];
        entry.notes.push({ label, text });
      }
      raw.push(entry);
    }
    tableState = null;
  };
  const closePriorityNote = () => {
    if (pendingNotes.length && theme && priority) {
      theme.priority_notes[priority] = pendingNotes.join("\n");
    }
    pendingNotes = [];
  };

  for (const line of body) {
    const th = themeHeading(line);
    if (th) {
      flushTable();
      closePriorityNote();
      theme = { id: th.id, code: th.code, title: th.title, summary: "", priority_notes: {} };
      themeCounts = th.count;
      themes.push({ theme, count: th.count });
      priority = th.id === "set-aside" ? "aside" : null;
      current = null;
      group = null;
      tableState = null;
      pendingNotes = [];
      continue;
    }
    const ph = priorityHeading(line);
    if (ph) {
      flushTable();
      closePriorityNote();
      priority = ph.priority;
      themes[themes.length - 1].counts ??= {};
      themes[themes.length - 1].counts[priority] = ph.count;
      current = null;
      continue;
    }
    if (priority === "aside" && !tableState) {
      // Set aside: summary lines, then the table.
      if (line === "Citation") {
        tableState = { cells: [], per: 3, labels: ["Why set aside", "Comes back if"], headerLeft: 2 };
      } else {
        theme.summary = theme.summary ? `${theme.summary}\n${line}` : line;
      }
      continue;
    }
    if (priority === null) {
      theme.summary = theme.summary ? `${theme.summary}\n${line}` : line;
      continue;
    }
    if (priority === "full") {
      const num = /^(\d+)\.\s+(.*)$/.exec(line);
      const note = /^◦\s*(Why|Use):\s*(.*)$/.exec(line);
      if (num) {
        closePriorityNote();
        current = { theme: theme.id, priority, number: Number(num[1]), group: group ?? undefined, citationLine: num[2], notes: [] };
        raw.push(current);
      } else if (note) {
        if (!current) throw new Error(`Note before an entry: ${line}`);
        current.notes.push({ label: note[1], text: note[2] });
      } else if (theme.id === "discussion") {
        const gid = `g${(theme.groups?.length ?? 0) + 1}`;
        (theme.groups ??= []).push({ id: gid, title: line });
        group = gid;
      } else {
        pendingNotes.push(line);
      }
      continue;
    }
    // skim or cite: a note line, "Citation", two header lines, then pairs.
    if (!tableState) {
      if (line === "Citation") {
        const label = priority === "skim" ? "What it does" : "Supports";
        tableState = { cells: [], per: 2, labels: [label], headerLeft: 1 };
        closePriorityNote();
      } else pendingNotes.push(line);
      continue;
    }
    if (tableState.headerLeft > 0) {
      tableState.headerLeft--;
      continue;
    }
    tableState.cells.push(line);
  }
  // Set aside's table: the header lines come after "Citation" too.
  flushTable();
  closePriorityNote();

  return finish();

  function finish() {
    // The aside table kept its two header lines in cells when headerLeft was handled above: guard anyway.
    const entries = [];
    const previous = opts.previous?.entries ?? [];
    const used = new Set();
    const prevByKey = new Map();
    for (const p of previous) {
      for (const k of keysOf(p)) if (!prevByKey.has(k)) prevByKey.set(k, p);
    }
    const taken = new Set();
    const orderInTheme = {};

    let seq = 0;
    for (const r of raw) {
      seq++;
      let tag = "in_store";
      let citation = r.citationLine;
      const tm = /^\[(NOT IN STORE|PARKED|IN LIBRARY)\]\s+(.*)$/.exec(citation);
      if (tm) {
        tag = { "NOT IN STORE": "not_in_store", PARKED: "parked", "IN LIBRARY": "in_library" }[tm[1]];
        citation = tm[2];
      } else if (/^In your store\.\s+/.test(citation)) {
        citation = citation.replace(/^In your store\.\s+/, "");
      }
      const c = parseCitation(citation);
      orderInTheme[r.theme] = (orderInTheme[r.theme] ?? 0) + 1;
      const entry = {
        id: "",
        theme: r.theme,
        priority: r.priority,
        order: orderInTheme[r.theme],
        ...(r.number !== undefined ? { number: r.number } : {}),
        ...(r.group ? { group: r.group } : {}),
        source_tag: tag,
        citation: c.citation,
        authors: c.authors,
        year: c.year,
        title: c.title,
        ...(c.container ? { container: c.container } : {}),
        ...(c.doi ? { doi: c.doi } : {}),
        ...(c.arxiv ? { arxiv: c.arxiv } : {}),
        ...(c.url ? { url: c.url } : {}),
        ...(c.isbn ? { isbn: c.isbn } : {}),
        ...(c.reading_hint ? { reading_hint: c.reading_hint } : {}),
        notes: r.notes,
        ...(c.companion ? { companions: [c.companion] } : {}),
      };
      // Frozen ids: the same DOI, arXiv id, URL or normalised title as an earlier seed keeps its id.
      let id = null;
      for (const k of keysOf(entry)) {
        const p = prevByKey.get(k);
        if (p && !used.has(p.id)) {
          id = p.id;
          used.add(p.id);
          break;
        }
      }
      if (!id) {
        const base = idBase(c.authors, c.year, c.title);
        id = base;
        for (let n = 1; taken.has(id) || used.has(id) || (previous.some((p) => p.id === id)); n++) {
          id = `${base}${String.fromCharCode(97 + n)}`; // b, c, ...
        }
      }
      taken.add(id);
      entry.id = id;
      entries.push(entry);
    }

    // read_first: "Read items 6 and 7 first." on a Read in full part.
    for (const t of themes) {
      const note = t.theme.priority_notes.full;
      const m = note && /Read items? (\d+)(?: and (\d+))? first/.exec(note);
      if (m) {
        for (const n of [m[1], m[2]].filter(Boolean)) {
          const e = entries.find((x) => x.theme === t.theme.id && x.priority === "full" && x.number === Number(n));
          if (e) e.read_first = true;
        }
      }
    }

    // Verification rows attach to entries whose first author surname and year both appear in the row's Work cell.
    const mentions = (work, authors, year) => {
      const w = fold(work).toLowerCase();
      if (!new RegExp(`\\b${year}\\b`).test(w)) return false;
      return nameCandidates(authors).some((n) => new RegExp(`\\b${fold(n).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(w));
    };
    for (const e of entries) {
      const hits = [];
      for (const row of vrows) {
        if (mentions(row.work, e.authors, e.year) || (e.companions ?? []).some((c) => mentions(row.work, c.authors, c.year))) {
          hits.push(row.not_confirmed);
        }
      }
      if (hits.length) e.checks = hits;
    }

    // Counts: every heading's count, and the counts table, must agree with what was parsed.
    for (const t of themes) {
      const n = entries.filter((e) => e.theme === t.theme.id).length;
      if (n !== t.count) throw new Error(`${t.theme.code}: heading says ${t.count}, parsed ${n}`);
      for (const [p, c] of Object.entries(t.counts ?? {})) {
        const k = entries.filter((e) => e.theme === t.theme.id && e.priority === p).length;
        if (k !== c) throw new Error(`${t.theme.code} ${p}: heading says ${c}, parsed ${k}`);
      }
      const tc = tableCounts[t.theme.code];
      if (tc) {
        const got = ["full", "skim", "cite", "aside"].map((p) => entries.filter((e) => e.theme === t.theme.id && e.priority === p).length);
        const want = t.theme.id === "set-aside" ? [0, 0, 0, tc[3]] : [tc[0], tc[1], tc[2], 0];
        if (got.join() !== want.join()) throw new Error(`${t.theme.code}: counts table says ${want}, parsed ${got}`);
      }
    }
    const ids = new Set(entries.map((e) => e.id));
    if (ids.size !== entries.length) throw new Error("Entry ids are not unique");
    for (const e of entries) if (!ID_PATTERN.test(e.id)) throw new Error(`Bad entry id ${e.id}`);

    const overrides = opts.overrides ?? {};
    for (const [id, cat] of Object.entries(overrides)) {
      const e = entries.find((x) => x.id === id);
      if (!e) throw new Error(`Override for unknown entry ${id}`);
      e.match = { catalogue_id: cat };
    }

    return {
      schema: 1,
      id: opts.id ?? "example-project",
      title: opts.title ?? "Example Project",
      reading_list_tag: opts.readingListTag ?? "reading",
      source: { title: docTitle, pasted },
      brief,
      reading_order,
      tag_legend,
      caveat,
      changes,
      verification: { intro, rows: vrows, truncated },
      themes: themes.map((t) => t.theme),
      entries,
    };
  }
}

function keysOf(e) {
  const keys = [];
  if (e.doi) keys.push(`doi:${normaliseDoi(e.doi)}`);
  if (e.arxiv) keys.push(`arxiv:${e.arxiv}`);
  if (e.url) keys.push(`url:${e.url}`);
  if (e.title) keys.push(`title:${normaliseTitle(e.title)}`);
  return keys;
}
