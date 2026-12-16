// Node can signal normal decoder EOF on a truncated frame. Check the first
// frame's physical extent before trusting it for search. RFC 8878 §3.1.1.
// The decoder still validates payloads and checksums. Unrecognized or
// multi-frame streams keep the normal read path without caching search evidence.
export class ZstdFrameCheck {
  verifiedSize?: number;
  private bytes = 0;
  private nextBlock = 0;
  private checksumBytes = 0;
  private pending?: Buffer;
  private end?: number;

  add(chunk: Buffer) {
    const start = this.bytes - (this.pending?.length ?? 0);
    this.bytes += chunk.length;
    if (this.end !== undefined) return;
    const data = this.pending ? Buffer.concat([this.pending, chunk]) : chunk;
    this.pending = undefined;

    if (!this.nextBlock) {
      if (data.length < 5) { this.pending = data; return; }
      if (data.readUInt32LE(0) !== 0xfd2fb528) { this.end = 0; return; }
      const flags = data[4], single = Boolean(flags & 0x20);
      const dictionary = [0, 1, 2, 4][flags & 3];
      const contentSize = [single ? 1 : 0, 2, 4, 8][flags >>> 6];
      this.checksumBytes = flags & 4 ? 4 : 0;
      this.nextBlock = 5 + (single ? 0 : 1) + dictionary + contentSize;
    }
    while (this.nextBlock < this.bytes) {
      const offset = this.nextBlock - start;
      if (offset + 3 > data.length) { this.pending = data.subarray(offset); return; }
      const header = data.readUIntLE(offset, 3);
      const type = (header >>> 1) & 3;
      // A run-length encoded block stores just one byte.
      this.nextBlock += 3 + (type === 1 ? 1 : header >>> 3);
      if (header & 1) {
        this.end = this.nextBlock + this.checksumBytes;
        return;
      }
    }
  }

  finish(consumed: number) {
    if (this.end === undefined || this.end > this.bytes) throw new Error("Truncated Zstandard session");
    if (this.end === this.bytes && consumed === this.bytes) this.verifiedSize = this.bytes;
  }
}
