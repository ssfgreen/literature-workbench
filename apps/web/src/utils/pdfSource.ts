// Whether a work's PDF can be read from Zotero (focus mode, the Read view and the full text page).

/** What a work needs for its PDF to be read from Zotero: its PDF's key, or a DOI to look the PDF up by. */
export interface PdfSource {
  doi?: string | null;
  zotero_item_key?: string | null;
  zotero_pdf_key?: string;
  zotero_pdf_synced?: boolean | null;
}

/** True when the work's PDF can be read from Zotero. A catalogue paper carries its PDF's key; another work is looked up by its DOI. */
export function canReadPdf(w: PdfSource | undefined): boolean {
  return (!!w?.zotero_pdf_key && w.zotero_pdf_synced !== false) || (!w?.zotero_pdf_key && !!w?.doi && !!w?.zotero_item_key);
}
