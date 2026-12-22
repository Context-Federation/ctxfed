// Builds small, valid PDFs for tests: one page per entry, each line of text drawn with Helvetica, or an empty page
// (no text layer, as a scan without OCR) for null. Offsets in the cross-reference table are computed, so readers
// accept the file without repairing it.
import { deflateSync } from "node:zlib";

export function makePdf(pages: (string[] | null)[], opts: { password?: boolean } = {}): Buffer {
  const objects: string[] = [];
  const add = (body: string) => { objects.push(body); return objects.length; };
  const catalog = add("");                                   // filled below
  const pagesObj = add("");
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const kids: number[] = [];
  for (const lines of pages) {
    let content = "";
    if (lines) {
      content = "BT /F1 12 Tf 72 720 Td 14 TL\n" + lines.map((l) => `(${l.replace(/([\\()])/g, "\\$1")}) Tj T*`).join("\n") + "\nET";
    }
    const stream = add(`<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${stream} 0 R >>`));
  }
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objects[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => { offsets.push(Buffer.byteLength(out, "latin1")); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  const encrypt = opts.password ? " /Encrypt << /Filter /Standard /V 1 /R 2 /O <00> /U <00> /P -4 >>" : "";
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R${encrypt} /ID [<0123456789abcdef0123456789abcdef> <0123456789abcdef0123456789abcdef>] >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** A one-page PDF whose content stream is `content`, compressed: a small file that unpacks to a large page. */
export function packedPdf(content: string | Buffer): Buffer {
  const z = deflateSync(content, { level: 9 });
  const objects = [Buffer.from("<</Type/Catalog/Pages 2 0 R>>"), Buffer.from("<</Type/Pages/Kids[3 0 R]/Count 1>>"),
    Buffer.from("<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>"),
    Buffer.concat([Buffer.from(`<</Length ${z.length}/Filter/FlateDecode>>stream\n`), z, Buffer.from("\nendstream")]),
    Buffer.from("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>")];
  let out = Buffer.from("%PDF-1.4\n");
  const offsets = objects.map((o, i) => { const at = out.length; out = Buffer.concat([out, Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from("\nendobj\n")]); return at; });
  return Buffer.concat([out, Buffer.from(`xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${out.length}\n%%EOF\n`)]);
}
