/**
 * The report as a real PDF file (A4 landscape), built in the browser.
 *
 * jsPDF and its table plugin are imported on demand, so they cost nothing until
 * an admin asks for a PDF. A report too wide for one page splits its columns
 * across pages with the contractor's name repeated on each.
 *
 * Text is set in DejaVu Sans, embedded from /fonts/DejaVuSans.ttf (free licence
 * beside it), so the peso sign, accents, Greek and Cyrillic print correctly; the
 * PDF built-in fonts cover Western European text only.
 *
 * ponytail: one regular weight, no bold (headers are shaded instead). DejaVu has
 * no emoji or Chinese/Japanese/Korean glyphs — those print as blanks. Add a
 * second font file if a profile ever needs them.
 */

const FONT = 'DejaVuSans';
let fontBase64: Promise<string> | null = null;

/** The font file as base64 (what jsPDF's file system takes), fetched once per page load. */
const loadFont = (): Promise<string> => {
  fontBase64 ??= fetch(`/fonts/${FONT}.ttf`)
    .then((r) => {
      if (!r.ok) throw new Error(`font: HTTP ${r.status}`);
      return r.arrayBuffer();
    })
    .then((buf) => {
      const bytes = new Uint8Array(buf);
      let bin = '';
      // Chunked: spreading the whole file into one call overflows the stack.
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return btoa(bin);
    })
    .catch((err) => {
      fontBase64 = null; // let the next click retry
      throw err;
    });
  return fontBase64;
};

export const contractorReportPdf = async (
  title: string,
  subtitle: string,
  t: { header: string[]; rows: string[][] },
): Promise<Blob> => {
  const [{ jsPDF }, { autoTable }, font] = await Promise.all([
    import('jspdf'),
    import('jspdf-autotable'),
    loadFont(),
  ]);
  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
  doc.addFileToVFS(`${FONT}.ttf`, font);
  doc.addFont(`${FONT}.ttf`, FONT, 'normal');
  doc.setFont(FONT);
  doc.setProperties({ title });
  doc.setFontSize(14);
  doc.text(title, 40, 40);
  doc.setFontSize(9);
  doc.setTextColor(92, 102, 119);
  doc.text(subtitle, 40, 56);
  autoTable(doc, {
    head: [t.header],
    body: t.rows,
    startY: 68,
    margin: 40,
    styles: { font: FONT, fontStyle: 'normal', fontSize: 7, cellPadding: 3, overflow: 'linebreak' },
    headStyles: { fontStyle: 'normal', fillColor: [243, 244, 246], textColor: [17, 24, 39] },
    horizontalPageBreak: true,
    horizontalPageBreakRepeat: 0,
    didDrawPage: () => {
      const { width, height } = doc.internal.pageSize;
      doc.setFont(FONT);
      doc.setFontSize(8);
      doc.text(`Page ${doc.getNumberOfPages()}`, width - 40, height - 20, { align: 'right' });
    },
  });
  return doc.output('blob');
};
