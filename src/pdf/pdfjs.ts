/**
 * pdf.js, loaded on first use. The library and its worker are bundled compressed (see vite.config.ts)
 * and started from Blob URLs: the app stays small and quick to start, and it works in the single-file
 * build opened from disk (file://), where scripts cannot be loaded from separate files.
 */
import type * as PdfJs from 'pdfjs-dist';
import { gunzipSync, strFromU8 } from 'fflate';
import library from 'pdfjs-dist/legacy/build/pdf.min.mjs?gzip';
import worker from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?gzip';
import { DOCUMENT_OPTIONS } from './extract';

type Lib = typeof PdfJs;

let lib: Promise<Lib> | null = null;

function unpack(base64: string): string {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return strFromU8(gunzipSync(bytes));
}
const scriptUrl = (code: string) => URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));

/**
 * The worker as a classic script: pages opened from disk (file://) cannot start module workers.
 * Its only module syntax is the final export and import.meta (used by rarely needed image decoders).
 */
const classicWorker = (code: string) => code.replace(/export\s*\{[^}]*\};?\s*$/, '').replace(/import\.meta\.url/g, 'self.location.href');

export function loadPdfjs(): Promise<Lib> {
  lib ??= (async () => {
    const libUrl = scriptUrl(unpack(library));
    let pdfjs: Lib;
    try {
      pdfjs = (await import(/* @vite-ignore */ libUrl)) as Lib;
    } finally {
      URL.revokeObjectURL(libUrl);
    }
    const workerUrl = scriptUrl(classicWorker(unpack(worker)));
    try {
      pdfjs.GlobalWorkerOptions.workerPort = new Worker(workerUrl, { name: 'pdf.js' });
    } catch (err) {
      URL.revokeObjectURL(workerUrl);
      throw err;
    }
    return pdfjs;
  })().catch((err: unknown) => {
    lib = null;
    throw err;
  });
  return lib;
}

export async function openPdf(data: Uint8Array): Promise<PdfJs.PDFDocumentProxy> {
  const pdfjs = await loadPdfjs();
  return pdfjs.getDocument({ data, ...DOCUMENT_OPTIONS }).promise;
}
