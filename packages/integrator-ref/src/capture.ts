/**
 * Bounded in-memory capture of a verify stream that keeps its HEAD and its TAIL.
 *
 * A head-only cap (the previous `appendCapped`) dropped everything past the cap,
 * and a verify's verdict prints at the END: 524 of 1,211 recorded game_one verify
 * logs exceed 1 MiB (p90 2.4 MB, max 4.2 MB), so `categorize` read the head of
 * those and quoted whatever err-ish line the first megabyte happened to end on
 * (2026-11-21 replay: `[Write-Error]` trailers, `0 failed` summaries, `... ok`).
 * The head is kept too: an early abort's cause, and the run's own banner.
 */
export interface HeadTailCapture {
  append(chunk: string): void;
  /** Head, then (when anything was dropped) an elision marker, then the tail. */
  text(): string;
}

export function createHeadTailCapture(cap: number): HeadTailCapture {
  const headCap = Math.floor(cap / 2);
  const tailCap = cap - headCap;
  let head = "";
  let tail = "";
  let dropped = 0;
  return {
    append(chunk: string): void {
      if (head.length < headCap) {
        const room = headCap - head.length;
        head += chunk.slice(0, room);
        chunk = chunk.slice(room);
      }
      if (chunk.length === 0) return;
      tail += chunk;
      // Amortised trim: let the tail grow to 2x before slicing, so a stream of
      // small chunks is not O(n^2) in copies.
      if (tail.length > tailCap * 2) {
        dropped += tail.length - tailCap;
        tail = tail.slice(-tailCap);
      }
    },
    text(): string {
      const over = Math.max(0, tail.length - tailCap);
      const elided = dropped + over;
      if (elided === 0) return head + tail;
      return `${head}\n…[${elided} chars elided by the integrator capture]…\n${tail.slice(over)}`;
    },
  };
}
