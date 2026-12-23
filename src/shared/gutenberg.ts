/** The Project Gutenberg ebook number of a catalog record, or null for other sources. */
export function gutenbergNumber(bookId: string): string | null {
  return /^gutenberg:([1-9]\d{0,8})$/.exec(bookId)?.[1] ?? null
}
