/** Environment text is printed to an operator terminal: drop control characters and cap length. */
export function printable(value: string): string {
  return Array.from(value, (ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? '?' : ch;
  }).join('').slice(0, 64);
}
