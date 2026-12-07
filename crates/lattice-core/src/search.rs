//! Hybrid search over blocks: FTS (exact terms like `EPOLLET`) + vectors (meaning),
//! merged with Reciprocal Rank Fusion. RRF needs no score calibration between the two,
//! which raw bm25 and cosine values would.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};

use serde::{Deserialize, Serialize};

use crate::embed::{EmbeddingProvider, Purpose};
use crate::segments::Target;
use crate::store::{HitDetail, Store};
use crate::user_docs::{self, DocScope, UserDoc, UserDocKind};
use ts_rs::TS;

const CANDIDATES: usize = 50;
const RRF_K: f64 = 60.0;
/// In `SearchKind::All`, the user's own writing that matches a word of the query scores this many times its fused score:
/// what they thought about a subject is what they look for first (design-review §43). Writing close only in meaning is
/// not boosted, or any pile of loosely related notes would push an exact article match off the page.
const OWN_WRITING_BOOST: f64 = 1.5;
/// `related_knowledge`'s least cosine similarity. multilingual-e5 puts unrelated passages at about 0.75 and paraphrases
/// above 0.85.
pub const RELATED_MIN_SCORE: f32 = 0.82;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum MatchSource {
    Lexical,
    Semantic,
    Both,
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct SearchHit {
    #[serde(flatten)]
    pub detail: HitDetail,
    pub source: MatchSource,
    pub score: f64,
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct SearchResult {
    pub hits: Vec<SearchHit>,
    /// Set when semantic search could not run (model not downloaded yet, ...): results are lexical only.
    pub semantic_error: Option<String>,
}

pub async fn search<E: EmbeddingProvider>(
    store: &Store,
    embedder: &E,
    query: &str,
    articles: Option<&[i64]>,
    target: &Target,
    limit: usize,
) -> Result<SearchResult, String> {
    let query = query.trim();
    if query.is_empty() || articles.is_some_and(<[i64]>::is_empty) {
        return Ok(SearchResult { hits: Vec::new(), semantic_error: None });
    }
    let vector = query_vector(embedder, query).await;
    block_search(store, embedder.model_id(), query, vector.as_deref().map_err(String::as_str), articles, target, limit)
}

async fn query_vector<E: EmbeddingProvider>(embedder: &E, query: &str) -> Result<Vec<f32>, String> {
    embedder.embed(vec![query.to_string()], Purpose::Query).await?.pop().ok_or_else(|| "no query vector".to_string())
}

fn block_search(
    store: &Store,
    model: &str,
    query: &str,
    vector: Result<&[f32], &str>,
    articles: Option<&[i64]>,
    target: &Target,
    limit: usize,
) -> Result<SearchResult, String> {
    // A large limit (chat's wide budgets) needs deeper lists than the fused page itself.
    let candidates = limit.max(CANDIDATES);
    let lexical = store.lexical_search(query, articles, candidates).map_err(|e| e.to_string())?;
    let (semantic, semantic_error) = match vector.map(|q| semantic_search(store, model, q, articles, candidates)) {
        Ok(ids) => (ids?, None),
        Err(e) => (Vec::new(), Some(e.to_string())),
    };
    let fused = fuse(&lexical, &semantic, limit);
    let ids: Vec<i64> = fused.iter().map(|f| f.0).collect();
    let details = store.hit_details(&ids, target).map_err(|e| e.to_string())?;
    let by_id: HashMap<i64, (MatchSource, f64)> = fused.into_iter().map(|(id, s, sc)| (id, (s, sc))).collect();
    let hits = details
        .into_iter()
        .map(|d| {
            let (source, score) = by_id[&d.block_id];
            SearchHit { detail: d, source, score }
        })
        .collect();
    Ok(SearchResult { hits, semantic_error })
}

fn semantic_search(store: &Store, model: &str, q: &[f32], articles: Option<&[i64]>, candidates: usize) -> Result<Vec<i64>, String> {
    let mut top = Top::new(candidates);
    store.scan_embeddings(model, articles, |id, v| top.offer(id, dot(q, v))).map_err(|e| e.to_string())?;
    Ok(top.ranked().into_iter().map(|(id, _)| id).collect())
}

/// Vectors are normalized, so this is their cosine; None for vectors of another size.
fn dot(a: &[f32], b: &[f32]) -> Option<f32> {
    (a.len() == b.len()).then(|| a.iter().zip(b).map(|(x, y)| x * y).sum())
}

/// The best `n` ids by score: a min-heap, so a scan keeps only `n` at a time.
struct Top {
    n: usize,
    heap: BinaryHeap<Reverse<(Ordered, i64)>>,
}

impl Top {
    fn new(n: usize) -> Self {
        Self { n, heap: BinaryHeap::new() }
    }

    fn offer(&mut self, id: i64, score: Option<f32>) {
        let Some(s) = score.map(Ordered) else {
            return;
        };
        if self.heap.len() < self.n {
            self.heap.push(Reverse((s, id)));
        } else if self.heap.peek().is_some_and(|Reverse((min, _))| s > *min) {
            self.heap.pop();
            self.heap.push(Reverse((s, id)));
        }
    }

    /// Best first.
    fn ranked(self) -> Vec<(i64, f32)> {
        let mut ranked: Vec<_> = self.heap.into_iter().map(|Reverse(x)| x).collect();
        ranked.sort_by(|a, b| b.cmp(a));
        ranked.into_iter().map(|(s, id)| (id, s.0)).collect()
    }
}

/// What `search_knowledge` looks through.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum SearchKind {
    /// Articles, notes and concepts together, the user's own writing first among equals.
    #[default]
    All,
    /// Stickies, article notes and workbench pads.
    Notes,
    Concepts,
    /// The blocks of saved articles (`search`).
    Articles,
}

impl std::str::FromStr for SearchKind {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, String> {
        serde_json::from_value(serde_json::Value::String(s.into())).map_err(|_| format!("unknown kind {s:?}: use all, notes, concepts or articles"))
    }
}

impl SearchKind {
    fn doc_kinds(self) -> &'static [UserDocKind] {
        match self {
            Self::All => &[UserDocKind::Sticky, UserDocKind::ArticleNote, UserDocKind::WorkbenchPad, UserDocKind::Concept],
            Self::Notes => UserDocKind::NOTES,
            Self::Concepts => &[UserDocKind::Concept],
            Self::Articles => &[],
        }
    }
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct UserDocHit {
    #[serde(flatten)]
    pub doc: UserDoc,
    pub source: MatchSource,
    pub score: f64,
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum KnowledgeSearchHit {
    Block(SearchHit),
    Doc(UserDocHit),
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct KnowledgeSearchResult {
    pub hits: Vec<KnowledgeSearchHit>,
    /// As in `SearchResult`.
    pub semantic_error: Option<String>,
}

/// `search` across the user's own writing too. `articles` scopes the article blocks, and of the writing only the stickies
/// and notes on those articles, and the pad of `workbench` (the desk the articles are on).
#[allow(clippy::too_many_arguments, reason = "the search's own inputs, passed straight through from each caller")]
pub async fn search_knowledge<E: EmbeddingProvider>(
    store: &Store,
    embedder: &E,
    query: &str,
    kind: SearchKind,
    articles: Option<&[i64]>,
    workbench: Option<i64>,
    target: &Target,
    limit: usize,
) -> Result<KnowledgeSearchResult, String> {
    let query = query.trim();
    if query.is_empty() || (articles.is_some_and(<[i64]>::is_empty) && workbench.is_none()) {
        return Ok(KnowledgeSearchResult { hits: Vec::new(), semantic_error: None });
    }
    let vector = query_vector(embedder, query).await;
    let vector = vector.as_deref().map_err(String::as_str);
    let mut hits: Vec<(f64, KnowledgeSearchHit)> = Vec::new();
    if matches!(kind, SearchKind::All | SearchKind::Articles) {
        let r = block_search(store, embedder.model_id(), query, vector, articles, target, limit)?;
        hits.extend(r.hits.into_iter().map(|h| (h.score, KnowledgeSearchHit::Block(h))));
    }
    let kinds = kind.doc_kinds();
    if !kinds.is_empty() {
        let candidates = limit.max(CANDIDATES);
        let within = DocScope { kinds, articles, workbench };
        let lexical = user_docs::lexical(store, query, within, candidates).map_err(|e| e.to_string())?;
        let semantic = match vector {
            Ok(q) => {
                let mut top = Top::new(candidates);
                user_docs::scan_embeddings(store, embedder.model_id(), within, |id, _, v| top.offer(id, dot(q, v))).map_err(|e| e.to_string())?;
                top.ranked().into_iter().map(|(id, _)| id).collect()
            }
            Err(_) => Vec::new(),
        };
        let fused = fuse(&lexical, &semantic, limit);
        let boost = |source| {
            if kind == SearchKind::All && source != MatchSource::Semantic {
                OWN_WRITING_BOOST
            } else {
                1.0
            }
        };
        let docs = user_docs::get(store, &fused.iter().map(|f| f.0).collect::<Vec<_>>()).map_err(|e| e.to_string())?;
        let by_id: HashMap<i64, (MatchSource, f64)> = fused.into_iter().map(|(id, s, sc)| (id, (s, sc * boost(s)))).collect();
        for doc in docs {
            let (source, score) = by_id[&doc.doc_id];
            hits.push((score, KnowledgeSearchHit::Doc(UserDocHit { doc, source, score })));
        }
    }
    hits.sort_by(|a, b| b.0.total_cmp(&a.0));
    hits.truncate(limit);
    Ok(KnowledgeSearchResult { hits: hits.into_iter().map(|(_, h)| h).collect(), semantic_error: vector.err().map(str::to_string) })
}

/// What the user wrote before that is close in meaning to article `article_id` (design-review §43, Ambient Surfacing):
/// the mean of its block vectors against each stored document vector, best first, at least `min_score`. Its own stickies
/// and note are left out. No model is run, so it costs nothing while reading; an article not embedded yet finds nothing.
pub fn related_knowledge(store: &Store, model: &str, article_id: i64, min_score: f32, limit: usize) -> Result<Vec<UserDocHit>, String> {
    let mut sum: Vec<f32> = Vec::new();
    store
        .scan_embeddings(model, Some(&[article_id]), |_, v| {
            if sum.is_empty() {
                sum = vec![0.0; v.len()];
            }
            if v.len() == sum.len() {
                sum.iter_mut().zip(v).for_each(|(s, x)| *s += x);
            }
        })
        .map_err(|e| e.to_string())?;
    if sum.is_empty() {
        return Ok(Vec::new());
    }
    let centre = crate::embed::normalize(sum);
    let mut top = Top::new(limit);
    let all = DocScope { kinds: SearchKind::All.doc_kinds(), articles: None, workbench: None };
    user_docs::scan_embeddings(store, model, all, |id, article, v| {
        if article != Some(article_id) {
            top.offer(id, dot(&centre, v).filter(|s| *s >= min_score));
        }
    })
    .map_err(|e| e.to_string())?;
    let ranked: HashMap<i64, f32> = top.ranked().into_iter().collect();
    let docs = user_docs::get(store, &ranked.keys().copied().collect::<Vec<_>>()).map_err(|e| e.to_string())?;
    let mut hits: Vec<UserDocHit> =
        docs.into_iter().map(|doc| UserDocHit { score: f64::from(ranked[&doc.doc_id]), doc, source: MatchSource::Semantic }).collect();
    hits.sort_by(|a, b| b.score.total_cmp(&a.score));
    Ok(hits)
}

/// Scores ordered by `total_cmp`, so equality and ordering agree even for NaN.
#[derive(Debug, Clone, Copy)]
struct Ordered(f32);
impl PartialEq for Ordered {
    fn eq(&self, o: &Self) -> bool {
        self.cmp(o).is_eq()
    }
}
impl Eq for Ordered {}
impl PartialOrd for Ordered {
    fn partial_cmp(&self, o: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(o))
    }
}
impl Ord for Ordered {
    fn cmp(&self, o: &Self) -> std::cmp::Ordering {
        self.0.total_cmp(&o.0)
    }
}

/// Reciprocal Rank Fusion over two best-first id lists.
fn fuse(lexical: &[i64], semantic: &[i64], limit: usize) -> Vec<(i64, MatchSource, f64)> {
    let mut acc: HashMap<i64, (MatchSource, f64)> = HashMap::new();
    for (list, src) in [(lexical, MatchSource::Lexical), (semantic, MatchSource::Semantic)] {
        for (rank, &id) in list.iter().enumerate() {
            let e = acc.entry(id).or_insert((src, 0.0));
            if e.0 != src {
                e.0 = MatchSource::Both;
            }
            e.1 += 1.0 / (RRF_K + rank as f64 + 1.0);
        }
    }
    let mut out: Vec<_> = acc.into_iter().map(|(id, (s, sc))| (id, s, sc)).collect();
    out.sort_by(|a, b| b.2.total_cmp(&a.2).then(a.0.cmp(&b.0)));
    out.truncate(limit);
    out
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::fetch::Fetched;
    use crate::ingest::store_fetched;
    use crate::segments::Unit;

    #[test]
    fn rrf_prefers_agreement() {
        let f = fuse(&[1, 2, 3], &[3, 4], 10);
        assert_eq!(f[0], (3, MatchSource::Both, 1.0 / 63.0 + 1.0 / 61.0));
        assert_eq!(f.iter().find(|x| x.0 == 4).unwrap().1, MatchSource::Semantic);
        assert_eq!(fuse(&[1, 2, 3], &[], 2).len(), 2);
    }

    /// Bag-of-letters vectors: texts sharing letters are "semantically" close.
    pub struct Letters;
    impl EmbeddingProvider for Letters {
        fn model_id(&self) -> &str {
            "letters"
        }
        async fn embed(&self, texts: Vec<String>, _: Purpose) -> Result<Vec<Vec<f32>>, String> {
            Ok(texts
                .iter()
                .map(|t| {
                    let mut v = vec![0.0; 26];
                    t.to_ascii_lowercase().bytes().filter(u8::is_ascii_lowercase).for_each(|b| v[(b - b'a') as usize] += 1.0);
                    crate::embed::normalize(v)
                })
                .collect())
        }
    }

    struct Offline;
    impl EmbeddingProvider for Offline {
        fn model_id(&self) -> &str {
            "letters"
        }
        async fn embed(&self, _: Vec<String>, _: Purpose) -> Result<Vec<Vec<f32>>, String> {
            Err("model not downloaded".into())
        }
    }

    fn store_with(body: &str) -> (Store, i64) {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://example.com/a", "https://example.com/a", "example.com").unwrap();
        let html = format!("<html><head><title>MVCC notes</title></head><body><article>{body}</article></body></html>");
        store_fetched(&s, id, &Fetched { final_url: "https://example.com/a".into(), status: 200, content_type: None, html }).unwrap();
        (s, id)
    }

    const BODY: &str = "<h2>Visibility</h2>\
        <p>PostgreSQL keeps tuple visibility in the heap, so pg_visibility inspects the visibility map rather than the index entries.</p>\
        <p>Edge-triggered polling with EPOLLET requires draining the socket until EAGAIN is returned by the kernel.</p>\
        <pre><code>SELECT * FROM pg_visibility_map('t');</code></pre>";

    #[tokio::test]
    async fn article_restriction_precedes_candidate_and_result_limits() {
        let (s, selected) =
            store_with("<p>Needle information relevant to the selected article about PostgreSQL visibility maps and asynchronous socket handling.</p>");
        crate::embed::run(&s, &Letters, selected).await.unwrap();
        for n in 0..=CANDIDATES {
            let url = format!("https://example.com/distractor/{n}");
            let (id, _) = s.upsert_pending(&url, &url, "example.com").unwrap();
            let html = "<html><head><title>Distractor</title></head><body><article><p>Needle.</p></article></body></html>".into();
            store_fetched(&s, id, &Fetched { final_url: url, status: 200, content_type: None, html }).unwrap();
            crate::embed::run(&s, &Letters, id).await.unwrap();
        }
        let target = Target::default();
        let all = search(&s, &Letters, "needle", None, &target, 30).await.unwrap();
        assert_eq!(all.hits.len(), 30);
        assert!(all.hits.iter().all(|hit| hit.detail.article_id != selected));

        let ids = [selected];
        let restricted = search(&s, &Letters, "needle", Some(&ids), &target, 30).await.unwrap();
        assert_eq!(restricted.hits.len(), 1);
        assert_eq!(restricted.hits[0].detail.article_id, selected);
        assert_eq!(restricted.hits[0].source, MatchSource::Both);
        let lexical = search(&s, &Offline, "needle", Some(&ids), &target, 30).await.unwrap();
        assert_eq!(lexical.hits.len(), 1);
        assert_eq!(lexical.hits[0].detail.article_id, selected);
        assert_eq!(lexical.hits[0].source, MatchSource::Lexical);

        let empty = search(&s, &Offline, "needle", Some(&[]), &target, 30).await.unwrap();
        assert!(empty.hits.is_empty());
        assert!(empty.semantic_error.is_none(), "an empty article set needs no embedding model");
    }

    #[tokio::test]
    async fn lexical_semantic_and_fallbacks() {
        let (s, id) = store_with(BODY);
        crate::embed::run(&s, &Letters, id).await.unwrap();

        // Exact identifier, case-insensitive, also inside code blocks.
        let r = search(&s, &Letters, "epollet", None, &Target::default(), 10).await.unwrap();
        assert!(r.hits[0].detail.text.contains("EPOLLET"));
        assert_eq!(r.hits[0].detail.heading.as_deref(), Some("Visibility"));
        assert_eq!(r.hits[0].detail.article_title, "MVCC notes");
        let r = search(&s, &Letters, "pg_visibility_map", None, &Target::default(), 10).await.unwrap();
        assert!(r.hits.iter().any(|h| h.detail.text.starts_with("SELECT") && h.source != MatchSource::Semantic));

        // A Japanese query matches the stored translation lexically, including a 2-char term via LIKE.
        let b = &s.get_article(id, "ja").unwrap().unwrap().blocks[1];
        let p = (b.id, crate::store::sha256_hex(&b.block.text));
        let units = [Unit { source: "x".into(), translation: "可視性情報は<b>ヒープ</b>に保持される".into() }];
        s.insert_segments("ja", "v", None, &[(p.1.as_str(), &units[..], "fake", None)]).unwrap();
        for q in ["可視性情報", "ヒープ", "可視性 保持"] {
            let r = search(&s, &Offline, q, None, &Target::default(), 10).await.unwrap();
            assert_eq!(r.hits.first().map(|h| h.detail.block_id), Some(p.0), "query {q}");
            assert_eq!(r.hits[0].detail.translation.as_deref(), Some("可視性情報はヒープに保持される"));
        }

        // Semantic-only match, and graceful degradation when the embedder is unavailable.
        let r = search(&s, &Letters, "tuple heap visibility", None, &Target::default(), 10).await.unwrap();
        assert!(r.hits.iter().any(|h| h.source != MatchSource::Lexical));
        let r = search(&s, &Offline, "EPOLLET", None, &Target::default(), 10).await.unwrap();
        assert_eq!(r.semantic_error.as_deref(), Some("model not downloaded"));
        assert_eq!(r.hits.len(), 1);

        // FTS syntax in user input is literal, not an error.
        assert!(search(&s, &Offline, "\"unbalanced OR (", None, &Target::default(), 10).await.is_ok());

        // Deleting an article removes its blocks and translations from the index.
        s.exec_for_test(&format!("DELETE FROM articles WHERE id = {id}"));
        assert!(search(&s, &Offline, "EPOLLET", None, &Target::default(), 10).await.unwrap().hits.is_empty());
        assert!(search(&s, &Offline, "可視性情報", None, &Target::default(), 10).await.unwrap().hits.is_empty());
    }

    fn doc_hits(r: &KnowledgeSearchResult) -> Vec<(UserDocKind, i64)> {
        r.hits
            .iter()
            .filter_map(|h| match h {
                KnowledgeSearchHit::Doc(d) => Some((d.doc.kind, d.doc.entity_id)),
                KnowledgeSearchHit::Block(_) => None,
            })
            .collect()
    }

    #[tokio::test]
    async fn knowledge_search_finds_the_users_writing_by_kind_and_puts_it_first() {
        let (s, id) = store_with(BODY);
        crate::embed::run(&s, &Letters, id).await.unwrap();
        s.set_note(id, "My note: EPOLLET needs a drain loop", 0).unwrap();
        let w = crate::workbenches::create(&s, "Networking").unwrap();
        crate::workbenches::append_pad(&s, w, "EPOLLET versus level-triggered").unwrap();
        let input = crate::concepts::ConceptInput { name: "EPOLLET".into(), definition: "Edge-triggered readiness".into(), ..Default::default() };
        let c = crate::concepts::create(&s, &input).unwrap();
        crate::embed::run_user_docs(&s, &Letters).await.unwrap();
        let t = Target::default();

        let all = search_knowledge(&s, &Letters, "epollet", SearchKind::All, None, None, &t, 10).await.unwrap();
        assert!(matches!(all.hits[0], KnowledgeSearchHit::Doc(_)), "the user's own writing ranks above an equal article match");
        assert!(all.hits.iter().any(|h| matches!(h, KnowledgeSearchHit::Block(b) if b.detail.text.contains("EPOLLET"))));
        assert_eq!(doc_hits(&all).len(), 3);

        let notes = search_knowledge(&s, &Letters, "epollet", SearchKind::Notes, None, None, &t, 10).await.unwrap();
        let mut kinds = doc_hits(&notes);
        kinds.sort_by_key(|k| k.0.as_str());
        assert_eq!(kinds, [(UserDocKind::ArticleNote, id), (UserDocKind::WorkbenchPad, w)]);
        assert_eq!(notes.hits.len(), 2, "no article blocks");
        let concepts = search_knowledge(&s, &Letters, "epollet", SearchKind::Concepts, None, None, &t, 10).await.unwrap();
        assert_eq!(doc_hits(&concepts), [(UserDocKind::Concept, c)]);
        let articles = search_knowledge(&s, &Letters, "epollet", SearchKind::Articles, None, None, &t, 10).await.unwrap();
        assert!(!articles.hits.is_empty() && doc_hits(&articles).is_empty());

        // A scope keeps the notes on its articles; without the model, full text still finds them.
        let scoped = search_knowledge(&s, &Offline, "epollet", SearchKind::Notes, Some(&[id]), None, &t, 10).await.unwrap();
        assert_eq!(doc_hits(&scoped), [(UserDocKind::ArticleNote, id)]);
        assert_eq!(scoped.semantic_error.as_deref(), Some("model not downloaded"));
        // Meaning alone: no word in common with the concept's text, but the same letters.
        let r = search_knowledge(&s, &Letters, "triggered edge readiness", SearchKind::Concepts, None, None, &t, 10).await.unwrap();
        assert!(matches!(&r.hits[0], KnowledgeSearchHit::Doc(d) if d.doc.entity_id == c));
    }

    #[tokio::test]
    async fn a_workbench_scope_searches_its_own_pad_but_not_other_desks() {
        let (s, id) = store_with(BODY);
        let desk = crate::workbenches::create(&s, "Networking").unwrap();
        crate::workbenches::add(&s, desk, &[id]).unwrap();
        crate::workbenches::append_pad(&s, desk, "EPOLLET versus level-triggered").unwrap();
        let other = crate::workbenches::create(&s, "Other").unwrap();
        crate::workbenches::append_pad(&s, other, "EPOLLET elsewhere").unwrap();
        let empty = crate::workbenches::create(&s, "Empty").unwrap();
        crate::workbenches::append_pad(&s, empty, "EPOLLET on a desk with no articles").unwrap();
        crate::embed::run_user_docs(&s, &Letters).await.unwrap();
        let t = Target::default();
        let r = search_knowledge(&s, &Letters, "epollet", SearchKind::Notes, Some(&[id]), Some(desk), &t, 10).await.unwrap();
        assert_eq!(doc_hits(&r), [(UserDocKind::WorkbenchPad, desk)]);
        let r = search_knowledge(&s, &Offline, "epollet", SearchKind::All, Some(&[]), Some(empty), &t, 10).await.unwrap();
        assert_eq!(doc_hits(&r), [(UserDocKind::WorkbenchPad, empty)], "full text alone, and a desk with no articles");
    }

    #[tokio::test]
    async fn writing_close_only_in_meaning_does_not_push_out_an_exact_article_match() {
        // The article is not embedded yet, so its block matches by its words alone.
        let (s, _) = store_with(BODY);
        for n in 0..25 {
            let w = crate::workbenches::create(&s, &format!("Desk {n}")).unwrap();
            crate::workbenches::append_pad(&s, w, &format!("people toll {n}")).unwrap();
        }
        crate::embed::run_user_docs(&s, &Letters).await.unwrap();
        let r = search_knowledge(&s, &Letters, "epollet", SearchKind::All, None, None, &Target::default(), 10).await.unwrap();
        assert_eq!(doc_hits(&r).len(), 9, "the pads still come, by meaning");
        assert!(r.hits.iter().any(|h| matches!(h, KnowledgeSearchHit::Block(b) if b.detail.text.contains("EPOLLET"))));
    }

    #[tokio::test]
    async fn related_knowledge_ranks_other_writing_by_closeness_without_the_articles_own() {
        let (s, id) = store_with(BODY);
        crate::embed::run(&s, &Letters, id).await.unwrap();
        let (other, _) = s.upsert_pending("https://example.com/b", "https://example.com/b", "example.com").unwrap();
        s.set_note(id, "PostgreSQL heap visibility", 0).unwrap();
        s.set_note(other, "PostgreSQL visibility map and heap tuples", 0).unwrap();
        let near = crate::concepts::create(&s, &crate::concepts::ConceptInput { name: "Visibility map".into(), ..Default::default() }).unwrap();
        let far = crate::concepts::create(&s, &crate::concepts::ConceptInput { name: "zzz qqq".into(), ..Default::default() }).unwrap();
        crate::embed::run_user_docs(&s, &Letters).await.unwrap();

        let all = related_knowledge(&s, "letters", id, -1.0, 10).unwrap();
        let ids: Vec<(UserDocKind, i64)> = all.iter().map(|h| (h.doc.kind, h.doc.entity_id)).collect();
        assert!(!ids.contains(&(UserDocKind::ArticleNote, id)), "its own note is not news");
        assert_eq!(ids.last(), Some(&(UserDocKind::Concept, far)), "{ids:?}");
        assert!(all.windows(2).all(|p| p[0].score >= p[1].score));
        let close = related_knowledge(&s, "letters", id, 0.7, 10).unwrap();
        let close: Vec<(UserDocKind, i64)> = close.iter().map(|h| (h.doc.kind, h.doc.entity_id)).collect();
        assert!(close.contains(&(UserDocKind::ArticleNote, other)) && close.contains(&(UserDocKind::Concept, near)), "{close:?}");
        assert!(!close.contains(&(UserDocKind::Concept, far)), "under the threshold");
        assert_eq!(related_knowledge(&s, "letters", id, 0.0, 1).unwrap().len(), 1);
        assert!(related_knowledge(&s, "letters", other, 0.0, 10).unwrap().is_empty(), "an article not embedded yet");
    }
}
