pub mod email;
pub mod ledger;
pub mod matcher;
pub mod ops;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Op body format: 1 = bare entries, 2 = `{"op": ...}` bodies (see OPS.md). Version 2
/// readers also accept version 1 bodies.
pub const FORMAT: u32 = 2;

#[cfg(test)]
mod ledger_tests;
#[cfg(test)]
mod matcher_tests;
#[cfg(test)]
mod ops_proptest;
#[cfg(test)]
mod ops_tests;
#[cfg(test)]
mod test_support;
