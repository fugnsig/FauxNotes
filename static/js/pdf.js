// Minimal PDF writer, the same layout as pennotes/pdf.py, so PDFs work without the PC.
const A4_W = 595.28;
const A4_H = 841.89;

/** Build a PDF (Blob) with one A4 page per JPEG: `pages` is [{ jpg: Uint8Array, w, h }]. */
export function buildPdf(pages, title = "Note") {
  const enc = new TextEncoder();
  const parts = [];
  const offsets = [];
  let size = 0;
  const put = (data) => {
    const bytes = typeof data === "string" ? enc.encode(data) : data;
    parts.push(bytes);
    size += bytes.length;
  };
  const object = (...body) => {
    offsets.push(size);
    put(`${offsets.length} 0 obj\n`);
    body.forEach(put);
    put("\nendobj\n");
  };
  const safeTitle = String(title).replace(/[^\x20-\x7e]/g, "?").replace(/[()\\]/g, " ").slice(0, 200);

  put("%PDF-1.4\n");
  put(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])); // marks the file as binary
  // Objects 1 to 3 are fixed; page i then uses 4+3i (picture), 5+3i (content) and 6+3i (page).
  object("<< /Type /Catalog /Pages 2 0 R >>");
  object(`<< /Type /Pages /Kids [${pages.map((_, i) => `${6 + 3 * i} 0 R`).join(" ")}] /Count ${pages.length} >>`);
  object(`<< /Title (${safeTitle}) /Producer (FauxNotes) >>`);
  pages.forEach(({ jpg, w, h }, i) => {
    const [pw, ph] = w > h ? [A4_H, A4_W] : [A4_W, A4_H];
    const scale = Math.min(pw / w, ph / h);
    const nums = [w * scale, h * scale, (pw - w * scale) / 2, (ph - h * scale) / 2].map((n) => n.toFixed(3));
    const content = `q ${nums[0]} 0 0 ${nums[1]} ${nums[2]} ${nums[3]} cm /Im0 Do Q`;
    object(`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`, jpg, "\nendstream");
    object(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    object(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 ${4 + 3 * i} 0 R >> >> /Contents ${5 + 3 * i} 0 R >>`);
  });
  const xref = size;
  put(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`);
  for (const off of offsets) put(`${String(off).padStart(10, "0")} 00000 n \n`);
  put(`trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: "application/pdf" });
}
