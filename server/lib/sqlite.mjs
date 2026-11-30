import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const schema = readFileSync(new URL('../drizzle/0000_santa.sql', import.meta.url), 'utf8');

export function openDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(path);
  database.exec('PRAGMA busy_timeout = 5000');
  database.exec('BEGIN IMMEDIATE');
  try {
    const { user_version: version } = database.prepare('PRAGMA user_version').get();
    if (version === 0) {
      database.exec(schema);
      database.exec('PRAGMA user_version = 1');
    } else if (version !== 1) {
      throw new Error('Unsupported SQLite schema version: ' + version);
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    database.close();
    throw error;
  }
  return database;
}

export function sqliteBinding(database) {
  return {
    prepare(sql) {
      const query = database.prepare(sql);
      return {
        bind(...params) {
          return {
            first: async () => query.get(...params) ?? null,
            all: async () => ({ results: query.all(...params) }),
            run: async () => ({ meta: { changes: query.run(...params).changes } }),
          };
        },
      };
    },
  };
}
