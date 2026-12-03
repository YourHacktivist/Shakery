/**
 * Shared by the seed build and the main process (D-062): French spacing of the texts written by
 * the corrections, a no-break space before the high punctuation and inside the guillemets.
 */
export function frenchSpacing(text: string): string {
  return text.replace(/ ([:;?!%»])/g, ' $1').replace(/« /g, '« ')
}
