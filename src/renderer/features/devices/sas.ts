export function pattern(hex: string) {
  if (!/^[0-9a-f]{32}$/.test(hex)) throw Error('BAD_INPUT');
  const bytes = Array.from({ length: 16 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  return {
    rows: bytes.map((b) => b.toString(2).padStart(8, '0')),
    gray: Array.from({ length: 9 }, (_, k) => 85 * ((bytes[k >> 2] >> (6 - 2 * (k % 4))) & 3)),
  };
}
