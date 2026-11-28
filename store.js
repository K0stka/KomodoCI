import { DatabaseSync } from 'node:sqlite';
import { mappingName, matchesRef } from './events.js';

export function openStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS rules (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, repo TEXT NOT NULL, event TEXT NOT NULL,
      ref TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, enabled INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS matching_rules ON rules(repo,event,enabled);
    CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, repo TEXT NOT NULL, event TEXT NOT NULL,
      ref TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, status TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '', createdAt INTEGER NOT NULL, updateId TEXT
    );
    CREATE INDEX IF NOT EXISTS pending_runs ON runs(status,id);
  `);
  const statement = sql => db.prepare(sql);

  return {
    rules: () => statement('SELECT * FROM rules ORDER BY id DESC').all()
      .map(rule => ({ ...rule, name: mappingName(rule), enabled: Boolean(rule.enabled) })),
    runs: () => statement('SELECT id,name,repo,event,ref,action,target,status,detail,createdAt FROM runs ORDER BY id DESC LIMIT 50')
      .all().map(run => ({ ...run, createdAt: new Date(run.createdAt).toISOString() })),
    saveRule(rule, id) {
      const fields = [rule.name, rule.repo, rule.event, rule.ref, rule.action, rule.target, Number(rule.enabled)];
      if (id) return statement('UPDATE rules SET name=?,repo=?,event=?,ref=?,action=?,target=?,enabled=? WHERE id=?')
        .run(...fields, id).changes ? id : null;
      return statement('INSERT INTO rules (name,repo,event,ref,action,target,enabled) VALUES (?,?,?,?,?,?,?)')
        .run(...fields).lastInsertRowid;
    },
    deleteRule: id => statement('DELETE FROM rules WHERE id=?').run(id).changes,
    enqueue(id, event) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const fresh = statement('INSERT OR IGNORE INTO deliveries (id) VALUES (?)').run(id).changes;
        let queued = 0;
        if (fresh) {
          const rules = statement('SELECT * FROM rules WHERE repo=? AND event=? AND enabled=1 ORDER BY id')
            .all(event.repo, event.event);
          const insert = statement(`INSERT INTO runs (name,repo,event,ref,action,target,status,createdAt)
            VALUES (?,?,?,?,?,?,'queued',?)`);
          for (const rule of rules) {
            if (!matchesRef(rule.ref, event.ref)) continue;
            insert.run(mappingName(rule), rule.repo, rule.event, event.ref, rule.action, rule.target, Date.now());
            queued++;
          }
        }
        db.exec('COMMIT');
        return { duplicate: !fresh, queued };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    recover() {
      db.exec(`
        UPDATE runs SET status='unknown', detail='Interrupted while starting the Komodo request.'
        WHERE status='running' AND updateId IS NULL;
        UPDATE runs SET status='queued' WHERE status='running' AND updateId IS NOT NULL;
      `);
    },
    claim: () => statement(`UPDATE runs SET status='running'
      WHERE id=(SELECT id FROM runs WHERE status='queued' ORDER BY id LIMIT 1) RETURNING *`).get(),
    recordUpdate: (id, updateId) => statement('UPDATE runs SET updateId=? WHERE id=?').run(updateId, id),
    finish: (id, status, detail) => statement('UPDATE runs SET status=?,detail=? WHERE id=?').run(status, detail, id),
  };
}
