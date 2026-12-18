// Turns the markup some sources leave in titles and abstracts into the characters it stands for:
// MathJax's $\unicode{x2013}$, LaTeX symbols such as $\alpha$ or \textendash, and HTML entities such as
// &#8211; or &mdash;. Real mathematics that does not reduce to plain characters is left as it was.

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
  ndash: "\u2013", mdash: "\u2014", hellip: "\u2026", minus: "\u2212",
  lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d", laquo: "\u00ab", raquo: "\u00bb",
  times: "\u00d7", divide: "\u00f7", plusmn: "\u00b1", le: "\u2264", ge: "\u2265", ne: "\u2260", asymp: "\u2248",
  deg: "\u00b0", middot: "\u00b7", bull: "\u2022", prime: "\u2032", micro: "\u00b5", sect: "\u00a7", copy: "\u00a9", reg: "\u00ae", trade: "\u2122",
  alpha: "\u03b1", beta: "\u03b2", gamma: "\u03b3", delta: "\u03b4", epsilon: "\u03b5", theta: "\u03b8", kappa: "\u03ba", lambda: "\u03bb",
  mu: "\u03bc", pi: "\u03c0", rho: "\u03c1", sigma: "\u03c3", tau: "\u03c4", phi: "\u03c6", chi: "\u03c7", psi: "\u03c8", omega: "\u03c9",
  Delta: "\u0394", Sigma: "\u03a3", Omega: "\u03a9",
};

const LATEX: Record<string, string> = {
  textendash: "\u2013", textemdash: "\u2014", textquoteright: "\u2019", textquoteleft: "\u2018",
  textquotedblleft: "\u201c", textquotedblright: "\u201d", textless: "<", textgreater: ">", textbullet: "\u2022",
  ldots: "\u2026", dots: "\u2026", cdots: "\u22ef", cdot: "\u00b7", times: "\u00d7", div: "\u00f7", pm: "\u00b1", mp: "\u2213",
  le: "\u2264", leq: "\u2264", ge: "\u2265", geq: "\u2265", neq: "\u2260", ne: "\u2260", approx: "\u2248", sim: "\u223c", simeq: "\u2243",
  equiv: "\u2261", propto: "\u221d", infty: "\u221e", partial: "\u2202", sum: "\u2211", prod: "\u220f", sqrt: "\u221a",
  to: "\u2192", rightarrow: "\u2192", leftarrow: "\u2190", Rightarrow: "\u21d2", leftrightarrow: "\u2194", uparrow: "\u2191", downarrow: "\u2193",
  in: "\u2208", notin: "\u2209", subset: "\u2282", cup: "\u222a", cap: "\u2229", forall: "\u2200", exists: "\u2203", neg: "\u00ac",
  land: "\u2227", lor: "\u2228", degree: "\u00b0", circ: "\u2218", prime: "\u2032",
  alpha: "\u03b1", beta: "\u03b2", gamma: "\u03b3", delta: "\u03b4", epsilon: "\u03b5", varepsilon: "\u03b5", zeta: "\u03b6", eta: "\u03b7",
  theta: "\u03b8", iota: "\u03b9", kappa: "\u03ba", lambda: "\u03bb", mu: "\u03bc", nu: "\u03bd", xi: "\u03be", pi: "\u03c0", rho: "\u03c1",
  sigma: "\u03c3", tau: "\u03c4", upsilon: "\u03c5", phi: "\u03c6", varphi: "\u03c6", chi: "\u03c7", psi: "\u03c8", omega: "\u03c9",
  Gamma: "\u0393", Delta: "\u0394", Theta: "\u0398", Lambda: "\u039b", Xi: "\u039e", Pi: "\u03a0", Sigma: "\u03a3", Phi: "\u03a6", Psi: "\u03a8", Omega: "\u03a9",
  "%": "%", "&": "&", _: "_", "#": "#", $: "$", "{": "{", "}": "}", ",": "\u2009", ";": " ", " ": " ", "!": "",
};

const SUP: Record<string, string> = { 0: "\u2070", 1: "\u00b9", 2: "\u00b2", 3: "\u00b3", 4: "\u2074", 5: "\u2075", 6: "\u2076", 7: "\u2077", 8: "\u2078", 9: "\u2079", "+": "\u207a", "-": "\u207b", "\u2212": "\u207b" };
const SUB: Record<string, string> = { 0: "\u2080", 1: "\u2081", 2: "\u2082", 3: "\u2083", 4: "\u2084", 5: "\u2085", 6: "\u2086", 7: "\u2087", 8: "\u2088", 9: "\u2089", "+": "\u208a", "-": "\u208b" };

function codePoint(n: number): string | null {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : null;
}

/** \unicode{x2013}, \unicode{8211} and \unicode[...]{...}, anywhere. */
function decodeUnicodeCommands(s: string): string {
  return s.replace(/\\unicode(?:\[[^\]]*\])?\{\s*(?:(?:x|0x|U\+)([0-9a-f]+)|(\d+))\s*\}/gi, (m, hex, dec) => codePoint(hex ? parseInt(hex, 16) : Number(dec)) ?? m);
}

/** The LaTeX symbol commands we know, and simple super- and subscripts; unknown commands stay. */
function decodeLatex(s: string): string {
  let out = decodeUnicodeCommands(s)
    .replace(/\\(?:mathrm|text|textrm|mathit|textit|mathbf|textbf|operatorname)\{([^{}]*)\}/g, "$1")
    .replace(/\\([A-Za-z]+)(?![A-Za-z])|\\([%&_#${},;! ])/g, (m, name, sym) => LATEX[name ?? sym] ?? m)
    .replace(/\^\{([0-9+\-\u2212]{1,4})\}|\^([0-9+\-\u2212])/g, (m, a, b) => Array.from(a ?? b, (c: string) => SUP[c] ?? c).join(""))
    .replace(/_\{([0-9+-]{1,4})\}|_([0-9])/g, (m, a, b) => Array.from(a ?? b, (c: string) => SUB[c] ?? c).join(""));
  // Braces left round a single decoded piece, as in {\textendash}.
  out = out.replace(/\{([^{}\\]*)\}/g, "$1");
  return out;
}

/** HTML entities: numeric, and the named ones sources actually use. */
export function decodeEntities(s: string): string {
  return s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([A-Za-z]{2,8}));/gi, (m, dec, hex, name) => {
    if (dec || hex) return codePoint(dec ? Number(dec) : parseInt(hex, 16)) ?? m;
    return ENTITIES[name] ?? ENTITIES[name.toLowerCase()] ?? m;
  });
}

/**
 * Text as a reader should see it. Inline maths ($...$) is replaced by what it decodes to only when that is
 * plain characters, so "$5 and $10" and real formulae are kept; \unicode{...} and \textendash-style
 * commands outside maths are decoded too, as are HTML entities.
 */
export function decodeTextMarkup(text: string): string;
export function decodeTextMarkup(text: string | null | undefined): string | null | undefined;
export function decodeTextMarkup(text: string | null | undefined): string | null | undefined {
  if (!text || !/[\\&$]/.test(text)) return text;
  let s = text.replace(/\$\$?([^$\n]{1,80}?)\$\$?/g, (m, inner: string) => {
    if (!/[\\^_]/.test(inner)) return m;
    const d = decodeLatex(inner).trim();
    return /[\\{}^]/.test(d) ? m : d;
  });
  s = decodeUnicodeCommands(s).replace(/\\(text(?:endash|emdash|quoteright|quoteleft|quotedblleft|quotedblright)|ldots)(?![A-Za-z])(?:\{\}| )?/g, (m, name) => LATEX[name] ?? m);
  return decodeEntities(s);
}
