pub mod email;
pub mod ledger;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(test)]
mod ledger_tests;
