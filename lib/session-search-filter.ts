import { SessionFileCache } from "./session-file-cache.ts";

// Keep ranks independent so a few large filters cannot evict useful start times.
type CachedSearchFilter = { startedAt: number; bits: Uint32Array; absent?: string };
const searchFilters = new SessionFileCache<CachedSearchFilter>(48 * 1024 * 1024, "scan-resistant");

// Only use ASCII queries where folding an ASCII match is independent of the
// surrounding characters. Other queries and contextual locales use the exact scan.
const contextualLocale = /^(az|lt|tr)(-|$)/i.test(Intl.DateTimeFormat().resolvedOptions().locale);

function trigramHash(trigram: number) {
  return Math.imul(trigram, 0x9e3779b1) >>> 0;
}

export function searchProbe(query: string) {
  if (contextualLocale || !/^[ -~]{3,200}$/.test(query)) return;
  const literal = query.toLocaleLowerCase();
  const hashes: number[] = [];
  for (let i = 2; i < literal.length; i++) {
    hashes.push(trigramHash(literal.charCodeAt(i - 2) << 14 | literal.charCodeAt(i - 1) << 7 | literal.charCodeAt(i)));
  }
  return { literal, hashes };
}

// Each half of the hash selects one bit. A collision only triggers an exact scan.
function word(bits: Uint32Array, key: number) {
  return (key >>> 5) & (bits.length - 1);
}

function hasBit(bits: Uint32Array, key: number) {
  return bits[word(bits, key)] & (1 << key);
}

function setBit(bits: Uint32Array, key: number) {
  bits[word(bits, key)] |= 1 << key;
}

type Probe = NonNullable<ReturnType<typeof searchProbe>>;

export function cachedFilter(path: string, revision: string) {
  return searchFilters.get(path, revision);
}

export function rulesOutMatch({ bits, absent }: CachedSearchFilter, probe: Probe) {
  if (absent && probe.literal.includes(absent)) return true;
  for (const h of probe.hashes) {
    if (!hasBit(bits, h) || !hasBit(bits, h >>> 16)) return true;
  }
  return false;
}

// The rolling 21 bits carry the last two characters across decoder chunks.
// Folding before projecting to seven bits includes Unicode mappings such as K → k.
// Extra bits from non-ASCII characters and line boundaries can only add candidates.
export class TrigramFilterBuilder {
  readonly bits: Uint32Array;
  private trigram = 0;

  constructor(compressedBytes: number) {
    this.bits = new Uint32Array(compressedBytes >= 2048 ? 1024 : 128);
  }

  add(folded: string) {
    const bits = this.bits;
    let trigram = this.trigram;
    for (let i = 0; i < folded.length; i++) {
      const next = ((trigram << 7) | (folded.charCodeAt(i) & 127)) & 0x1fffff;
      if (next === trigram) continue;
      trigram = next;
      const h = trigramHash(trigram);
      setBit(bits, h);
      setBit(bits, h >>> 16);
    }
    this.trigram = trigram;
  }
}

export function saveFilter(path: string, revision: string, { bits, startedAt, absent }: CachedSearchFilter) {
  const bytes = bits.byteLength + Buffer.byteLength(path) + revision.length + (absent?.length ?? 0) * 2 + 160;
  searchFilters.set(path, revision, { bits, startedAt, absent }, bytes);
}
