// The process that reads one uploaded file and ends (see convert.ts for why and with which limits).
import { readFileSync } from "node:fs";
import { unzipSkill, ZipError } from "../skills/zip.js";
import type { ConvertJob, ConvertReply, ConvertResults } from "./convert.js";
import { htmlToMarkdown } from "./html.js";
import { normalise, ReadError } from "./normalise.js";
import { pdfText } from "./pdf-text.js";

async function run(job: ConvertJob): Promise<ConvertResults[ConvertJob["kind"]]> {
  if (job.kind === "pdf") return pdfText(new Uint8Array(readFileSync(job.path)), job.keepChars);
  if (job.kind === "zip") return unzipSkill(job.data, job.limits);
  const n = normalise(htmlToMarkdown(job.text, job.keepChars));
  return { text: n.text.slice(0, job.keepChars), cut: n.text.length > job.keepChars, invisible_removed: n.invisible_removed };
}

process.once("message", (job: ConvertJob) => {
  run(job).then((value): ConvertReply => ({ ok: true, value }), (e: unknown): ConvertReply =>
    e instanceof ReadError || e instanceof ZipError ? { ok: false, code: e.code, message: e.message } : { ok: false, code: "conversion_failed", message: "The file couldn't be read." })
    .then((r) => process.send!(r, () => process.exit(0)));
});
