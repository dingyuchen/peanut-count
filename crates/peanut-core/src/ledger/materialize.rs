use anyhow::Result;
use chrono::NaiveDate;
use serde::Serialize;

use super::{Entry, Ledger};

#[derive(Serialize)]
pub struct DirectiveRow<'a> {
    pub id: &'a str,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub date: NaiveDate,
    pub flag: Option<&'static str>,
    pub payee: Option<&'a str>,
    pub narration: Option<&'a str>,
    pub meta: Option<String>,
    pub links: Option<String>,
    pub tags: Option<String>,
    pub status: &'static str,
}

#[derive(Serialize)]
pub struct PostingRow<'a> {
    pub directive_id: &'a str,
    pub idx: usize,
    pub account: &'a str,
    pub units_num: &'a str,
    pub units_ccy: &'a str,
    pub cost_num: Option<&'a str>,
    pub cost_ccy: Option<&'a str>,
    pub price_num: Option<&'a str>,
    pub price_ccy: Option<&'a str>,
}

impl Ledger {
    /// Materializes a directive and its postings from the validated, booked ledger.
    pub fn materialize<'a>(
        &'a self,
        id: &'a str,
    ) -> Result<(DirectiveRow<'a>, Vec<PostingRow<'a>>)> {
        let entry = self.canonical_entry(id)?;
        let transaction = self.transactions.get(id);
        let mut directive = DirectiveRow {
            id,
            kind: match entry {
                Entry::Open { .. } => "open",
                Entry::Close { .. } => "close",
                Entry::Commodity { .. } => "commodity",
                Entry::Transaction { .. } => "transaction",
                Entry::Budget { .. } => "budget",
                Entry::Balance { .. } => "balance",
                Entry::Price { .. } => "price",
                Entry::Reverse { .. } => "reverse",
            },
            date: entry.date(),
            flag: transaction.map(|_| "*"),
            payee: transaction.and_then(|tx| tx.payee.as_deref()),
            narration: transaction.map(|tx| tx.narration.as_str()),
            meta: None,
            links: None,
            tags: None,
            status: "active",
        };
        if let Entry::Transaction {
            flag,
            meta,
            tags,
            links,
            ..
        } = entry
        {
            directive.flag = Some(flag.symbol());
            if !meta.is_empty() {
                directive.meta = Some(serde_json::to_string(meta)?);
            }
            if !tags.is_empty() {
                directive.tags = Some(serde_json::to_string(tags)?);
            }
            if !links.is_empty() {
                directive.links = Some(serde_json::to_string(links)?);
            }
        }
        let postings = transaction
            .into_iter()
            .flat_map(|tx| &tx.postings)
            .enumerate()
            .map(|(idx, line)| {
                let posting = &line.posting;
                let cost = line.lot.as_ref().map(|lot| &self.lots[lot].cost);
                let price = posting.price.as_ref();
                PostingRow {
                    directive_id: id,
                    idx,
                    account: &posting.account,
                    units_num: &posting.units.number,
                    units_ccy: &posting.units.currency,
                    cost_num: cost.map(|amount| amount.number.as_str()),
                    cost_ccy: cost.map(|amount| amount.currency.as_str()),
                    price_num: price.map(|amount| amount.number.as_str()),
                    price_ccy: price.map(|amount| amount.currency.as_str()),
                }
            })
            .collect();
        Ok((directive, postings))
    }
}
