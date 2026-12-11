mod edge_sync;
mod mcp;
mod mobile;
mod store;

use std::{
    io::{self, BufWriter, Read, Write},
    net::SocketAddr,
    path::PathBuf,
};

use anyhow::{Context, Result, ensure};
use clap::{Parser, Subcommand, ValueEnum};
use peanut_core::{ledger::Entry, ops::Op};
use serde_json::Value;
use uuid::Uuid;

use crate::store::Store;

#[derive(Parser)]
#[command(version, about)]
struct Cli {
    /// Local SQLite database file.
    #[arg(
        long,
        global = true,
        env = "PEANUT_DB",
        default_value = "peanut-count.db"
    )]
    db: PathBuf,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Initialize a local ledger.
    Init,
    /// Record one JSON directive from standard input.
    Add {
        /// Stable UUID to safely retry the same request.
        #[arg(long)]
        id: Option<Uuid>,
    },
    /// Read a report as JSON.
    Report {
        #[arg(value_enum)]
        report: Report,
        /// Include this account and its descendants.
        #[arg(long)]
        account: Option<String>,
    },
    /// Print the local or remote ledger as Beancount.
    Export {
        /// Download the edge ledger using saved login credentials.
        #[arg(long)]
        remote: bool,
    },
    /// Exchange operations with the edge ledger.
    Sync {
        #[arg(long, env = "PEANUT_SYNC_URL")]
        url: String,
        /// Use an edge access JWT for this run.
        #[arg(long, env = "PEANUT_SYNC_TOKEN", hide_env_values = true)]
        token: Option<String>,
    },
    /// Sign in to the edge with an email magic link.
    Login {
        #[arg(long, env = "PEANUT_SYNC_URL")]
        url: String,
        #[arg(long)]
        email: String,
    },
    /// Replace a draft transaction or budget with a JSON directive from standard input.
    Amend {
        target: Uuid,
        #[arg(long)]
        id: Option<Uuid>,
    },
    /// Void a draft transaction or budget.
    Void {
        target: Uuid,
        #[arg(long)]
        id: Option<Uuid>,
    },
    /// Show the confirmed remote sequence and local entries awaiting sync.
    Status,
    /// Withdraw a pending entry from the local queue.
    DiscardPending { id: Uuid },
    /// Queue a rejected operation for another sync attempt.
    RetryPending { id: Uuid },
    /// Serve account signup and statement sync for mobile clients.
    MobileServe {
        #[arg(long, default_value = "127.0.0.1:8766")]
        listen: SocketAddr,
        /// Directory for the account registry and individual ledgers.
        #[arg(long)]
        data: PathBuf,
    },
    /// Serve the Streamable HTTP MCP endpoint.
    Serve {
        #[arg(long, default_value = "127.0.0.1:8765")]
        listen: SocketAddr,
        /// Advertise the ledger write tool.
        #[arg(long)]
        allow_write: bool,
        /// Accept this additional Host header, for example behind an HTTPS proxy.
        #[arg(long)]
        allow_host: Vec<String>,
    },
}

#[derive(Clone, Copy, ValueEnum)]
enum Report {
    Accounts,
    Balances,
    TrialBalance,
    Transactions,
    Holdings,
    Gains,
    Prices,
    Budgets,
}

impl Report {
    fn name(self) -> &'static str {
        match self {
            Self::Accounts => "accounts",
            Self::Balances => "balances",
            Self::TrialBalance => "trial-balance",
            Self::Transactions => "transactions",
            Self::Holdings => "holdings",
            Self::Gains => "gains",
            Self::Prices => "prices",
            Self::Budgets => "budgets",
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let Cli { db, command } = Cli::parse();
    match command {
        Command::Init => {
            Store::open(&db)?;
        }
        Command::Add { id } => {
            let id = Store::open(&db)?.add(read_entry()?, id)?;
            println!("{id}");
        }
        Command::Amend { target, id } => {
            let op = Op::Amend {
                target: target.to_string(),
                entry: read_entry()?,
            };
            println!("{}", Store::open(&db)?.add_op(op, id)?);
        }
        Command::Void { target, id } => {
            let op = Op::Void {
                target: target.to_string(),
            };
            println!("{}", Store::open(&db)?.add_op(op, id)?);
        }
        Command::Report { report, account } => {
            let snapshot = Store::open(&db)?.snapshot()?;
            let conflicts = snapshot
                .pending
                .iter()
                .filter(|item| item.conflict.is_some())
                .count();
            if conflicts != 0 {
                eprintln!(
                    "{conflicts} conflicting pending entries were excluded. Run peanut-count status."
                );
            }
            print_json(&snapshot.ledger.report(report.name(), account.as_deref())?)?;
        }
        Command::Export { remote: true } => {
            let mut out = BufWriter::new(io::stdout().lock());
            edge_sync::export(&db, &mut out).await?;
            out.flush()?;
        }
        Command::Export { remote: false } => {
            let snapshot = Store::open(&db)?.snapshot()?;
            ensure!(
                snapshot.pending.iter().all(|item| item.conflict.is_none()),
                "ledger has conflicting pending entries; run status and resolve them before exporting"
            );
            let mut out = BufWriter::new(io::stdout().lock());
            snapshot.ledger.validate_export()?;
            out.write_all(snapshot.ledger.export().as_bytes())?;
            out.flush()?;
        }
        Command::Sync { url, token } => edge_sync::sync(&db, &url, token).await?,
        Command::Login { url, email } => edge_sync::login(&db, &url, &email).await?,
        Command::Status => print_json(&Store::open(&db)?.status()?)?,
        Command::DiscardPending { id } => {
            let store = Store::open(&db)?;
            let _lock = edge_sync::lock(&db.canonicalize()?)?;
            store.discard_pending(&id.to_string())?;
        }
        Command::RetryPending { id } => {
            let store = Store::open(&db)?;
            let _lock = edge_sync::lock(&db.canonicalize()?)?;
            store.retry_pending(&id.to_string())?;
        }
        Command::MobileServe { listen, data } => {
            mobile::serve(listen, data).await?;
        }
        Command::Serve {
            listen,
            allow_write,
            allow_host,
        } => {
            let token = std::env::var("PEANUT_MCP_TOKEN").context("set PEANUT_MCP_TOKEN")?;
            mcp::serve(db, listen, token, allow_write, allow_host).await?;
        }
    }
    Ok(())
}

fn print_json(value: &Value) -> Result<()> {
    let mut out = BufWriter::new(io::stdout().lock());
    serde_json::to_writer_pretty(&mut out, value)?;
    writeln!(out)?;
    out.flush()?;
    Ok(())
}

fn read_entry() -> Result<Entry> {
    const MAX_ENTRY_BYTES: u64 = 1_048_576;
    let mut input = Vec::new();
    io::stdin()
        .take(MAX_ENTRY_BYTES + 1)
        .read_to_end(&mut input)?;
    ensure!(input.len() as u64 <= MAX_ENTRY_BYTES, "entry exceeds 1 MiB");
    serde_json::from_slice(&input).context("read one JSON ledger directive")
}
