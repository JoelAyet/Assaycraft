import { join, extname } from '../lib/path';
import type { Vault, VaultEntry } from './types';

/** Recursively list all files under `dir`. Directories named in `skip` are not entered. */
export async function walk(vault: Vault, dir: string, skip: (entry: VaultEntry) => boolean = () => false): Promise<VaultEntry[]> {
  if (vault.walk) return vault.walk(dir, skip);
  const out: VaultEntry[] = [];
  const visit = async (d: string) => {
    const subdirs: string[] = [];
    for (const entry of await vault.list(d)) {
      if (skip(entry)) continue;
      out.push(entry);
      if (entry.kind === 'directory') subdirs.push(entry.path);
    }
    if (subdirs.length) await Promise.all(subdirs.map(visit));
  };
  await visit(dir);
  return out;
}

export async function copyFile(vault: Vault, from: string, to: string): Promise<void> {
  try {
    await vault.write(to, await vault.readBlob(from));
  } finally {
    releasePath(vault, to);
  }
}

export async function moveFile(vault: Vault, from: string, to: string): Promise<void> {
  if (from === to) return;
  try {
    if (vault.moveFile) return await vault.moveFile(from, to);
    await copyFile(vault, from, to);
    await vault.remove(from);
  } finally {
    releasePath(vault, from);
    releasePath(vault, to);
  }
}

export async function copyDir(vault: Vault, from: string, to: string): Promise<void> {
  await vault.mkdir(to);
  for (const entry of await walk(vault, from)) {
    const rel = entry.path.slice(from.length + 1);
    if (entry.kind === 'directory') await vault.mkdir(join(to, rel));
    else await copyFile(vault, entry.path, join(to, rel));
  }
}

export async function moveDir(vault: Vault, from: string, to: string): Promise<void> {
  if (from === to) return;
  try {
    await copyDir(vault, from, to);
    await vault.remove(from);
  } finally {
    for (const p of [...(reservedPaths.get(vault) ?? [])]) {
      if (p === from || p.startsWith(from + '/')) releasePath(vault, p);
    }
  }
}

const reservedPaths = new WeakMap<Vault, Set<string>>();

/** Release a path reserved by `uniquePath` once written (or aborted). */
export function releasePath(vault: Vault, path: string): void {
  reservedPaths.get(vault)?.delete(path);
}

/** Returns a path in `dir` for `fileName` that does not exist yet: "gel.png", "gel (2).png", … */
export async function uniquePath(vault: Vault, dir: string, fileName: string): Promise<string> {
  let reserved = reservedPaths.get(vault);
  if (!reserved) {
    reserved = new Set();
    reservedPaths.set(vault, reserved);
  }
  const extLen = extname(fileName).length;
  const ext = fileName.slice(fileName.length - extLen);
  const base = fileName.slice(0, fileName.length - extLen);
  let candidate = join(dir, fileName);
  for (let n = 2; reserved.has(candidate) || (await vault.exists(candidate)); n++) {
    candidate = join(dir, `${base} (${n})${ext}`);
  }
  reserved.add(candidate);
  const timer = setTimeout(() => reserved.delete(candidate), 10_000);
  if (typeof timer === 'object' && 'unref' in timer) timer.unref();
  return candidate;
}
