// ---------------------------------------------------------------------------
// Envelope number normalisation at the Nitro boundary.
//
// Native engines hold envelope counters (`epoch`, `seq`) as 64-bit integers
// (Kotlin Long, Swift Int64). Nitro maps a 64-bit integer to a JS bigint, while
// newer hosts emit plain numbers. Everything past the transport compares these
// fields as JS numbers, so they are converted here, once, on the way in.
// ---------------------------------------------------------------------------

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

/**
 * Convert a native envelope counter to a JS number.
 * Accepts a finite number or a bigint within the safe integer range; returns
 * `undefined` for anything else so each caller keeps its own fallback.
 */
export function toEnvelopeNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === 'bigint') {
    return raw >= MIN_SAFE && raw <= MAX_SAFE ? Number(raw) : undefined;
  }
  return undefined;
}
