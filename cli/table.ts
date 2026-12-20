/**
 * Text that stays on its line. A title can hold line breaks, or escape codes that would recolour
 * or clear the terminal it is printed in; each becomes a space.
 */
export const oneLine = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ");

/** Columns wide enough for their longest value. The last is not padded, so put long text there. */
export function formatTable(headings: string[], rows: (string | number)[][]) {
  const lines = [headings, ...rows.map((row) => row.map((cell) => oneLine(String(cell))))];
  const widths = headings.map((_, column) => Math.max(...lines.map((line) => line[column].length)));
  return lines
    .map((line) => line.map((cell, column) => (column === line.length - 1 ? cell : cell.padEnd(widths[column]))).join("  "))
    .join("\n") + "\n";
}
