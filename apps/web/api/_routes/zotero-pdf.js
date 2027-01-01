// Vercel Serverless Function: /api/zotero-pdf
//
// A paper's PDF from the owner's Zotero library, for the Learn view to render. Zotero's file storage
// sends no CORS headers, so a browser cannot fetch it directly: the file is passed through here, with
// the Zotero API key kept on the server.
//
//   GET ?doi=<doi>&title=<title>[&author=&year=&arxiv=][&item=<item key>] -> { ok, configured, found, hasPdf, pdfSyncedToCloud, zoteroItemKey, zoteroPdfKey }
//                                     where the paper is in Zotero (the same lookup the resync uses); `item`, the item
//                                     it is linked to, is read first. Its first author and year help tell it
//                                     from another paper of the same title
//   GET ?key=<attachment key>      -> the file itself, always served as application/pdf. Range requests
//                                     are passed through (206), so pdf.js can load a large file in parts
//                                     and no single response nears Vercel's body limit.
//
// Read only. Sits behind the viewer's password like every other route.

import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { checkPaperInZotero, fetchZoteroFile, normalizeDoi, resolveZoteroUserId } from "../_zotero.js";

const KEY_PATTERN = /^[A-Z0-9]{8}$/;
const first = (v) => (Array.isArray(v) ? v[0] : v);

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ ok: false, error: "GET only." });
  }
  const apiKey = process.env.ZOTERO_API_KEY;
  if (!apiKey) return res.status(200).json({ ok: true, configured: false });

  const key = first(req.query?.key);
  try {
    const userId = await resolveZoteroUserId(apiKey, process.env.ZOTERO_USER_ID);

    if (typeof key !== "string" || !key) {
      const doi = normalizeDoi(first(req.query?.doi));
      const title = typeof first(req.query?.title) === "string" ? first(req.query.title).slice(0, 400) : "";
      if (!doi && !title) return res.status(400).json({ ok: false, error: "Pass key, or doi and title." });
      res.setHeader("Cache-Control", "no-store");
      const author = first(req.query?.author);
      const arxiv = first(req.query?.arxiv);
      const arxivId = typeof arxiv === "string" && /^\d{4}\.\d{4,5}(v\d+)?$/.test(arxiv) ? arxiv.replace(/v\d+$/, "") : undefined;
      const work = { apiKey, userId, doi, title, authors: typeof author === "string" && author ? [author.slice(0, 200)] : [], year: Number(first(req.query?.year)) || null, arxivId };
      const item = first(req.query?.item);
      const linked = typeof item === "string" && KEY_PATTERN.test(item) ? await checkPaperInZotero({ ...work, zoteroItemKey: item }) : null;
      // The linked item may be a saved web page, with the PDF on another copy.
      // Where that search fails, the linked item is still the answer.
      const other = linked?.hasPdf
        ? null
        : await checkPaperInZotero(work).catch((err) => {
            if (linked?.found) return null;
            throw err;
          });
      const found = linked?.found && !other?.hasPdf ? linked : other;
      return res.status(200).json({
        ok: true,
        configured: true,
        found: found.found,
        hasPdf: Boolean(found.hasPdf),
        pdfSyncedToCloud: Boolean(found.pdfSyncedToCloud),
        zoteroItemKey: found.zoteroItemKey ?? null,
        zoteroPdfKey: found.zoteroPdfKey ?? null,
      });
    }

    if (!KEY_PATTERN.test(key)) return res.status(400).json({ ok: false, error: "Bad key." });
    const range = typeof req.headers?.range === "string" && /^bytes=\d*-\d*$/.test(req.headers.range) ? req.headers.range : undefined;
    const upstream = await fetchZoteroFile({ apiKey, userId, key, range });
    if (upstream.status === 404) return res.status(404).json({ ok: false, error: "Zotero has no file for this attachment (it may not have synced to Zotero's storage yet)." });
    if (!upstream.ok || !upstream.body) return res.status(502).json({ ok: false, error: `Zotero answered HTTP ${upstream.status} for the file.` });

    res.statusCode = upstream.status === 206 ? 206 : 200;
    // Whatever the attachment is, it is only ever handed to the browser as a PDF.
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, max-age=3600");
    for (const h of ["content-length", "content-range", "etag"]) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (req.method === "HEAD") {
      await upstream.body.cancel();
      return res.end();
    }
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (err) {
    if (res.headersSent) return res.end();
    return res.status(502).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
