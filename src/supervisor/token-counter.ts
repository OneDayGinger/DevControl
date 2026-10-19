/**
 * Conservative token accounting without a tokenizer (DC-P3-SPEC-v3 §2.4): a byte-level BPE
 * token always covers at least one byte, so the UTF-8 byte length is an upper bound on the
 * token count. Limits and cost reservations use this bound, never an optimistic estimate.
 */
export function countTokensUpperBound(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}
