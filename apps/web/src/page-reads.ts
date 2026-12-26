/**
 * The first reads of each page, by path, so a link pointed at or pressed can start them before
 * its click (C12's slowness item 3; App's prefetcher). A page lists here the keys and reads its own
 * `useRead` calls use, so the prefetched value is the one the page draws. This file is loaded
 * with the shell: it holds no page code, only the calls.
 */
export type PageRead = readonly [key: string, read: () => Promise<unknown>];

type Reader = (api: never) => PageRead[];

const readers = new Map<string, Reader>();

/** A page names its first reads (called once, from the module that defines the keys). */
export function registerReads(path: string, reads: Reader): void {
  readers.set(path, reads);
}

export function readsFor(path: string, api: unknown): PageRead[] {
  const reads = readers.get(path);
  return reads === undefined ? [] : reads(api as never);
}
