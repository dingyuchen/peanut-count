use std::{collections::HashSet, path::Path, time::Duration};

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use peanut_core::{
    ledger::{Entry, Flag, Ledger},
    ops::{LedgerState, META_AUTO_MERGED, META_POSSIBLE_DUPLICATE_OF, Op},
};

const MAX_OP_BYTES: usize = 1_048_576 + 128;

// PLAN §5 annotated_body may add these metadata keys to the submitted operation.
const SERVER_ANNOTATIONS: [&str; 2] = [META_POSSIBLE_DUPLICATE_OF, META_AUTO_MERGED];

const SCHEMA: &str = "
    CREATE TABLE entries (
        local_seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL,
        request_body TEXT,
        remote_seq INTEGER UNIQUE,
        discarded INTEGER NOT NULL DEFAULT 0,
        conflict_code TEXT,
        conflict_reason TEXT
    ) STRICT;
";

const EDGE_SCHEMA: &str = "
    CREATE TABLE edge_ops (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL
    ) STRICT;
    CREATE TABLE edge_sync (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        peer TEXT,
        cursor INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    INSERT INTO edge_sync(singleton) VALUES(1);
    PRAGMA user_version = 3;
";

pub struct Store(Connection);

pub struct Pending {
    id: String,
    op: Op,
    pub conflict: Option<Conflict>,
    accepted: bool,
}

pub struct Snapshot {
    state: LedgerState,
    pub ledger: Ledger,
    pub pending: Vec<Pending>,
}

#[derive(Serialize)]
pub struct OutgoingOp {
    pub op_id: String,
    pub body: Value,
}

#[derive(Deserialize)]
pub struct RemoteOp {
    pub seq: i64,
    pub op_id: String,
    pub body: Value,
}

pub struct Conflict {
    pub code: String,
    pub reason: String,
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let mut conn =
            Connection::open(path).with_context(|| format!("open {}", path.display()))?;
        conn.busy_timeout(Duration::from_secs(10))?;
        let read_version = |conn: &Connection| -> rusqlite::Result<i64> {
            conn.query_row("PRAGMA user_version", [], |row| row.get(0))
        };
        let version = read_version(&conn)?;
        ensure!(
            version <= 3,
            "database was created by a newer version of peanut-count"
        );
        if version < 3 {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            match read_version(&tx)? {
                0 => {
                    tx.execute_batch(SCHEMA)?;
                    tx.execute_batch(EDGE_SCHEMA)?;
                }
                1 => {
                    // Keep the old confirmed order, then the original outbox order.
                    tx.execute_batch("ALTER TABLE entries RENAME TO legacy_entries;")?;
                    tx.execute_batch(SCHEMA)?;
                    tx.execute_batch(
                        "INSERT INTO entries(id, body, request_body, discarded)
                         SELECT id, body, request_body, discarded FROM legacy_entries
                         ORDER BY remote_seq IS NULL, remote_seq, local_seq;
                         DROP TABLE legacy_entries;
                         DROP TABLE sync_peer;",
                    )?;
                    tx.execute_batch(EDGE_SCHEMA)?;
                }
                2 => {
                    // Older clients may already have mistaken a reused ID for an acknowledgment.
                    let mut stmt = tx.prepare(
                        "SELECT entries.id, entries.body, edge_ops.body
                         FROM entries JOIN edge_ops ON edge_ops.seq = entries.remote_seq",
                    )?;
                    let mut rows = stmt.query([])?;
                    let mut collisions = Vec::new();
                    while let Some(row) = rows.next()? {
                        let body: String = row.get(1)?;
                        let remote: String = row.get(2)?;
                        if !same_submitted_op(Op::from_json(&body)?, Op::from_json(&remote)?) {
                            collisions.push(row.get::<_, String>(0)?);
                        }
                    }
                    drop(rows);
                    drop(stmt);
                    for id in collisions {
                        record_id_collision(&tx, &id)?;
                    }
                    tx.execute_batch(
                        "ALTER TABLE entries DROP COLUMN submitted; PRAGMA user_version = 3;",
                    )?;
                }
                3 => {}
                _ => anyhow::bail!("database was created by a newer version of peanut-count"),
            }
            tx.commit()?;
        }
        Ok(Self(conn))
    }

    pub fn add(&mut self, entry: Entry, id: Option<uuid::Uuid>) -> Result<String> {
        self.add_op(Op::Create { entry }, id)
    }

    pub fn add_op(&mut self, op: Op, id: Option<uuid::Uuid>) -> Result<String> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let id = id.unwrap_or_else(uuid::Uuid::now_v7).to_string();
        if let Some((previous, discarded)) = tx
            .query_row(
                "SELECT coalesce(request_body, body), discarded FROM entries WHERE id = ?
                 UNION ALL SELECT body, 0 FROM edge_ops WHERE id = ? LIMIT 1",
                params![id, id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?)),
            )
            .optional()?
        {
            ensure!(!discarded, "entry {id} was discarded");
            ensure!(
                Op::from_json(&previous)? == op,
                "entry {id} already exists with different contents"
            );
            return Ok(id);
        }
        let mut state = snapshot(&tx)?.state;
        let committed = state.commit(&id, op.clone())?;
        enqueue(&tx, &id, &committed.op, Some(&op))?;
        tx.commit()?;
        Ok(id)
    }

    pub fn import_statement(&mut self, statement: &crate::mobile::Statement) -> Result<()> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS mobile_statements (
                seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, body TEXT NOT NULL
            ) STRICT;",
        )?;
        let body = serde_json::to_string(statement)?;
        if let Some(previous) = tx
            .query_row(
                "SELECT body FROM mobile_statements WHERE id = ?",
                [&statement.id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        {
            ensure!(
                previous == body,
                "statement already imported with different postings"
            );
            return Ok(());
        }

        let mut snapshot = snapshot(&tx)?;
        ensure!(
            snapshot.pending.iter().all(|item| item.conflict.is_none()),
            "ledger has pending conflicts"
        );
        let mut accounts: HashSet<String> = snapshot
            .state
            .records()
            .into_iter()
            .filter_map(|record| match record.entry {
                Entry::Open { account, .. } => Some(account),
                _ => None,
            })
            .collect();
        let mut entries = Vec::new();
        let opening = chrono::NaiveDate::from_ymd_opt(1900, 1, 1).unwrap();
        for entry in statement.entries()? {
            if let Entry::Transaction { postings, .. } = &entry {
                for posting in postings {
                    if accounts.insert(posting.account.clone()) {
                        entries.push(Entry::Open {
                            date: opening,
                            account: posting.account.clone(),
                            currencies: Vec::new(),
                            booking: Default::default(),
                        });
                    }
                }
            }
            entries.push(entry);
        }
        let mut ids = Vec::with_capacity(entries.len());
        for entry in entries {
            let id = uuid::Uuid::now_v7().to_string();
            snapshot.state.apply(&id, Op::Create { entry })?;
            ids.push(id);
        }
        let ledger = snapshot.state.ledger()?;
        ledger.validate_export()?;
        for id in ids {
            let entry = ledger.canonical_entry(&id)?.clone();
            enqueue(&tx, &id, &Op::Create { entry }, None)?;
        }
        tx.execute(
            "INSERT INTO mobile_statements(id, body) VALUES(?, ?)",
            params![statement.id, body],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn statement_page(&self, after: i64) -> Result<Vec<(i64, crate::mobile::Statement)>> {
        let initialized: bool = self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'mobile_statements')",
            [], |row| row.get(0),
        )?;
        if !initialized {
            return Ok(Vec::new());
        }
        let mut stmt = self.0.prepare(
            "SELECT seq, body FROM mobile_statements WHERE seq > ? ORDER BY seq LIMIT 8",
        )?;
        let mut rows = stmt.query([after])?;
        let mut page = Vec::new();
        while let Some(row) = rows.next()? {
            let body: String = row.get(1)?;
            page.push((row.get(0)?, serde_json::from_str(&body)?));
        }
        Ok(page)
    }

    pub fn snapshot(&self) -> Result<Snapshot> {
        let tx = self.0.unchecked_transaction()?;
        snapshot(&tx)
    }

    pub fn status(&self) -> Result<Value> {
        let tx = self.0.unchecked_transaction()?;
        let snapshot = snapshot(&tx)?;
        let pending: Vec<_> = snapshot
            .pending
            .iter()
            .map(|item| {
                let entry = match &item.op {
                    Op::Create { entry } => json!(entry),
                    op => json!(op),
                };
                let state = if item.accepted {
                    "accepted"
                } else if item.conflict.is_some() {
                    "conflict"
                } else {
                    "pending"
                };
                json!({
                    "id": item.id,
                    "entry": entry,
                    "state": state,
                    "conflict": item.conflict.as_ref().map(|conflict| &conflict.reason),
                    "code": item.conflict.as_ref().map(|conflict| &conflict.code),
                })
            })
            .collect();
        Ok(json!({"remote_sequence": cursor(&tx)?, "pending": pending}))
    }

    pub fn discard_pending(&self, id: &str) -> Result<()> {
        let changed = self.0.execute(
            "UPDATE entries SET discarded = 1 WHERE id = ? AND remote_seq IS NULL AND discarded = 0",
            [id],
        )?;
        ensure!(changed == 1, "no pending entry {id}");
        Ok(())
    }

    pub fn retry_pending(&self, id: &str) -> Result<()> {
        let changed = self.0.execute(
            "UPDATE entries
             SET local_seq = (SELECT max(local_seq) + 1 FROM entries),
                 conflict_code = NULL, conflict_reason = NULL
             WHERE id = ? AND remote_seq IS NULL AND discarded = 0
               AND conflict_code IS NOT NULL AND conflict_code != 'id_collision'",
            [id],
        )?;
        ensure!(
            changed == 1,
            "no retryable conflict for {id}; an ID collision requires recording a new operation"
        );
        Ok(())
    }

    pub fn bind_peer(&self, peer: &str) -> Result<()> {
        let changed = self.0.execute(
            "UPDATE edge_sync SET peer = ?1 WHERE peer IS NULL OR peer = ?1",
            [peer],
        )?;
        ensure!(
            changed == 1,
            "this local database is already paired with a different edge origin or account"
        );
        Ok(())
    }

    pub fn cursor(&self) -> Result<i64> {
        cursor(&self.0)
    }

    pub fn outbox(&self) -> Result<Vec<OutgoingOp>> {
        let mut stmt = self.0.prepare(
            "SELECT id, body FROM entries
             WHERE remote_seq IS NULL AND discarded = 0 AND conflict_code IS NULL ORDER BY local_seq",
        )?;
        let mut rows = stmt.query([])?;
        let mut ops = Vec::new();
        while let Some(row) = rows.next()? {
            let body: String = row.get(1)?;
            // Re-encode legacy bare entries as format 2.
            ops.push(OutgoingOp {
                op_id: row.get(0)?,
                body: serde_json::to_value(Op::from_json(&body)?)?,
            });
        }
        Ok(ops)
    }

    pub fn record_push(
        &mut self,
        accepted: &[RemoteOp],
        rejected: &[(String, Conflict)],
    ) -> Result<()> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        for op in accepted {
            reconcile_remote(&tx, op)?;
        }
        for (id, conflict) in rejected {
            record_conflict(&tx, id, conflict)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn apply_page(&mut self, page: &[RemoteOp]) -> Result<()> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let previous_cursor = cursor(&tx)?;
        for op in page {
            reconcile_remote(&tx, op)?;
        }
        let next_cursor = page.last().map_or(previous_cursor, |op| op.seq);
        let covered: i64 = tx.query_row(
            "SELECT count(*) FROM edge_ops WHERE seq > ? AND seq <= ?",
            params![previous_cursor, next_cursor],
            |row| row.get(0),
        )?;
        ensure!(
            covered == i64::try_from(page.len())?,
            "edge omitted a previously acknowledged operation"
        );
        tx.execute("UPDATE edge_sync SET cursor = ?", [next_cursor])?;
        confirmed(&tx)?
            .ledger()
            .context("invalid remote ledger; local cursor was preserved")?;
        tx.commit()?;
        Ok(())
    }

    pub fn conflicts(&self) -> Result<Vec<(String, Conflict)>> {
        let mut stmt = self.0.prepare(
            "SELECT id, conflict_code, conflict_reason FROM entries
             WHERE conflict_code IS NOT NULL AND discarded = 0 ORDER BY local_seq",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get(0)?,
                Conflict {
                    code: row.get(1)?,
                    reason: row.get(2)?,
                },
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

fn enqueue(conn: &Connection, id: &str, op: &Op, request: Option<&Op>) -> Result<()> {
    let body = serde_json::to_string(op)?;
    ensure!(
        body.len() <= MAX_OP_BYTES,
        "booked operation exceeds its size limit"
    );
    conn.execute(
        "INSERT INTO entries(id, body, request_body) VALUES(?, ?, ?)",
        params![id, body, request.map(serde_json::to_string).transpose()?],
    )?;
    Ok(())
}

fn cursor(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row("SELECT cursor FROM edge_sync", [], |row| row.get(0))?)
}

fn record_remote(conn: &Connection, op: &RemoteOp) -> Result<Op> {
    let body = Op::from_body(op.body.clone()).context("decode edge operation")?;
    conn.execute(
        "INSERT INTO edge_ops(seq, id, body) VALUES(?, ?, ?) ON CONFLICT(seq) DO NOTHING",
        params![op.seq, op.op_id, serde_json::to_string(&body)?],
    )?;
    let (id, stored): (String, String) = conn.query_row(
        "SELECT id, body FROM edge_ops WHERE seq = ?",
        [op.seq],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    ensure!(
        id == op.op_id && Op::from_json(&stored)? == body,
        "edge history changed at sequence {}",
        op.seq
    );
    Ok(body)
}

fn reconcile_remote(conn: &Connection, op: &RemoteOp) -> Result<()> {
    let remote = record_remote(conn, op)?;
    let local: Option<String> = conn
        .query_row(
            "SELECT body FROM entries WHERE id = ?",
            [&op.op_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(body) = local {
        if same_submitted_op(Op::from_json(&body)?, remote) {
            mark_accepted(conn, op)?;
        } else {
            record_id_collision(conn, &op.op_id)?;
        }
    }
    Ok(())
}

fn same_submitted_op(mut local: Op, mut remote: Op) -> bool {
    // A confirmed transaction never carries `possible_duplicate_of`, so the edge matcher
    // commits a hinted create as a draft (OPS.md "Matcher"). That demotion is part of the
    // annotation, not a different operation.
    let hinted = matches!(&remote, Op::Create {
        entry: Entry::Transaction { flag: Flag::Draft, meta, .. },
    } if meta.contains_key(META_POSSIBLE_DUPLICATE_OF));
    for op in [&mut local, &mut remote] {
        match op {
            Op::Create {
                entry: Entry::Transaction { meta, flag, .. },
            } => {
                for key in SERVER_ANNOTATIONS {
                    meta.remove(key);
                }
                if hinted {
                    *flag = Flag::Draft;
                }
            }
            Op::Amend {
                entry: Entry::Transaction { meta, .. },
                ..
            } => {
                for key in SERVER_ANNOTATIONS {
                    meta.remove(key);
                }
            }
            _ => {}
        }
    }
    local == remote
}

fn record_id_collision(conn: &Connection, id: &str) -> Result<()> {
    conn.execute(
        "UPDATE entries SET remote_seq = NULL, conflict_code = 'id_collision',
                            conflict_reason = 'The edge already has a different operation with this ID'
         WHERE id = ?",
        [id],
    )?;
    Ok(())
}

fn mark_accepted(conn: &Connection, op: &RemoteOp) -> Result<()> {
    let changed = conn.execute(
        "UPDATE entries SET remote_seq = ?, discarded = 0, conflict_code = NULL, conflict_reason = NULL
         WHERE id = ? AND (remote_seq IS NULL OR remote_seq = ?1)",
        params![op.seq, op.op_id],
    )?;
    ensure!(
        changed == 1,
        "edge sequence changed for operation {}",
        op.op_id
    );
    Ok(())
}

fn record_conflict(conn: &Connection, id: &str, conflict: &Conflict) -> Result<()> {
    conn.execute(
        "UPDATE entries SET conflict_code = ?, conflict_reason = ?
         WHERE id = ? AND remote_seq IS NULL",
        params![conflict.code, conflict.reason, id],
    )?;
    Ok(())
}

fn confirmed(conn: &Connection) -> Result<LedgerState> {
    let mut stmt = conn.prepare(
        "SELECT id, body FROM edge_ops WHERE seq <= (SELECT cursor FROM edge_sync) ORDER BY seq",
    )?;
    let mut rows = stmt.query([])?;
    let mut ops = Vec::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let body: String = row.get(1)?;
        ops.push((id, Op::from_json(&body)?));
    }
    Ok(LedgerState::replay(ops)?)
}

fn snapshot(conn: &Connection) -> Result<Snapshot> {
    let mut state = confirmed(conn)?;
    let mut stmt = conn.prepare(
        "SELECT entries.id, coalesce(edge_ops.body, entries.body), conflict_code, conflict_reason,
                remote_seq IS NOT NULL
         FROM entries LEFT JOIN edge_ops ON edge_ops.seq = entries.remote_seq
         WHERE discarded = 0 AND (remote_seq IS NULL OR remote_seq > (SELECT cursor FROM edge_sync))
         ORDER BY local_seq",
    )?;
    let mut rows = stmt.query([])?;
    let mut pending = Vec::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let body: String = row.get(1)?;
        let op = Op::from_json(&body)?;
        let conflict = row
            .get::<_, Option<String>>(2)?
            .map(|code| {
                Ok::<_, rusqlite::Error>(Conflict {
                    code,
                    reason: row.get(3)?,
                })
            })
            .transpose()?;
        pending.push(Pending {
            id,
            op,
            conflict,
            accepted: row.get(4)?,
        });
    }
    let mut optimistic = state.clone();
    let all_applied = pending
        .iter()
        .filter(|item| item.conflict.is_none())
        .try_for_each(|item| optimistic.apply(&item.id, item.op.clone()).map(|_| ()));
    if all_applied.is_ok()
        && let Ok(ledger) = optimistic.ledger()
        && ledger.validate_export().is_ok()
    {
        return Ok(Snapshot {
            state: optimistic,
            ledger,
            pending,
        });
    }

    let mut ledger = state.ledger().context("invalid confirmed ledger")?;
    for item in pending.iter_mut().filter(|item| item.conflict.is_none()) {
        match state.commit(&item.id, item.op.clone()) {
            Ok(committed) => ledger = committed.ledger,
            Err(error) => {
                item.conflict = Some(Conflict {
                    code: error.code.as_str().into(),
                    reason: error.message,
                });
            }
        }
    }
    Ok(Snapshot {
        state,
        ledger,
        pending,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open_body(account: &str) -> Value {
        json!({"type": "open", "date": "2026-01-01", "account": account})
    }

    #[test]
    fn migrates_confirmed_and_pending_entries_and_keeps_withdrawn_entries() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("ledger.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE entries (
                local_seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
                request_body TEXT, remote_seq INTEGER UNIQUE, discarded INTEGER NOT NULL DEFAULT 0
            ) STRICT;
            CREATE TABLE sync_peer (singleton INTEGER PRIMARY KEY, id TEXT NOT NULL) STRICT;
            INSERT INTO sync_peer VALUES(1, 'old-peer');
            PRAGMA user_version = 1;",
        )
        .unwrap();
        let pending = uuid::Uuid::new_v4();
        let confirmed = uuid::Uuid::new_v4();
        let withdrawn = uuid::Uuid::new_v4();
        let open = open_body("Assets:Cash");
        for (id, body, seq, discarded) in [
            (pending, open.clone(), None, false),
            (confirmed, open_body("Assets:Checking"), Some(42), false),
            (withdrawn, open_body("Assets:Savings"), None, true),
        ] {
            conn.execute(
                "INSERT INTO entries(id, body, request_body, remote_seq, discarded)
                 VALUES(?1, ?2, ?2, ?3, ?4)",
                params![id.to_string(), body.to_string(), seq, discarded],
            )
            .unwrap();
        }
        drop(conn);

        let mut store = Store::open(&path).unwrap();
        assert_eq!(store.cursor().unwrap(), 0);
        store.bind_peer("https://edge.example.org/user").unwrap();
        let outbox = store.outbox().unwrap();
        assert_eq!(
            outbox.iter().map(|op| op.op_id.clone()).collect::<Vec<_>>(),
            [confirmed.to_string(), pending.to_string()]
        );
        assert_eq!(outbox[0].body["op"], "create");
        assert_eq!(
            store
                .add(serde_json::from_value(open).unwrap(), Some(pending))
                .unwrap(),
            pending.to_string()
        );
        assert!(
            store
                .add(
                    serde_json::from_value(open_body("Assets:Savings")).unwrap(),
                    Some(withdrawn)
                )
                .is_err()
        );
    }

    #[test]
    fn push_acknowledgments_preserve_the_cursor_and_rejections() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::open(&temp.path().join("ledger.db")).unwrap();
        let first = store
            .add(
                serde_json::from_value(open_body("Assets:First")).unwrap(),
                None,
            )
            .unwrap();
        let second = store
            .add(
                serde_json::from_value(open_body("Assets:Second")).unwrap(),
                None,
            )
            .unwrap();
        let accepted = RemoteOp {
            seq: 2,
            op_id: first,
            body: open_body("Assets:First"),
        };
        let gap = RemoteOp {
            seq: 1,
            op_id: uuid::Uuid::now_v7().to_string(),
            body: open_body("Assets:Before"),
        };
        let conflict = Conflict {
            code: "invariant".into(),
            reason: "duplicate account".into(),
        };
        store
            .record_push(
                std::slice::from_ref(&accepted),
                &[(second.clone(), conflict)],
            )
            .unwrap();
        assert_eq!(store.cursor().unwrap(), 0);
        assert!(store.outbox().unwrap().is_empty());
        assert_eq!(store.status().unwrap()["pending"][0]["state"], "accepted");
        assert_eq!(store.status().unwrap()["pending"][1]["state"], "conflict");

        store.apply_page(&[gap, accepted]).unwrap();
        assert_eq!(store.cursor().unwrap(), 2);
        assert!(
            store
                .snapshot()
                .unwrap()
                .ledger
                .export()
                .contains("Assets:First")
        );
        let conflicts = store.conflicts().unwrap();
        assert_eq!(conflicts[0].0, second);
        assert_eq!(conflicts[0].1.reason, "duplicate account");
        assert_eq!(
            store.status().unwrap()["pending"][0]["entry"]["account"],
            "Assets:Second"
        );
    }

    #[test]
    fn annotated_acceptance_preserves_one_copy_with_the_edge_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::open(&temp.path().join("ledger.db")).unwrap();
        store
            .apply_page(&[
                RemoteOp {
                    seq: 1,
                    op_id: uuid::Uuid::now_v7().to_string(),
                    body: open_body("Assets:Cash"),
                },
                RemoteOp {
                    seq: 2,
                    op_id: uuid::Uuid::now_v7().to_string(),
                    body: open_body("Expenses:Food"),
                },
            ])
            .unwrap();
        let entry = json!({
            "type": "transaction", "date": "2026-01-02", "flag": "!", "narration": "Lunch",
            "meta": {"source": "manual", "possible_duplicate_of": "local-hint"},
            "postings": [
                {"account": "Assets:Cash", "units": {"number": "-5", "currency": "USD"}},
                {"account": "Expenses:Food", "units": {"number": "5", "currency": "USD"}},
            ],
        });
        let id = store
            .add(serde_json::from_value(entry.clone()).unwrap(), None)
            .unwrap();
        let annotations = json!({
            "source": "manual", "possible_duplicate_of": "remote-hint", "auto_merged": "true",
        });
        let mut annotated = entry;
        annotated["meta"] = annotations.clone();
        let accepted = RemoteOp {
            seq: 3,
            op_id: id,
            body: json!({"op": "create", "entry": annotated}),
        };
        for _ in 0..2 {
            store
                .record_push(std::slice::from_ref(&accepted), &[])
                .unwrap();
        }
        assert!(store.conflicts().unwrap().is_empty());
        assert!(store.outbox().unwrap().is_empty());
        let status = store.status().unwrap();
        let pending = status["pending"].as_array().unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0]["state"], "accepted");
        assert_eq!(pending[0]["entry"]["meta"], annotations);

        store.apply_page(&[accepted]).unwrap();
        assert!(store.snapshot().unwrap().pending.is_empty());
        let report = store
            .snapshot()
            .unwrap()
            .ledger
            .report("transactions", None)
            .unwrap();
        let rows = report.as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["meta"], annotations);
    }

    /// M5 review finding 1: the edge matcher commits a confirmed create it finds a
    /// possible duplicate for as a draft with `possible_duplicate_of`. That is an
    /// annotation of the submitted op, on push and on pull, and the local view adopts it.
    #[test]
    fn a_confirmed_create_demoted_to_a_hinted_draft_is_accepted() {
        let temp = tempfile::tempdir().unwrap();
        for push in [true, false] {
            let mut store = Store::open(&temp.path().join(format!("{push}.db"))).unwrap();
            store
                .apply_page(&[
                    RemoteOp {
                        seq: 1,
                        op_id: uuid::Uuid::now_v7().to_string(),
                        body: open_body("Assets:Cash"),
                    },
                    RemoteOp {
                        seq: 2,
                        op_id: uuid::Uuid::now_v7().to_string(),
                        body: open_body("Expenses:Food"),
                    },
                ])
                .unwrap();
            let entry = json!({
                "type": "transaction", "date": "2026-01-02", "flag": "*", "narration": "Lunch",
                "postings": [
                    {"account": "Assets:Cash", "units": {"number": "-5", "currency": "USD"}},
                    {"account": "Expenses:Food", "units": {"number": "5", "currency": "USD"}},
                ],
            });
            let id = store
                .add(serde_json::from_value(entry.clone()).unwrap(), None)
                .unwrap();
            let mut hinted = entry.clone();
            hinted["flag"] = json!("!");
            hinted["meta"] = json!({"possible_duplicate_of": "email-1,email-2"});
            let accepted = RemoteOp {
                seq: 3,
                op_id: id.clone(),
                body: json!({"op": "create", "entry": hinted}),
            };
            if push {
                // Twice: the acknowledgment and an idempotent re-push.
                for _ in 0..2 {
                    store
                        .record_push(std::slice::from_ref(&accepted), &[])
                        .unwrap();
                }
                assert_eq!(store.status().unwrap()["pending"][0]["state"], "accepted");
            }
            store.apply_page(&[accepted]).unwrap();
            assert!(store.conflicts().unwrap().is_empty(), "push: {push}");
            assert!(store.outbox().unwrap().is_empty());
            let snapshot = store.snapshot().unwrap();
            assert!(snapshot.pending.is_empty());
            let report = snapshot.ledger.report("transactions", None).unwrap();
            assert_eq!(report[0]["flag"], "!");
            assert_eq!(
                report[0]["meta"]["possible_duplicate_of"],
                "email-1,email-2"
            );

            // A demotion without the hint, or any other change, is still a collision.
            let other = store
                .add(serde_json::from_value(entry.clone()).unwrap(), None)
                .unwrap();
            let mut demoted = entry.clone();
            demoted["flag"] = json!("!");
            store
                .record_push(
                    &[RemoteOp {
                        seq: 4,
                        op_id: other.clone(),
                        body: json!({"op": "create", "entry": demoted}),
                    }],
                    &[],
                )
                .unwrap();
            let conflicts = store.conflicts().unwrap();
            assert_eq!(conflicts.len(), 1);
            assert_eq!(
                (conflicts[0].0.as_str(), conflicts[0].1.code.as_str()),
                (other.as_str(), "id_collision")
            );
        }
    }

    #[test]
    fn pulls_an_identical_operation_after_a_lost_push_response() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::open(&temp.path().join("ledger.db")).unwrap();
        let entry = open_body("Assets:Local");
        let id = store
            .add(serde_json::from_value(entry.clone()).unwrap(), None)
            .unwrap();
        // Deliberately use the bare body to exercise typed equality across encodings.
        store
            .apply_page(&[RemoteOp {
                seq: 1,
                op_id: id,
                body: entry,
            }])
            .unwrap();
        assert!(store.outbox().unwrap().is_empty());
        assert!(store.snapshot().unwrap().pending.is_empty());
    }

    #[test]
    fn preserves_a_different_local_body_on_pull_and_push_id_collisions() {
        let temp = tempfile::tempdir().unwrap();
        for push in [false, true] {
            let mut store = Store::open(&temp.path().join(format!("{push}.db"))).unwrap();
            let id = store
                .add(
                    serde_json::from_value(open_body("Assets:Local")).unwrap(),
                    None,
                )
                .unwrap();
            let remote = RemoteOp {
                seq: 1,
                op_id: id.clone(),
                body: open_body("Assets:Other"),
            };
            if push {
                store
                    .record_push(std::slice::from_ref(&remote), &[])
                    .unwrap();
                assert_eq!(store.conflicts().unwrap()[0].1.code, "id_collision");
                assert_eq!(store.cursor().unwrap(), 0);
            }
            store.apply_page(&[remote]).unwrap();
            assert_eq!(store.cursor().unwrap(), 1);
            assert_eq!(store.conflicts().unwrap()[0].1.code, "id_collision");
            assert!(store.outbox().unwrap().is_empty());
            assert!(store.retry_pending(&id).is_err());
            let status = store.status().unwrap();
            assert_eq!(status["pending"][0]["entry"]["account"], "Assets:Local");
            assert_eq!(status["pending"][0]["state"], "conflict");
            let export = store.snapshot().unwrap().ledger.export();
            assert!(export.contains("Assets:Other"));
            assert!(!export.contains("Assets:Local"));
        }
    }

    #[test]
    fn recovers_old_acknowledgments_with_different_bodies_on_migration() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("ledger.db");
        let store = Store::open(&path).unwrap();
        let id = uuid::Uuid::now_v7().to_string();
        store
            .0
            .execute_batch(
                "ALTER TABLE entries ADD COLUMN submitted INTEGER NOT NULL DEFAULT 0;
             PRAGMA user_version = 2;
             UPDATE edge_sync SET cursor = 1;",
            )
            .unwrap();
        store
            .0
            .execute(
                "INSERT INTO entries(id, body, remote_seq, submitted) VALUES(?, ?, 1, 1)",
                params![id, open_body("Assets:Local").to_string()],
            )
            .unwrap();
        store
            .0
            .execute(
                "INSERT INTO edge_ops(seq, id, body) VALUES(1, ?, ?)",
                params![id, open_body("Assets:Other").to_string()],
            )
            .unwrap();
        drop(store);

        let store = Store::open(&path).unwrap();
        assert_eq!(store.cursor().unwrap(), 1);
        assert_eq!(store.conflicts().unwrap()[0].1.code, "id_collision");
        let status = store.status().unwrap();
        assert_eq!(status["pending"][0]["entry"]["account"], "Assets:Local");
    }

    #[test]
    fn conflicts_can_be_retried_or_cleared_by_a_matching_pull() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::open(&temp.path().join("ledger.db")).unwrap();
        let entry = open_body("Assets:Retry");
        let id = store
            .add(serde_json::from_value(entry.clone()).unwrap(), None)
            .unwrap();
        let fault = || {
            [(
                id.clone(),
                Conflict {
                    code: "internal".into(),
                    reason: "core fault".into(),
                },
            )]
        };
        store.record_push(&[], &fault()).unwrap();
        assert!(store.outbox().unwrap().is_empty());
        store.retry_pending(&id).unwrap();
        assert_eq!(store.outbox().unwrap()[0].op_id, id);
        store.record_push(&[], &fault()).unwrap();

        store
            .apply_page(&[RemoteOp {
                seq: 1,
                op_id: id,
                body: entry,
            }])
            .unwrap();
        assert!(store.conflicts().unwrap().is_empty());
        assert!(store.outbox().unwrap().is_empty());
        assert!(store.snapshot().unwrap().pending.is_empty());
    }

    #[test]
    fn retry_pending_moves_the_rejected_op_behind_new_work() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::open(&temp.path().join("ledger.db")).unwrap();
        let rejected = store
            .add(
                serde_json::from_value(open_body("Assets:Retry")).unwrap(),
                None,
            )
            .unwrap();
        store
            .record_push(
                &[],
                &[(
                    rejected.clone(),
                    Conflict {
                        code: "internal".into(),
                        reason: "core fault".into(),
                    },
                )],
            )
            .unwrap();
        let later = store
            .add(
                serde_json::from_value(open_body("Assets:Later")).unwrap(),
                None,
            )
            .unwrap();

        store.retry_pending(&rejected).unwrap();
        let outbox: Vec<_> = store
            .outbox()
            .unwrap()
            .into_iter()
            .map(|op| op.op_id)
            .collect();
        assert_eq!(outbox, [later, rejected]);
    }

    #[test]
    fn a_failed_pull_page_rolls_back_rows_acceptance_and_cursor() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::open(&temp.path().join("ledger.db")).unwrap();
        let id = uuid::Uuid::now_v7().to_string();
        store
            .apply_page(&[RemoteOp {
                seq: 1,
                op_id: id.clone(),
                body: open_body("Assets:Before"),
            }])
            .unwrap();
        let local = open_body("Assets:Pending");
        let local_id = store
            .add(serde_json::from_value(local.clone()).unwrap(), None)
            .unwrap();
        let valid = RemoteOp {
            seq: 2,
            op_id: local_id.clone(),
            body: local,
        };
        let bad_id = uuid::Uuid::now_v7().to_string();
        let invalid = RemoteOp {
            seq: 3,
            op_id: bad_id.clone(),
            body: json!({"op": "void", "target": id}),
        };
        assert!(store.apply_page(&[valid, invalid]).is_err());
        assert_eq!(store.cursor().unwrap(), 1);
        assert_eq!(store.outbox().unwrap()[0].op_id, local_id);
        assert!(store.conflicts().unwrap().is_empty());

        let valid = RemoteOp {
            seq: 2,
            op_id: bad_id,
            body: open_body("Assets:After"),
        };
        store.apply_page(&[valid]).unwrap();
        assert_eq!(store.cursor().unwrap(), 2);
    }

    #[test]
    fn reads_thousands_of_pending_ops_in_one_ledger_build() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::open(&temp.path().join("ledger.db")).unwrap();
        let tx = store.0.transaction().unwrap();
        for index in 0..3_000 {
            let op = Op::from_body(open_body(&format!("Assets:Account{index}"))).unwrap();
            enqueue(&tx, &uuid::Uuid::now_v7().to_string(), &op, None).unwrap();
        }
        tx.commit().unwrap();

        let start = std::time::Instant::now();
        let snapshot = store.snapshot().unwrap();
        let limit = Duration::from_secs(if cfg!(debug_assertions) { 5 } else { 2 });
        assert!(
            start.elapsed() < limit,
            "snapshot took {:?}",
            start.elapsed()
        );
        assert_eq!(snapshot.pending.len(), 3_000);
        assert!(snapshot.pending.iter().all(|item| item.conflict.is_none()));
        assert_eq!(snapshot.state.records().len(), 3_000);
    }

    #[test]
    fn local_entries_follow_the_op_log_reversal_rule() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::open(&temp.path().join("ledger.db")).unwrap();
        let mut add = |entry: Value| store.add(serde_json::from_value(entry).unwrap(), None);
        for account in ["Assets:Cash", "Expenses:Food"] {
            add(json!({"type": "open", "date": "2026-01-01", "account": account})).unwrap();
        }
        let draft = add(json!({
            "type": "transaction", "date": "2026-01-02", "flag": "!", "narration": "Lunch",
            "postings": [
                {"account": "Assets:Cash", "units": {"number": "-5", "currency": "USD"}},
                {"account": "Expenses:Food", "units": {"number": "5", "currency": "USD"}},
            ],
        }))
        .unwrap();
        let error =
            add(json!({"type": "reverse", "date": "2026-01-03", "target": draft})).unwrap_err();
        assert!(
            format!("{error:#}").contains("cannot be reversed"),
            "{error:#}"
        );
    }
}
