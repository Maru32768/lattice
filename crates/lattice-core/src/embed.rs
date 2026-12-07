//! Embeddings: provider boundary, the local multilingual-e5 adapter, and the embed job.
//! Runs fully offline once the model is cached, so semantic search needs no LLM or network.

use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use fastembed::{EmbeddingModel, TextEmbedding, TextInitOptions};

use crate::ir::PROSE_KINDS;
use crate::store::Store;

pub const JOB_TYPE: &str = "embed";
/// One job for all of the user's own writing (`user_docs`); the index's triggers queue it whenever a text changes.
pub const JOB_TYPE_USER_DOCS: &str = "embed_notes";
/// Passages per embed call, and so per write to the store.
const BATCH: usize = 64;
/// Passages per ONNX run. fastembed pads a run to its longest passage, and ONNX Runtime does not give back what it takes
/// for runs while the model is loaded. At 64, one call of long paragraphs left 3.3 GB committed and a second call 5.5 GB,
/// and Lattice crashed when Windows ran out of commit. At 4 two such calls leave 1.1 GB, and real articles embed faster,
/// as fewer short passages are padded to a long one's length.
const RUN: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Purpose {
    Query,
    Passage,
}

pub trait EmbeddingProvider: Send + Sync + 'static {
    /// Stored with every vector; vectors from different models are never compared.
    fn model_id(&self) -> &str;
    /// Returns one L2-normalized vector per text.
    fn embed(&self, texts: Vec<String>, purpose: Purpose) -> impl Future<Output = Result<Vec<Vec<f32>>, String>> + Send;
}

/// intfloat/multilingual-e5-small via ONNX Runtime: 384 dims, cross-lingual (ja query ↔ en text).
/// The model (~470MB) is downloaded into `cache_dir` on first use and loaded lazily.
pub struct LocalE5 {
    cache_dir: PathBuf,
    model: Arc<Mutex<Option<TextEmbedding>>>,
    download: bool,
}

impl LocalE5 {
    pub fn new(cache_dir: PathBuf) -> Self {
        Self { cache_dir, model: Arc::new(Mutex::new(None)), download: true }
    }

    /// Never downloads (the CLI): `embed` fails until the app has fetched the model.
    pub fn offline(cache_dir: PathBuf) -> Self {
        Self { download: false, ..Self::new(cache_dir) }
    }

    /// The model file is in the cache (hf-hub's `models--<org>--<name>/snapshots/<rev>/` layout).
    pub fn is_downloaded(&self) -> bool {
        let snapshots = self.cache_dir.join("models--intfloat--multilingual-e5-small").join("snapshots");
        std::fs::read_dir(snapshots).is_ok_and(|mut revs| revs.any(|r| r.is_ok_and(|r| r.path().join("onnx").join("model.onnx").is_file())))
    }
}

impl EmbeddingProvider for LocalE5 {
    fn model_id(&self) -> &str {
        "multilingual-e5-small"
    }

    async fn embed(&self, texts: Vec<String>, purpose: Purpose) -> Result<Vec<Vec<f32>>, String> {
        if !self.is_downloaded() {
            if !self.download {
                return Err("the embedding model is not downloaded yet (the app downloads it on first use)".into());
            }
            // A search shows its full-text matches instead of waiting for the embed job's download.
            if matches!(purpose, Purpose::Query) {
                return Err(crate::msg!("embed.downloading"));
            }
        }
        // e5 is trained with these prefixes; omitting them noticeably hurts retrieval.
        let prefix = match purpose {
            Purpose::Query => "query: ",
            Purpose::Passage => "passage: ",
        };
        let texts: Vec<String> = texts.into_iter().map(|t| format!("{prefix}{t}")).collect();
        let (model, cache_dir) = (self.model.clone(), self.cache_dir.clone());
        // CPU-bound (and the first call downloads): keep it off the async runtime threads.
        tokio::task::spawn_blocking(move || {
            let mut guard = model.lock().unwrap_or_else(|e| e.into_inner());
            if guard.is_none() {
                let opts = TextInitOptions::new(EmbeddingModel::MultilingualE5Small).with_cache_dir(cache_dir).with_show_download_progress(false);
                *guard = Some(TextEmbedding::try_new(opts).map_err(|e| format!("loading embedding model: {e}"))?);
            }
            let vecs = guard.as_mut().expect("initialized above").embed(&texts, Some(RUN)).map_err(|e| e.to_string())?;
            Ok(vecs.into_iter().map(normalize).collect())
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

pub fn normalize(mut v: Vec<f32>) -> Vec<f32> {
    let n = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if n > 0.0 {
        v.iter_mut().for_each(|x| *x /= n);
    }
    v
}

pub fn enqueue(store: &Store, article_id: i64, model: &str) -> Result<(), String> {
    let params = serde_json::json!({ "model": model }).to_string();
    let key = format!("{JOB_TYPE}:{article_id}:{model}");
    store.enqueue_job(JOB_TYPE, article_id, &params, &key).map_err(|e| e.to_string())
}

/// The section heading gives short blocks (list items, one-liners) the context they lack.
fn passage(heading: Option<&str>, text: &str) -> String {
    match heading {
        Some(h) if h != text => format!("{h}\n{text}"),
        _ => text.to_string(),
    }
}

pub async fn run<E: EmbeddingProvider>(store: &Store, embedder: &E, article_id: i64) -> Result<(), String> {
    let model = embedder.model_id();
    let pending = store.unembedded_blocks(article_id, model, PROSE_KINDS).map_err(|e| e.to_string())?;
    for chunk in pending.chunks(BATCH) {
        let texts = chunk.iter().map(|b| passage(b.heading.as_deref(), &b.text)).collect();
        let vecs = embedder.embed(texts, Purpose::Passage).await?;
        if vecs.len() != chunk.len() {
            return Err(format!("embedder returned {} vectors for {} texts", vecs.len(), chunk.len()));
        }
        let items: Vec<_> = chunk.iter().zip(vecs.iter().map(Vec::as_slice)).collect();
        store.upsert_embeddings(model, &items).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// At startup: queues the user-docs job when some text has no vector for `model` (a backfill, a model switch).
pub fn enqueue_user_docs(store: &Store, model: &str) -> Result<(), String> {
    if crate::user_docs::unembedded(store, model, 1).map_err(|e| e.to_string())?.is_empty() {
        return Ok(());
    }
    store
        .conn()
        .execute(
            "INSERT INTO processing_jobs (type, dedup_key) VALUES (?1, ?1)
             ON CONFLICT(dedup_key) DO UPDATE SET status = 'pending', attempt_count = 0, last_error = NULL, next_run_at = NULL
             WHERE status IN ('succeeded', 'failed')",
            [JOB_TYPE_USER_DOCS],
        )
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Embeds every document of the user's that lacks a current vector, a batch at a time, until none is left.
pub async fn run_user_docs<E: EmbeddingProvider>(store: &Store, embedder: &E) -> Result<(), String> {
    let model = embedder.model_id();
    loop {
        let pending = crate::user_docs::unembedded(store, model, BATCH).map_err(|e| e.to_string())?;
        if pending.is_empty() {
            return Ok(());
        }
        let vecs = embedder.embed(pending.iter().map(|d| d.text.clone()).collect(), Purpose::Passage).await?;
        if vecs.len() != pending.len() {
            return Err(format!("embedder returned {} vectors for {} texts", vecs.len(), pending.len()));
        }
        let items: Vec<_> = pending.iter().zip(vecs.iter().map(Vec::as_slice)).collect();
        crate::user_docs::upsert_embeddings(store, model, &items).map_err(|e| e.to_string())?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_search_does_not_wait_for_the_first_download() {
        let dir = std::env::temp_dir().join(format!("lattice-e5-query-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let e = LocalE5::new(dir).embed(vec!["q".into()], Purpose::Query).await.unwrap_err();
        assert!(e.contains("embed.downloading"), "{e}");
    }

    #[tokio::test]
    async fn offline_never_downloads_and_sees_the_cached_model() {
        let dir = std::env::temp_dir().join(format!("lattice-e5-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let e5 = LocalE5::offline(dir.clone());
        assert!(!e5.is_downloaded());
        let err = e5.embed(vec!["x".into()], Purpose::Query).await.unwrap_err();
        assert!(err.contains("not downloaded"), "{err}");
        assert!(!dir.exists(), "nothing was fetched");

        let onnx = dir.join("models--intfloat--multilingual-e5-small").join("snapshots").join("614241f").join("onnx");
        std::fs::create_dir_all(&onnx).unwrap();
        std::fs::write(onnx.join("model.onnx"), "weights").unwrap();
        assert!(e5.is_downloaded());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Records how many texts each call got; fails the second call when `.1` is set.
    struct Counting(Mutex<Vec<usize>>, bool);
    impl EmbeddingProvider for Counting {
        fn model_id(&self) -> &str {
            "counting"
        }
        async fn embed(&self, texts: Vec<String>, _: Purpose) -> Result<Vec<Vec<f32>>, String> {
            let mut calls = self.0.lock().unwrap();
            calls.push(texts.len());
            if self.1 && calls.len() == 2 {
                return Err("interrupted".into());
            }
            Ok(texts.iter().map(|_| vec![1.0]).collect())
        }
    }

    #[tokio::test]
    async fn a_long_article_is_embedded_and_stored_a_batch_at_a_time() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://example.com/a", "https://example.com/a", "example.com").unwrap();
        let body: String = (0..=BATCH).map(|i| format!("<p>Paragraph {i} on checkpoints and background writer tuning in production databases.</p>")).collect();
        let html = format!("<html><head><title>Tuning</title></head><body><article>{body}</article></body></html>");
        let fetched = crate::fetch::Fetched { final_url: "https://example.com/a".into(), status: 200, content_type: None, html };
        crate::ingest::store_fetched(&s, id, &fetched).unwrap();
        // A run that fails on its second call keeps the first batch, and the retry embeds only the rest.
        let e = Counting(Mutex::new(Vec::new()), true);
        run(&s, &e, id).await.unwrap_err();
        assert_eq!(*e.0.lock().unwrap(), [BATCH, 1]);
        assert_eq!(s.unembedded_blocks(id, "counting", PROSE_KINDS).unwrap().len(), 1);
        let e = Counting(Mutex::new(Vec::new()), false);
        run(&s, &e, id).await.unwrap();
        assert_eq!(*e.0.lock().unwrap(), [1]);
        assert!(s.unembedded_blocks(id, "counting", PROSE_KINDS).unwrap().is_empty());
    }
}
