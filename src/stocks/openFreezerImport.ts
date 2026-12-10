import { pickFiles } from '../lib/download';
import { toast } from '../notebook/store';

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
