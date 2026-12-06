//! The phone's questions (design-review §32): taken at once and answered in a task of the server's own, for the phone
//! to come back for. A request that waited for the model would end with the phone's connection, which a tunnel cuts
//! after 100 seconds and a phone whenever its screen goes off, and the answer with it.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::Response;
use lattice_core::mobile::{self, Answer, AskKind, AskState, MobileAsk, blocking};
use lattice_core::msg;
use lattice_core::store::Store;

use super::{Ctx, error, internal_error, json};

/// Answers a question and stores the answer. Without one the server takes no questions.
pub type Asker = Arc<dyn Fn(AskKind) -> Pin<Box<dyn Future<Output = Result<Answer, String>> + Send>> + Send + Sync>;

/// Questions without an answer yet, running or waiting for their turn. Whoever reads the token off the local network
/// can ask: this bounds what they queue of the PC's AI.
const MAX_PENDING: usize = 4;
/// How long an answer or a failure waits for the phone. The sticky itself is in the library by then.
const KEEP: Duration = Duration::from_secs(60 * 60);

/// The questions by the phone's ids, each with when it ended. In memory only: after a restart the phone finds the
/// sticky in the article, or asks again.
#[derive(Clone, Default)]
pub(crate) struct Asks(Arc<Mutex<Table>>);

/// Each question with when it ended.
type Table = HashMap<String, (AskState, Option<Instant>)>;

/// An asker with the questions it has taken. The app keeps one for its whole run: the server it starts again for new
/// settings must still know the questions asked of the one before, or the phone would ask them a second time.
#[derive(Clone)]
pub struct Asking {
    asker: Asker,
    asks: Asks,
}

impl Asking {
    pub fn new(asker: Asker) -> Self {
        Self { asker, asks: Asks::default() }
    }
}

/// Why a question is not taken.
#[derive(Debug, PartialEq)]
enum Refused {
    Full,
}

impl Asks {
    fn lock(&self) -> std::sync::MutexGuard<'_, Table> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn state(&self, id: &str) -> Option<AskState> {
        self.lock().get(id).map(|(state, _)| state.clone())
    }

    /// The state of the question `id`, and whether it is new here and has yet to be asked.
    fn take(&self, id: &str, now: Instant) -> Result<(AskState, bool), Refused> {
        let mut asks = self.lock();
        asks.retain(|_, (_, ended)| ended.is_none_or(|at| now.duration_since(at) < KEEP));
        if let Some((state, _)) = asks.get(id) {
            return Ok((state.clone(), false));
        }
        if asks.values().filter(|(_, ended)| ended.is_none()).count() >= MAX_PENDING {
            return Err(Refused::Full);
        }
        asks.insert(id.to_string(), (AskState::Pending, None));
        Ok((AskState::Pending, true))
    }

    fn end(&self, id: &str, state: AskState, now: Instant) {
        self.lock().insert(id.to_string(), (state, Some(now)));
    }
}

fn state_response(status: StatusCode, state: &AskState) -> Response {
    json(status, &json!(state))
}

/// The server's own asker, while the reader lets the phone use it.
async fn asking(ctx: &Ctx) -> Result<Option<Asking>, String> {
    let Some(asking) = ctx.asking.clone() else {
        return Ok(None);
    };
    let store = ctx.store.clone();
    Ok(blocking(move || mobile::settings(&store)).await?.ai.then_some(asking))
}

pub(crate) async fn offered(ctx: &Ctx) -> Result<bool, String> {
    asking(ctx).await.map(|a| a.is_some())
}

pub(crate) async fn submit(State(ctx): State<Ctx>, body: Bytes) -> Response {
    let Asking { asker, asks } = match asking(&ctx).await {
        Ok(Some(asking)) => asking,
        Ok(None) => return error(StatusCode::FORBIDDEN, &msg!("mobile.aiOff")),
        Err(e) => return internal_error(&e),
    };
    let Some(MobileAsk { id, ask }) = serde_json::from_slice::<MobileAsk>(&body).ok().filter(|a| mobile::valid_op_id(&a.id)) else {
        return error(StatusCode::BAD_REQUEST, &msg!("mobile.badOp"));
    };
    if let Err(e) = ask.check() {
        return error(StatusCode::BAD_REQUEST, &e);
    }
    match asks.take(&id, Instant::now()) {
        Err(Refused::Full) => error(StatusCode::TOO_MANY_REQUESTS, &msg!("mobile.asksFull")),
        Ok((state, false)) => state_response(StatusCode::OK, &state),
        Ok((state, true)) => {
            tokio::spawn(async move {
                // In a task of its own: a panic in there must still end the question, or it would count as pending for good.
                let state = match tokio::spawn(asker(ask)).await {
                    Ok(Ok(answer)) => AskState::Done { answer },
                    Ok(Err(error)) => AskState::Failed { error },
                    Err(e) => {
                        log::warn!("server: a question failed: {e}");
                        AskState::Failed { error: msg!("mobile.askFailed") }
                    }
                };
                asks.end(&id, state, Instant::now());
            });
            state_response(StatusCode::ACCEPTED, &state)
        }
    }
}

pub(crate) async fn state(State(ctx): State<Ctx>, Path(id): Path<String>) -> Response {
    match ctx.asking.and_then(|a| a.asks.state(&id)) {
        Some(state) => state_response(StatusCode::OK, &state),
        None => error(StatusCode::NOT_FOUND, &msg!("mobile.askLost")),
    }
}

/// What only a server that takes questions shows: the PC's chat threads are where the phone goes on asking.
async fn chats_read<T: serde::Serialize + Send + 'static>(ctx: &Ctx, read: impl FnOnce(&Store) -> Result<T, String> + Send + 'static) -> Response {
    match asking(ctx).await {
        Ok(Some(_)) => {}
        Ok(None) => return error(StatusCode::FORBIDDEN, &msg!("mobile.aiOff")),
        Err(e) => return internal_error(&e),
    }
    let store = ctx.store.clone();
    match blocking(move || read(&store)).await {
        Ok(got) => json(StatusCode::OK, &json!(got)),
        Err(e) => internal_error(&e),
    }
}

pub(crate) async fn threads(State(ctx): State<Ctx>) -> Response {
    chats_read(&ctx, |store| store.chat_threads().map_err(|e| e.to_string())).await
}

pub(crate) async fn messages(State(ctx): State<Ctx>, Path(id): Path<i64>) -> Response {
    chats_read(&ctx, move |store| store.chat_messages(id).map_err(|e| e.to_string())).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::router;
    use axum::Router;
    use axum::body::Body;
    use axum::http::{Request, header};
    use lattice_core::chat::{ChatMessage, Scope};
    use lattice_core::mobile::{MobileSettings, ServerMode};
    use lattice_core::stickies::{Sticky, StickyKind, StickyOrigin};
    use serde_json::Value;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Semaphore;
    use tower::ServiceExt;

    /// A server whose asker waits at `gate` and then answers with the passage as the sticky's, or fails on "fail".
    struct Phone {
        app: Router,
        store: Arc<Store>,
        token: String,
        asked: Arc<AtomicUsize>,
        gate: Arc<Semaphore>,
        asking: Asking,
    }

    fn phone() -> Phone {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let token = mobile::token(&store).unwrap();
        let (asked, gate) = (Arc::new(AtomicUsize::new(0)), Arc::new(Semaphore::new(0)));
        let (count, wait) = (asked.clone(), gate.clone());
        let asker: Asker = Arc::new(move |ask| {
            let (count, wait) = (count.clone(), wait.clone());
            Box::pin(async move {
                count.fetch_add(1, Ordering::SeqCst);
                wait.acquire().await.unwrap().forget();
                let (quote, chat) = match ask {
                    AskKind::Passage { quote, .. } => (quote, None),
                    AskKind::FollowUp { question, .. } => (question, None),
                    AskKind::Chat { scope, question } => (question, Some((None, scope))),
                    AskKind::ChatOn { thread_id, question } => (question, Some((Some(thread_id), Scope::Article { id: 1 }))),
                };
                if quote == "fail" {
                    return Err(msg!("stickies.gone"));
                }
                if let Some((thread, scope)) = chat {
                    let (question, answer, mode, created_at) = (quote, "答え".into(), "full".into(), String::new());
                    let thread_id = thread.unwrap_or(9);
                    let message = ChatMessage { id: 1, thread_id, question, answer, citations: vec![], scope, mode, provider: None, model: None, created_at };
                    return Ok(Answer::Chat(message));
                }
                let (kind, origin) = (StickyKind::Detail, StickyOrigin::Text);
                Ok(Answer::Sticky(Sticky {
                    id: 7,
                    article_id: 1,
                    block_id: None,
                    parent: None,
                    origin,
                    kind,
                    quote,
                    quote_prefix: None,
                    quote_suffix: None,
                    messages: vec![],
                }))
            })
        });
        let asking = Asking::new(asker);
        let app = router(store.clone(), Some(Arc::new(|_| {})), Some(asking.clone()));
        let phone = Phone { app, store, token, asked, gate, asking };
        phone.allow(true);
        phone
    }

    impl Phone {
        fn allow(&self, ai: bool) {
            mobile::save_settings(&self.store, &MobileSettings { mode: ServerMode::Off, port: mobile::DEFAULT_PORT, public_url: String::new(), ai }).unwrap();
        }

        async fn send(&self, request: axum::http::request::Builder, body: Body) -> (StatusCode, Value) {
            let request = request.header(header::AUTHORIZATION, format!("Bearer {}", self.token)).body(body).unwrap();
            let response = self.app.clone().oneshot(request).await.unwrap();
            let status = response.status();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
            (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
        }

        async fn post(&self, body: Value) -> (StatusCode, Value) {
            self.send(Request::post("/api/asks"), Body::from(body.to_string())).await
        }

        async fn get(&self, path: &str) -> (StatusCode, Value) {
            self.send(Request::get(path), Body::empty()).await
        }

        /// The state of `id` once it is no longer pending.
        async fn ended(&self, id: &str) -> Value {
            loop {
                let (status, state) = self.get(&format!("/api/asks/{id}")).await;
                assert_eq!(status, StatusCode::OK);
                if state["status"] != "pending" {
                    return state;
                }
                tokio::task::yield_now().await;
            }
        }
    }

    fn passage(id: &str, quote: &str) -> Value {
        json!({ "id": id, "ask": { "type": "passage", "article_id": 1, "block_id": null, "kind": "detail", "quote": quote, "quote_prefix": null, "quote_suffix": null, "question": "" } })
    }

    #[tokio::test]
    async fn a_question_is_answered_after_the_request_and_asked_once() {
        let phone = phone();
        let (status, state) = phone.post(passage("q1", "MVCC")).await;
        assert_eq!((status, &state["status"]), (StatusCode::ACCEPTED, &json!("pending")));
        let (status, state) = phone.post(passage("q1", "MVCC")).await;
        assert_eq!((status, &state["status"]), (StatusCode::OK, &json!("pending")), "sent again while it waits");
        phone.gate.add_permits(1);
        let state = phone.ended("q1").await;
        assert_eq!((&state["status"], &state["sticky"]["quote"]), (&json!("done"), &json!("MVCC")));
        let (status, again) = phone.post(passage("q1", "MVCC")).await;
        assert_eq!((status, &again["status"]), (StatusCode::OK, &json!("done")), "and after the answer");
        assert_eq!(phone.asked.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_server_started_again_knows_the_questions_of_the_one_before() {
        let mut phone = phone();
        assert_eq!(phone.post(passage("q1", "MVCC")).await.0, StatusCode::ACCEPTED);
        phone.app = router(phone.store.clone(), None, Some(phone.asking.clone()));
        assert_eq!(phone.get("/api/asks/q1").await.1["status"], "pending");
        phone.gate.add_permits(1);
        assert_eq!(phone.ended("q1").await["status"], "done");
        assert_eq!(phone.asked.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_failure_is_kept_with_its_reason_and_an_unknown_id_is_lost() {
        let phone = phone();
        phone.gate.add_permits(1);
        let follow_up = json!({ "id": "q1", "ask": { "type": "follow_up", "sticky": 3, "question": "fail" } });
        assert_eq!(phone.post(follow_up).await.0, StatusCode::ACCEPTED);
        let state = phone.ended("q1").await;
        assert_eq!(state["status"], "failed");
        assert!(state["error"].as_str().unwrap().contains("stickies.gone"));
        let (status, lost) = phone.get("/api/asks/q2").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert!(lost["error"].as_str().unwrap().contains("mobile.askLost"));
    }

    #[tokio::test]
    async fn a_chat_question_is_answered_with_its_message() {
        let phone = phone();
        phone.gate.add_permits(2);
        let new = json!({ "id": "c1", "ask": { "type": "chat", "scope": { "kind": "filter", "filter": { "kind": "all" } }, "question": "WALとは？" } });
        assert_eq!(phone.post(new).await.0, StatusCode::ACCEPTED);
        let state = phone.ended("c1").await;
        assert_eq!((&state["status"], &state["chat"]["thread_id"], &state["chat"]["question"]), (&json!("done"), &json!(9), &json!("WALとは？")));
        assert!(state.get("sticky").is_none());
        let on = json!({ "id": "c2", "ask": { "type": "chat_on", "thread_id": 3, "question": "fsyncは？" } });
        assert_eq!(phone.post(on).await.0, StatusCode::ACCEPTED);
        assert_eq!(phone.ended("c2").await["chat"]["thread_id"], 3);
        let blank = json!({ "id": "c3", "ask": { "type": "chat_on", "thread_id": 3, "question": " " } });
        assert_eq!(phone.post(blank).await.0, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn the_pcs_chats_show_only_where_questions_are_taken() {
        let phone = phone();
        assert_eq!(phone.get("/api/chats").await, (StatusCode::OK, json!([])));
        assert_eq!(phone.get("/api/chats/1").await, (StatusCode::OK, json!([])));
        phone.allow(false);
        for path in ["/api/chats", "/api/chats/1"] {
            let (status, said) = phone.get(path).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{path}");
            assert!(said["error"].as_str().unwrap().contains("mobile.aiOff"));
        }
        phone.allow(true);
        let cli = Phone { app: router(phone.store.clone(), Some(Arc::new(|_| {})), None), ..phone };
        assert_eq!(cli.get("/api/chats").await.0, StatusCode::FORBIDDEN);
        let unsigned = Request::get("/api/chats").body(Body::empty()).unwrap();
        assert_eq!(cli.app.clone().oneshot(unsigned).await.unwrap().status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn what_cannot_be_asked_is_refused_at_once() {
        let phone = phone();
        let long = "x".repeat(2001);
        let mut question = passage("q1", "MVCC");
        question["ask"]["kind"] = json!("question");
        let bad = [
            (passage("q1", "  "), "stickies.badQuote"),
            (passage("q1", &long), "stickies.badQuote"),
            (question, "chat."),
            (json!({ "id": "q1", "ask": { "type": "follow_up", "sticky": 3, "question": " " } }), "chat."),
            (passage("not an id!", "MVCC"), "mobile.badOp"),
            (json!({ "id": "q1" }), "mobile.badOp"),
        ];
        for (body, code) in bad {
            let (status, said) = phone.post(body.clone()).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            assert!(said["error"].as_str().unwrap().contains(code), "{said}");
        }
        assert_eq!(phone.get("/api/asks/q1").await.0, StatusCode::NOT_FOUND);
        assert_eq!(phone.asked.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_fifth_question_waits_for_one_of_the_four() {
        let phone = phone();
        for id in ["a", "b", "c", "d"] {
            assert_eq!(phone.post(passage(id, "MVCC")).await.0, StatusCode::ACCEPTED);
        }
        let (status, said) = phone.post(passage("e", "MVCC")).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert!(said["error"].as_str().unwrap().contains("mobile.asksFull"));
        phone.gate.add_permits(4);
        phone.ended("a").await;
        phone.ended("b").await;
        phone.ended("c").await;
        phone.ended("d").await;
        assert_eq!(phone.post(passage("e", "MVCC")).await.0, StatusCode::ACCEPTED);
    }

    #[tokio::test]
    async fn questions_need_the_token_the_setting_and_the_apps_server() {
        let phone = phone();
        let unsigned = Request::post("/api/asks").body(Body::from(passage("q1", "MVCC").to_string())).unwrap();
        assert_eq!(phone.app.clone().oneshot(unsigned).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        assert_eq!(phone.app.clone().oneshot(Request::get("/api/asks/q1").body(Body::empty()).unwrap()).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        assert_eq!(phone.get("/api/index").await.1["ai"], true);

        phone.allow(false);
        let (status, said) = phone.post(passage("q1", "MVCC")).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "off takes effect without a restart");
        assert!(said["error"].as_str().unwrap().contains("mobile.aiOff"));
        assert_eq!(phone.get("/api/index").await.1["ai"], false, "so the page offers no questions");

        // `lattice-cli serve`: no asker, whatever the setting says.
        phone.allow(true);
        let cli = Phone { app: router(phone.store.clone(), Some(Arc::new(|_| {})), None), ..phone };
        assert_eq!(cli.post(passage("q1", "MVCC")).await.0, StatusCode::FORBIDDEN);
        assert_eq!(cli.get("/api/index").await.1["ai"], false);
        assert_eq!(cli.asked.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_question_is_taken_once_and_no_more_than_four_wait() {
        let asks = Asks::default();
        let now = Instant::now();
        for id in ["a", "b", "c", "d"] {
            assert!(matches!(asks.take(id, now), Ok((AskState::Pending, true))));
        }
        assert!(matches!(asks.take("a", now), Ok((AskState::Pending, false))), "sent again, it is the same question");
        assert_eq!(asks.take("e", now).unwrap_err(), Refused::Full);
        asks.end("a", AskState::Failed { error: "x".into() }, now);
        assert!(matches!(asks.take("e", now), Ok((AskState::Pending, true))), "one that ended makes room");
        assert!(matches!(asks.take("a", now), Ok((AskState::Failed { .. }, false))), "and is not asked again");
    }

    #[test]
    fn an_ended_question_is_forgotten_after_an_hour_and_a_pending_one_never() {
        let asks = Asks::default();
        let start = Instant::now();
        asks.take("done", start).unwrap();
        asks.take("pending", start).unwrap();
        asks.end("done", AskState::Failed { error: "x".into() }, start);
        asks.take("other", start + (KEEP / 2)).unwrap();
        assert!(asks.state("done").is_some());
        asks.take("another", start + KEEP).unwrap();
        assert!(asks.state("done").is_none());
        assert!(matches!(asks.state("pending"), Some(AskState::Pending)));
    }
}
