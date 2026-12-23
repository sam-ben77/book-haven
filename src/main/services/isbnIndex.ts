import type Database from 'better-sqlite3'

// A record can hold a comma-separated list of ISBNs, with or without hyphens.
const isbnValues = (isbn: string): string =>
  `json_each('[' || replace(json_quote(lower(replace(replace(${isbn}, '-', ''), ' ', ''))), ',', '","') || ']') WHERE length(value) IN (10, 13)`

/** Keep one row per normalized ISBN. Triggers cover every import path. */
export function createIsbnIndex(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS book_isbns (
      isbn TEXT NOT NULL, book_rowid INTEGER NOT NULL, PRIMARY KEY (isbn, book_rowid)
    ) WITHOUT ROWID;
    INSERT OR IGNORE INTO book_isbns SELECT value, books.rowid FROM books, ${isbnValues('books.isbn')} AND books.isbn <> '';
    CREATE TRIGGER IF NOT EXISTS book_isbns_insert AFTER INSERT ON books WHEN new.isbn <> '' BEGIN
      INSERT OR IGNORE INTO book_isbns SELECT value, new.rowid FROM ${isbnValues('new.isbn')};
    END;
    CREATE TRIGGER IF NOT EXISTS book_isbns_update AFTER UPDATE OF isbn ON books WHEN new.isbn <> old.isbn BEGIN
      DELETE FROM book_isbns WHERE book_rowid = old.rowid AND isbn IN (SELECT value FROM ${isbnValues('old.isbn')});
      INSERT OR IGNORE INTO book_isbns SELECT value, new.rowid FROM ${isbnValues('new.isbn')};
    END;
    CREATE TRIGGER IF NOT EXISTS book_isbns_delete AFTER DELETE ON books WHEN old.isbn <> '' BEGIN
      DELETE FROM book_isbns WHERE book_rowid = old.rowid AND isbn IN (SELECT value FROM ${isbnValues('old.isbn')});
    END;
    DROP INDEX IF EXISTS books_with_isbn;`)
}

/** Matches nothing when @isbn is empty. */
export const isbnMatches = 'SELECT book_rowid FROM book_isbns WHERE isbn = @isbn'
