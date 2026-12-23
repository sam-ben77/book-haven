import Database from 'better-sqlite3'

export type Migration = (db: Database.Database) => void

/**
 * Apply the steps after the database's user_version, each in its own transaction.
 * Append new steps; never edit or reorder released ones. Databases from before
 * versioning report 0, so every first step must also accept an existing schema.
 */
export function migrate(db: Database.Database, migrations: readonly Migration[]): void {
  const current = db.pragma('user_version', { simple: true }) as number
  if (current > migrations.length)
    throw new Error('This database was created by a newer version of Book Haven. Update the app to open it.')
  for (const [offset, step] of migrations.slice(current).entries()) {
    db.transaction(() => {
      step(db)
      db.pragma(`user_version = ${current + offset + 1}`)
    }).immediate()
  }
}

export function openDatabase(
  path: string,
  migrations: readonly Migration[],
  synchronous?: 'FULL'
): Database.Database {
  const db = new Database(path)
  try {
    db.pragma('journal_mode = WAL')
    if (synchronous) db.pragma(`synchronous = ${synchronous}`)
    migrate(db, migrations)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
