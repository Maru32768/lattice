use std::collections::HashMap;

use serde_json::{Value, json};

use super::{batch_size, catch_panic};
use crate::msg;
use crate::store::Store;

pub(crate) type ArticleResults = HashMap<i64, Result<(), String>>;

pub(crate) async fn run_article_batch(
    store: &Store,
    job_type: &str,
    article_id: i64,
    attempt: i64,
    full: usize,
    no_result: impl Fn() -> String,
    process: impl AsyncFnOnce(&[i64]) -> Result<ArticleResults, String>,
) -> Result<(), String> {
    // run_claimed owns the first job. Even if a later claim fails, we owe every extra job a finish.
    let mut extra = Vec::new();
    while extra.len() + 1 < batch_size(full, attempt) {
        match store.claim_next_job(&[job_type]) {
            Ok(Some(j)) => extra.push(j),
            _ => break,
        }
    }
    let ids: Vec<i64> = std::iter::once(article_id).chain(extra.iter().filter_map(|j| j.article_id)).collect();
    let outcome = catch_panic(process(&ids)).await;
    let result_for = |id: i64| match &outcome {
        Err(e) => Err(e.clone()),
        Ok(m) => m.get(&id).cloned().unwrap_or_else(|| Err(no_result())),
    };
    for j in extra {
        let r = result_for(j.article_id.unwrap_or_default());
        if let Err(e) = store.finish_job(j.id, r.err().as_deref()) {
            log::error!("{job_type}: finishing job {}: {e}", j.id);
        }
    }
    result_for(article_id)
}

pub(crate) struct ArticleInputs {
    items: Vec<(i64, Value)>,
}

impl ArticleInputs {
    pub(crate) fn collect(ids: &[i64], source: impl Fn(i64) -> rusqlite::Result<Option<Value>>) -> (Self, ArticleResults) {
        let mut out = HashMap::new();
        let mut items: Vec<(i64, Value)> = Vec::new();
        for &id in ids {
            match source(id) {
                Ok(Some(mut v)) => {
                    v["i"] = json!(items.len());
                    items.push((id, v));
                }
                Ok(None) => drop(out.insert(id, Err(msg!("article.noContent")))),
                Err(e) => drop(out.insert(id, Err(e.to_string()))),
            }
        }
        (Self { items }, out)
    }

    pub(crate) fn input(&self) -> Option<String> {
        if self.items.is_empty() {
            return None;
        }
        Some(json!({"articles": self.items.iter().map(|(_, v)| v).collect::<Vec<_>>()}).to_string())
    }

    pub(crate) fn responses<'a>(&self, response: &'a Value) -> impl Iterator<Item = (i64, &'a Value)> {
        response["items"].as_array().into_iter().flatten().filter_map(|item| {
            let i = item["i"].as_u64()?;
            let &(id, _) = self.items.get(i as usize)?;
            Some((id, item))
        })
    }
}
