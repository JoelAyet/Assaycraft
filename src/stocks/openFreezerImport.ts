import { pickFiles } from '../lib/download';
import type { DocMeta } from '../notebook/model';
import { toast } from '../notebook/store';
import type { Box, Freezer } from './freezers';

export async function openFreezerImport(opts: { space?: string; collectionPath?: string; files?: File[] } = {}): Promise<void> {
  const files = opts.files ?? (await pickFiles({ accept: '.xlsx,.xlsm,.csv,.tsv,.txt', multiple: true }));
  if (!files.length) return;
  try {
    const { showFreezerImportDialog } = await import('./FreezerImportDialog');
    await showFreezerImportDialog({ ...opts, files });
  } catch (err) {
    toast(`Could not read spreadsheet: ${(err as Error).message}`, 'error');
  }
}

export async function downloadFreezerTemplate(): Promise<void> {
  try {
    const { downloadFreezerTemplateFile } = await import('./freezerTemplate');
    downloadFreezerTemplateFile();
  } catch (err) {
    toast(`Could not generate template: ${(err as Error).message}`, 'error');
  }
}

export async function exportFreezerTemplate(freezer: Freezer, boxes: Box[], docs: Record<string, DocMeta>): Promise<void> {
  try {
    const { exportFreezerToXlsxFile } = await import('./freezerTemplate');
    await exportFreezerToXlsxFile(freezer, boxes, docs);
  } catch (err) {
    toast(`Could not export freezer: ${(err as Error).message}`, 'error');
  }
}
