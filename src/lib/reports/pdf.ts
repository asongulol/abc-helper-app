/**
 * The report as a real PDF file (A4 landscape), built in the browser.
 *
 * jsPDF and its table plugin are imported on demand, so they cost nothing until
 * an admin asks for a PDF. A report too wide for one page splits its columns
 * across pages with the contractor's name repeated on each.
 *
 * ponytail: uses the PDF built-in fonts, which cover Western European text
 * (ñ, é, ·) only. A peso sign, emoji or non-Latin script prints as a wrong
 * character — embed a Unicode font with doc.addFont if a report ever needs one.
 */
export const contractorReportPdf = async (
  title: string,
  subtitle: string,
  t: { header: string[]; rows: string[][] },
): Promise<Blob> => {
  const [{ jsPDF }, { autoTable }] = await Promise.all([
    import('jspdf'),
    import('jspdf-autotable'),
  ]);
  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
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
    styles: { fontSize: 7, cellPadding: 3, overflow: 'linebreak' },
    headStyles: { fillColor: [243, 244, 246], textColor: [17, 24, 39] },
    horizontalPageBreak: true,
    horizontalPageBreakRepeat: 0,
    didDrawPage: () => {
      const { width, height } = doc.internal.pageSize;
      doc.setFontSize(8);
      doc.text(`Page ${doc.getNumberOfPages()}`, width - 40, height - 20, { align: 'right' });
    },
  });
  return doc.output('blob');
};
