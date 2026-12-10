use std::{collections::HashSet, path::Path, time::Duration};

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use peanut_core::{
    ledger::{Entry, Ledger},
    ops::{LedgerState, Op},
};

const MAX_OP_BYTES: usize = 1_048_576 + 128;

const SCHEMA: &str = "
    CREATE TABLE entries (
        local_seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL,
        request_body TEXT,
        remote_seq INTEGER UNIQUE,
        discarded INTEGER NOT NULL DEFAULT 0,
        submitted INTEGER NOT NULL DEFAULT 0,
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
    PRAGMA user_version = 2;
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
            version <= 2,
            "database was created by a newer version of peanut-count"
        );
        if version < 2 {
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
                2 => {}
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
        for entry in entries {
            let id = uuid::Uuid::now_v7().to_string();
            let op = Op::Create { entry };
            let committed = snapshot.state.commit(&id, op)?;
            enqueue(&tx, &id, &committed.op, None)?;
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

    pub fn mark_submitted(&mut self, ops: &[OutgoingOp]) -> Result<()> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        for op in ops {
            tx.execute("UPDATE entries SET submitted = 1 WHERE id = ?", [&op.op_id])?;
        }
        tx.commit()?;
        Ok(())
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
            record_remote(&tx, op)?;
            mark_accepted(&tx, op)?;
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
            let remote = record_remote(&tx, op)?;
            let local: Option<(String, bool, bool)> = tx
                .query_row(
                    "SELECT body, submitted, conflict_code IS NOT NULL FROM entries WHERE id = ?",
                    [&op.op_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()?;
            if let Some((body, submitted, conflicted)) = local
                && !conflicted
            {
                // A retried push may return an annotated op whose body differs from our outbox.
                if submitted || Op::from_json(&body)? == remote {
                    mark_accepted(&tx, op)?;
                } else {
                    record_conflict(
                        &tx,
                        &op.op_id,
                        &Conflict {
                            code: "id_collision".into(),
                            reason: "The edge already has a different operation with this ID"
                                .into(),
                        },
                    )?;
                }
            }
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

fn mark_accepted(conn: &Connection, op: &RemoteOp) -> Result<()> {
    let changed = conn.execute(
        "UPDATE entries SET remote_seq = ?, discarded = 0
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
    let mut ledger = state.ledger().context("invalid confirmed ledger")?;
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
        let mut conflict = row
            .get::<_, Option<String>>(2)?
            .map(|code| {
                Ok::<_, rusqlite::Error>(Conflict {
                    code,
                    reason: row.get(3)?,
                })
            })
            .transpose()?;
        if conflict.is_none() {
            match state.commit(&id, op.clone()) {
                Ok(committed) => ledger = committed.ledger,
                Err(error) => {
                    conflict = Some(Conflict {
                        code: error.code.as_str().into(),
                        reason: error.message,
                    })
                }
            }
        }
        pending.push(Pending {
            id,
            op,
            conflict,
            accepted: row.get(4)?,
        });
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
        let outbox = store.outbox().unwrap();
        store.mark_submitted(&outbox).unwrap();
        let accepted = RemoteOp {
            seq: 2,
            op_id: first,
            body: open_body("Assets:Annotated"),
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
                .contains("Assets:Annotated")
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
    fn pulls_a_rewritten_operation_after_a_lost_push_response() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::open(&temp.path().join("ledger.db")).unwrap();
        let id = store
            .add(
                serde_json::from_value(open_body("Assets:Local")).unwrap(),
                None,
            )
            .unwrap();
        let outbox = store.outbox().unwrap();
        store.mark_submitted(&outbox).unwrap();
        let remote = RemoteOp {
            seq: 1,
            op_id: id,
            body: open_body("Assets:Canonical"),
        };
        store.apply_page(&[remote]).unwrap();
        assert!(store.outbox().unwrap().is_empty());
        assert!(
            store
                .snapshot()
                .unwrap()
                .ledger
                .export()
                .contains("Assets:Canonical")
        );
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
