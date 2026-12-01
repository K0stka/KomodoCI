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
    CREATE INDEX IF NOT EXISTS matching_rules_nocase ON rules(repo COLLATE NOCASE,event,enabled);
    DROP INDEX IF EXISTS matching_rules;
    CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, repo TEXT NOT NULL, event TEXT NOT NULL,
      ref TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, status TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '', createdAt INTEGER NOT NULL, updateId TEXT
    );
    CREATE INDEX IF NOT EXISTS pending_runs ON runs(status,id);
    CREATE TABLE IF NOT EXISTS github_repositories (
      name TEXT PRIMARY KEY COLLATE NOCASE, defaultBranch TEXT
    );
    CREATE TABLE IF NOT EXISTS github_refs (
      repo TEXT NOT NULL COLLATE NOCASE, kind TEXT NOT NULL, ref TEXT NOT NULL,
      PRIMARY KEY (repo, kind, ref)
    );
  `);
  const statement = sql => db.prepare(sql);
  const hasColumn = (table, name) => statement(`PRAGMA table_info(${table})`).all()
    .some(column => column.name === name);
  for (const table of ['rules', 'runs']) {
    if (!hasColumn(table, 'targetLabel')) db.exec(`ALTER TABLE ${table} ADD COLUMN targetLabel TEXT NOT NULL DEFAULT ''`);
  }
  if (!hasColumn('runs', 'ruleId')) db.exec('ALTER TABLE runs ADD COLUMN ruleId INTEGER');
  if (!hasColumn('runs', 'startedAt')) db.exec('ALTER TABLE runs ADD COLUMN startedAt INTEGER');
  if (!hasColumn('runs', 'durationMs')) db.exec('ALTER TABLE runs ADD COLUMN durationMs INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS runs_by_rule ON runs(ruleId)');

  function coalesceQueuedPushes() {
    // A resumed run already has a start time or update ID and must keep its place.
    db.exec(`DELETE FROM runs AS older
      WHERE older.status='queued' AND older.event='push'
        AND older.startedAt IS NULL AND older.updateId IS NULL
        AND EXISTS (
          SELECT 1 FROM runs AS newer
          WHERE newer.ruleId=older.ruleId AND newer.id>older.id
            AND newer.status='queued' AND newer.event='push'
            AND newer.startedAt IS NULL AND newer.updateId IS NULL
            AND newer.repo=older.repo COLLATE NOCASE AND newer.ref=older.ref
            AND newer.action=older.action AND newer.target=older.target
        )`);
  }

  return {
    rules: () => statement(`SELECT rules.*, latest.createdAt AS lastRunAt, latest.status AS lastRunStatus,
      latest.updateId AS lastRunUpdateId
      FROM rules LEFT JOIN runs AS latest ON latest.id = (
        SELECT id FROM runs WHERE ruleId = rules.id ORDER BY id DESC LIMIT 1
      ) ORDER BY rules.repo COLLATE NOCASE, rules.id`).all()
      .map(rule => ({
        ...rule, name: mappingName(rule), enabled: Boolean(rule.enabled),
        lastRunAt: rule.lastRunAt === null ? null : new Date(rule.lastRunAt).toISOString(),
      })),
    runs: () => statement('SELECT id,ruleId,name,repo,event,ref,action,target,targetLabel,status,detail,createdAt,updateId,durationMs FROM runs ORDER BY id DESC LIMIT 50')
      .all().map(run => ({ ...run, createdAt: new Date(run.createdAt).toISOString() })),
    repositories: () => statement('SELECT name,defaultBranch FROM github_repositories ORDER BY name').all(),
    refs: (repo, kind) => statement('SELECT ref FROM github_refs WHERE repo=? AND kind=? ORDER BY ref')
      .all(repo, kind).map(row => row.ref),
    observeRepository(name, defaultBranch, kind, ref) {
      statement(`INSERT INTO github_repositories (name,defaultBranch) VALUES (?,?)
        ON CONFLICT(name) DO UPDATE SET name=excluded.name,
          defaultBranch=COALESCE(excluded.defaultBranch,github_repositories.defaultBranch)`).run(name, defaultBranch);
      if (kind === 'branches' && defaultBranch) {
        statement('INSERT OR IGNORE INTO github_refs (repo,kind,ref) VALUES (?,?,?)').run(name, kind, defaultBranch);
      }
      statement('INSERT OR IGNORE INTO github_refs (repo,kind,ref) VALUES (?,?,?)').run(name, kind, ref);
    },
    saveRule(rule, id) {
      const enabled = rule.enabled === undefined ? null : Number(rule.enabled);
      const fields = [rule.name, rule.repo, rule.event, rule.ref, rule.action, rule.target, rule.targetLabel, enabled];
      const saved = id ? statement(`UPDATE rules SET name=?,repo=?,event=?,ref=?,action=?,target=?,targetLabel=?,
        enabled=COALESCE(?,enabled) WHERE id=? RETURNING id,enabled`).get(...fields, id)
        : statement(`INSERT INTO rules (id,name,repo,event,ref,action,target,targetLabel,enabled)
        VALUES (MAX(COALESCE((SELECT MAX(id) FROM rules),0), COALESCE((SELECT MAX(ruleId) FROM runs),0))+1,
          ?,?,?,?,?,?,?,?) RETURNING id,enabled`).get(...fields);
      return saved ? { id: saved.id, enabled: Boolean(saved.enabled) } : null;
    },
    deleteRule: id => statement('DELETE FROM rules WHERE id=?').run(id).changes,
    enqueue(id, event) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const fresh = statement('INSERT OR IGNORE INTO deliveries (id) VALUES (?)').run(id).changes;
        let queued = 0;
        if (fresh) {
          const rules = statement('SELECT * FROM rules WHERE repo=? COLLATE NOCASE AND event=? AND enabled=1 ORDER BY id')
            .all(event.repo, event.event);
          const insert = statement(`INSERT INTO runs (ruleId,name,repo,event,ref,action,target,targetLabel,status,createdAt)
            VALUES (?,?,?,?,?,?,?,?,'queued',?)`);
          for (const rule of rules) {
            if (!matchesRef(rule.ref, event.ref)) continue;
            insert.run(rule.id, mappingName(rule), rule.repo, rule.event, event.ref, rule.action, rule.target, rule.targetLabel, Date.now());
            queued++;
          }
        }
        if (queued && event.event === 'push') coalesceQueuedPushes();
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
      coalesceQueuedPushes();
    },
    claim: () => statement(`UPDATE runs SET status='running',startedAt=COALESCE(startedAt,?)
      WHERE id=(SELECT id FROM runs WHERE status='queued' ORDER BY id LIMIT 1) RETURNING *`).get(Date.now()),
    recordUpdate: (id, updateId) => statement('UPDATE runs SET updateId=? WHERE id=?').run(updateId, id),
    finish: (id, status, detail) => statement(`UPDATE runs SET status=?,detail=?,
      durationMs=MAX(0,?-startedAt) WHERE id=?`).run(status, detail, Date.now(), id),
  };
}
