//! Fallback chain (F3): up to three (provider, model) entries tried in order. An entry that
//! just failed is tried last for a while, so a usage-limited CLI is not hit on every call.
//! The chain is swappable at runtime; the job runners share one instance.

use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::anthropic::Anthropic;
use crate::claude::ClaudeCli;
use crate::codex::CodexCli;
use crate::gemini::Gemini;
use crate::llm::{Completion, Effort, LlmError, LlmProvider};
use crate::msg;
use crate::openai::OpenAi;
use crate::store::{SECRET_PREFIX, Store};
use ts_rs::TS;

pub const CHAIN_SETTING: &str = "llm_chain";
/// Single-model setting from before the chain; becomes the first entry until the chain is saved.
const LEGACY_MODEL_SETTING: &str = "claude_model";
pub const MAX_ENTRIES: usize = 3;
const COOLDOWN: Duration = Duration::from_secs(300);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    ClaudeCli,
    CodexCli,
    Openai,
    Gemini,
    Anthropic,
}

impl ProviderKind {
    /// (settings key, env var) of the API key, for API providers.
    pub fn key_names(self) -> Option<(String, &'static str)> {
        match self {
            Self::Openai => Some((format!("{SECRET_PREFIX}openai_api_key"), "OPENAI_API_KEY")),
            Self::Gemini => Some((format!("{SECRET_PREFIX}gemini_api_key"), "GEMINI_API_KEY")),
            Self::Anthropic => Some((format!("{SECRET_PREFIX}anthropic_api_key"), "ANTHROPIC_API_KEY")),
            Self::ClaudeCli | Self::CodexCli => None,
        }
    }

    /// Reasoning efforts the provider accepts: Claude `--effort`, Codex `model_reasoning_effort`,
    /// OpenAI `reasoning.effort`, Anthropic `output_config.effort`, Gemini `thinkingLevel`.
    pub fn efforts(self) -> &'static [Effort] {
        use Effort::*;
        match self {
            Self::Gemini => &[Low, Medium, High],
            Self::ClaudeCli | Self::CodexCli | Self::Openai | Self::Anthropic => &[Low, Medium, High, Xhigh, Max],
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ChainEntry {
    pub kind: ProviderKind,
    /// None uses the provider's default model.
    pub model: Option<String>,
    /// None uses the provider's (or model's) default. Absent in chains saved before efforts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<Effort>,
}

impl ChainEntry {
    /// Trimmed model, empty meaning the default; `Err` is an effort the provider does not take.
    pub fn normalized(self) -> Result<Self, Effort> {
        if let Some(x) = self.effort.filter(|x| !self.kind.efforts().contains(x)) {
            return Err(x);
        }
        Ok(Self { model: self.model.map(|m| m.trim().to_string()).filter(|m| !m.is_empty()), ..self })
    }
}

pub fn load_config(store: &Store) -> Result<Vec<ChainEntry>, String> {
    let saved = store.setting(CHAIN_SETTING).map_err(|e| e.to_string())?;
    let parsed = saved.and_then(|s| match serde_json::from_str::<Vec<ChainEntry>>(&s) {
        Ok(entries) => Some(entries),
        Err(e) => {
            log::warn!("llm_chain setting unreadable, using default: {e}");
            None
        }
    });
    if let Some(entries) = parsed.filter(|e| !e.is_empty()) {
        return Ok(entries);
    }
    let model = store.setting(LEGACY_MODEL_SETTING).map_err(|e| e.to_string())?;
    Ok(vec![ChainEntry { kind: ProviderKind::ClaudeCli, model, effort: None }])
}

/// Whether the reader chose a provider, in a chain or, before chains, a Claude model.
pub fn configured(store: &Store) -> Result<bool, String> {
    Ok(store.setting(CHAIN_SETTING).map_err(|e| e.to_string())?.is_some() || store.setting(LEGACY_MODEL_SETTING).map_err(|e| e.to_string())?.is_some())
}

/// Validates and stores the chain; returns it normalized (trimmed models, empty = default).
pub fn save_config(store: &Store, entries: Vec<ChainEntry>) -> Result<Vec<ChainEntry>, String> {
    if entries.is_empty() || entries.len() > MAX_ENTRIES {
        return Err(msg!("chain.entries", max = MAX_ENTRIES));
    }
    let entries = entries
        .into_iter()
        .enumerate()
        .map(|(i, e)| e.normalized().map_err(|x| msg!("chain.effortUnsupported", step = i + 1, effort = x.as_str())))
        .collect::<Result<Vec<_>, _>>()?;
    let json = serde_json::to_string(&entries).map_err(|e| e.to_string())?;
    store.set_setting(CHAIN_SETTING, Some(&json)).map_err(|e| e.to_string())?;
    Ok(entries)
}

/// A CLI provider whose program is on PATH, offered by the first-run screen.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export)]
pub struct DetectedCli {
    pub provider: ProviderKind,
    /// Where the program was found.
    pub command: String,
}

/// The CLI providers whose programs are in `path` (PATH's value), found as `Command::new` finds them: Windows adds
/// only `.exe`, so an npm `.cmd` shim, which the adapters could not start, does not count. Runs nothing.
pub fn detect_local_clis(path: Option<&std::ffi::OsStr>) -> Vec<DetectedCli> {
    let dirs: Vec<_> = path.map(|p| std::env::split_paths(p).collect()).unwrap_or_default();
    [(ProviderKind::ClaudeCli, ClaudeCli::default().program), (ProviderKind::CodexCli, CodexCli::default().program)]
        .into_iter()
        .filter_map(|(provider, program)| {
            let file = format!("{program}{}", std::env::consts::EXE_SUFFIX);
            let found = dirs.iter().map(|d: &std::path::PathBuf| d.join(&file)).find(|p| runnable(p))?;
            Some(DetectedCli { provider, command: found.to_string_lossy().into_owned() })
        })
        .collect()
}

/// A file `Command::new` can start: on Unix, one without an execute bit fails to spawn.
fn runnable(p: &std::path::Path) -> bool {
    #[cfg(unix)]
    let executable = |m: &std::fs::Metadata| {
        use std::os::unix::fs::PermissionsExt;
        m.permissions().mode() & 0o111 != 0
    };
    #[cfg(not(unix))]
    let executable = |_: &std::fs::Metadata| true;
    p.metadata().is_ok_and(|m| m.is_file() && executable(&m))
}

/// API key from settings, else the environment. Returns the key and where it came from.
pub fn api_key(store: &Store, kind: ProviderKind) -> Result<Option<(String, &'static str)>, String> {
    let Some((setting, env)) = kind.key_names() else {
        return Ok(None);
    };
    if let Some(k) = store.setting(&setting).map_err(|e| e.to_string())?.filter(|k| !k.is_empty()) {
        return Ok(Some((k, "stored")));
    }
    Ok(std::env::var(env).ok().filter(|k| !k.trim().is_empty()).map(|k| (k, "env")))
}

pub fn set_api_key(store: &Store, kind: ProviderKind, key: Option<&str>) -> Result<(), String> {
    let (setting, _) = kind.key_names().ok_or_else(|| msg!("chain.noApiKey"))?;
    store.set_setting(&setting, key.map(str::trim).filter(|k| !k.is_empty())).map_err(|e| e.to_string())
}

/// Any configured provider; an enum because `LlmProvider` is not object-safe.
pub enum AnyLlm {
    Claude(ClaudeCli),
    Codex(CodexCli),
    OpenAi(OpenAi),
    Gemini(Gemini),
    Anthropic(Anthropic),
}

impl LlmProvider for AnyLlm {
    fn name(&self) -> &str {
        match self {
            Self::Claude(p) => p.name(),
            Self::Codex(p) => p.name(),
            Self::OpenAi(p) => p.name(),
            Self::Gemini(p) => p.name(),
            Self::Anthropic(p) => p.name(),
        }
    }

    async fn complete_json(&self, system: &str, input: &str, schema: &Value) -> Result<Completion, LlmError> {
        match self {
            Self::Claude(p) => p.complete_json(system, input, schema).await,
            Self::Codex(p) => p.complete_json(system, input, schema).await,
            Self::OpenAi(p) => p.complete_json(system, input, schema).await,
            Self::Gemini(p) => p.complete_json(system, input, schema).await,
            Self::Anthropic(p) => p.complete_json(system, input, schema).await,
        }
    }

    async fn complete_json_now(&self, system: &str, input: &str, schema: &Value) -> Result<Completion, LlmError> {
        match self {
            Self::Codex(p) => p.complete_json_now(system, input, schema).await,
            other => other.complete_json(system, input, schema).await,
        }
    }
}

/// Builds the providers for the stored chain, with API keys resolved now.
pub fn load(store: &Store) -> Result<Vec<(AnyLlm, Option<String>)>, String> {
    load_config(store)?.iter().map(|e| build(store, e)).collect()
}

/// The provider for one entry, with its API key resolved now, and the model to record when it reports none.
pub fn build(store: &Store, e: &ChainEntry) -> Result<(AnyLlm, Option<String>), String> {
    let key = api_key(store, e.kind)?.map(|(k, _)| k);
    Ok((provider(e, key), e.model.clone()))
}

/// The provider for one entry with the given API key (ignored by the CLIs).
pub fn provider(e: &ChainEntry, key: Option<String>) -> AnyLlm {
    let (model, effort) = (e.model.clone(), e.effort);
    match e.kind {
        ProviderKind::ClaudeCli => {
            let mut c = ClaudeCli::default();
            c.effort = effort;
            c.set_model(model);
            AnyLlm::Claude(c)
        }
        ProviderKind::CodexCli => AnyLlm::Codex(CodexCli { model, effort, ..CodexCli::default() }),
        ProviderKind::Openai => AnyLlm::OpenAi(OpenAi::new(key, model, effort)),
        ProviderKind::Gemini => AnyLlm::Gemini(Gemini::new(key, model, effort)),
        ProviderKind::Anthropic => AnyLlm::Anthropic(Anthropic::new(key, model, effort)),
    }
}

#[derive(Clone)]
struct Failure {
    at: Instant,
    cooldown: Duration,
    error: String,
}

impl Failure {
    fn cooling(&self) -> bool {
        self.at.elapsed() < self.cooldown
    }
}

struct Slot<P> {
    llm: P,
    model: Option<String>,
    /// The last call's failure (not set by malformed output, which says nothing about the entry
    /// being usable); a success clears it.
    failed: Mutex<Option<Failure>>,
}

/// How a chain entry fared on its last call, for the UI: a fallback that answered hides a failed
/// entry from everything but the log otherwise.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export)]
pub struct ProviderHealth {
    /// `LlmProvider::name`, e.g. "codex-cli".
    pub provider: String,
    pub model: Option<String>,
    /// Why its last call failed; `None` when it has not failed since it last answered (or was configured).
    pub error: Option<String>,
    #[ts(type = "number | null")]
    pub failed_secs_ago: Option<u64>,
    /// Tried after the other entries for now.
    pub cooling: bool,
}

pub struct LlmChain<P = AnyLlm> {
    slots: RwLock<Arc<Vec<Slot<P>>>>,
}

impl<P> LlmChain<P> {
    pub fn new(entries: Vec<(P, Option<String>)>) -> Self {
        let chain = Self { slots: RwLock::new(Arc::new(Vec::new())) };
        chain.set(entries);
        chain
    }

    /// Replaces the chain; calls already in flight finish on the old one.
    pub fn set(&self, entries: Vec<(P, Option<String>)>) {
        let slots = entries.into_iter().map(|(llm, model)| Slot { llm, model, failed: Mutex::new(None) }).collect();
        *self.slots.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(slots);
    }

    /// `f` of each provider, for tests of what was built: `health` shows no effort.
    #[cfg(test)]
    pub(crate) fn each<R>(&self, f: impl Fn(&P) -> R) -> Vec<R> {
        self.slots.read().unwrap_or_else(|e| e.into_inner()).iter().map(|s| f(&s.llm)).collect()
    }
}

impl<P: LlmProvider> LlmChain<P> {
    /// Each entry in configured order.
    pub fn health(&self) -> Vec<ProviderHealth> {
        let slots = self.slots.read().unwrap_or_else(|e| e.into_inner()).clone();
        slots
            .iter()
            .map(|s| {
                let failed = s.failed.lock().unwrap_or_else(|e| e.into_inner()).clone();
                ProviderHealth {
                    provider: s.llm.name().to_string(),
                    model: s.model.clone(),
                    failed_secs_ago: failed.as_ref().map(|f| f.at.elapsed().as_secs()),
                    cooling: failed.as_ref().is_some_and(Failure::cooling),
                    error: failed.map(|f| f.error),
                }
            })
            .collect()
    }
}

/// One call to one entry, recording how it fared.
async fn attempt<P: LlmProvider>(s: &Slot<P>, patient: bool, system: &str, input: &str, schema: &Value) -> Result<Completion, LlmError> {
    let started = Instant::now();
    let result = if patient {
        s.llm.complete_json(system, input, schema).await
    } else {
        s.llm.complete_json_now(system, input, schema).await
    };
    // Every call's time, for tuning parallelism and batch sizes from real timings.
    log::info!(
        "{} ({}) {} in {:.1?} ({} chars in)",
        s.llm.name(),
        s.model.as_deref().unwrap_or("default"),
        if result.is_ok() {
            "answered"
        } else {
            "failed"
        },
        started.elapsed(),
        input.chars().count()
    );
    match result {
        Ok(mut c) => {
            *s.failed.lock().unwrap_or_else(|e| e.into_inner()) = None;
            c.model = c.model.or_else(|| s.model.clone());
            Ok(c)
        }
        Err(e) => {
            log::warn!("{} ({}) failed: {e}", s.llm.name(), s.model.as_deref().unwrap_or("default"));
            // Malformed output is usually a one-off, and a declined text says nothing of the next one (nor
            // should it send every other job to a paid fallback for minutes); limits, auth and timeouts persist.
            let cooldown = match e {
                LlmError::Malformed(_) | LlmError::Declined(_) => None,
                // Back as soon as the limit lets it: what the entry can answer goes to it, and only the rest elsewhere.
                LlmError::RateLimited(wait) => Some(wait),
                _ => Some(COOLDOWN),
            };
            if let Some(cooldown) = cooldown {
                *s.failed.lock().unwrap_or_else(|e| e.into_inner()) = Some(Failure { at: Instant::now(), cooldown, error: e.to_string() });
            }
            Err(e)
        }
    }
}

impl<P: LlmProvider> LlmProvider for LlmChain<P> {
    fn name(&self) -> &str {
        "chain"
    }

    async fn complete_json(&self, system: &str, input: &str, schema: &Value) -> Result<Completion, LlmError> {
        let slots = self.slots.read().unwrap_or_else(|e| e.into_inner()).clone();
        let cooling = |s: &Slot<P>| s.failed.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(Failure::cooling);
        let mut order: Vec<&Slot<P>> = slots.iter().collect();
        order.sort_by_key(|s| cooling(s)); // stable: configured order within each group
        let mut errors = Vec::new();
        let mut limited = Vec::new();
        let last = order.len().saturating_sub(1);
        for (i, s) in order.into_iter().enumerate() {
            // With nothing left to try, a rate limit is worth waiting out.
            match attempt(s, i == last, system, input, schema).await {
                Ok(c) => return Ok(c),
                Err(LlmError::RateLimited(_)) => limited.push(s),
                Err(e) => errors.push(e),
            }
        }
        // The others could not answer at all, so the entry that only asked for a wait still can.
        for s in limited {
            match attempt(s, true, system, input, schema).await {
                Ok(c) => return Ok(c),
                Err(e) => errors.push(e),
            }
        }
        match errors.len() {
            0 => Err(LlmError::Unavailable("no model configured".into())),
            1 => Err(errors.pop().expect("one error")),
            _ => Err(LlmError::Failed(errors.iter().map(ToString::to_string).collect::<Vec<_>>().join(" / "))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::segments::tests::Fake;

    #[test]
    fn detects_only_the_cli_programs_on_path() {
        assert!(detect_local_clis(None).is_empty());
        let dir = std::env::temp_dir().join(format!("lattice-detect-{}", std::process::id()));
        let (empty, bin) = (dir.join("empty"), dir.join("bin"));
        std::fs::create_dir_all(&empty).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        let exe = |n: &str| bin.join(format!("{n}{}", std::env::consts::EXE_SUFFIX));
        let program = |n: &str| {
            std::fs::write(exe(n), "").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(exe(n), std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        };
        program("claude");
        std::fs::create_dir_all(exe("codex")).unwrap(); // a directory by the name is no program
        let path = std::env::join_paths([&empty, &bin]).unwrap();
        let found = detect_local_clis(Some(&path));
        assert_eq!(
            found.iter().map(|c| (c.provider, c.command.clone())).collect::<Vec<_>>(),
            [(ProviderKind::ClaudeCli, exe("claude").to_string_lossy().into_owned())]
        );
        std::fs::remove_dir(exe("codex")).unwrap();
        program("codex");
        assert_eq!(detect_local_clis(Some(&path)).len(), 2);
        assert!(detect_local_clis(Some(&std::env::join_paths([&empty]).unwrap())).is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn falls_back_and_cools_down_failed_entry() {
        let chain = LlmChain::new(vec![(Fake { fail: true, ..Fake::new() }, Some("a".into())), (Fake::new(), Some("b".into()))]);
        let schema = serde_json::json!({});
        let input = r#"[{"i":0,"html":"x"}]"#;
        let c = chain.complete_json("translate", input, &schema).await.unwrap();
        assert_eq!(c.model.as_deref(), Some("fake-1"), "answered by the second entry");
        chain.complete_json("translate", input, &schema).await.unwrap();
        let slots = chain.slots.read().unwrap().clone();
        assert_eq!((slots[0].llm.calls.lock().unwrap().len(), slots[1].llm.calls.lock().unwrap().len()), (1, 2), "failed entry skipped while cooling");
        let health = chain.health();
        assert_eq!(health.len(), 2);
        assert!(health[0].cooling && health[0].error.as_deref().is_some_and(|e| e.contains("usage limit")), "{health:?}");
        assert!(!health[1].cooling && health[1].error.is_none(), "the entry that answered is fine");

        let all_fail = LlmChain::new(vec![(Fake { fail: true, ..Fake::new() }, None), (Fake { fail: true, ..Fake::new() }, None)]);
        let e = all_fail.complete_json("translate", input, &schema).await.unwrap_err().to_string();
        assert_eq!(e.matches("usage limit").count(), 2, "{e}");
        // Summary Fake reports no model: the configured one is recorded.
        let c = LlmChain::new(vec![(Fake::new(), Some("cfg".into()))]).complete_json("You summarize a technical article", "", &schema).await.unwrap();
        assert_eq!((c.model.as_deref(), c.provider.as_str()), (Some("cfg"), "fake"));
    }

    /// `limited` turns down calls that ask for an answer now, for `wait`, and answers the patient ones.
    struct Entry {
        name: &'static str,
        limited: Option<Duration>,
        dead: bool,
        now: std::sync::atomic::AtomicUsize,
        patient: std::sync::atomic::AtomicUsize,
    }

    impl Entry {
        fn new(name: &'static str, limited: Option<Duration>) -> Self {
            Self { name, limited, dead: false, now: Default::default(), patient: Default::default() }
        }
        fn answer(&self) -> Result<Completion, LlmError> {
            if self.dead {
                return Err(LlmError::Failed("dead".into()));
            }
            Ok(Completion { value: serde_json::json!({}), model: None, provider: self.name.into() })
        }
    }

    impl LlmProvider for Entry {
        fn name(&self) -> &str {
            self.name
        }
        async fn complete_json(&self, _: &str, _: &str, _: &Value) -> Result<Completion, LlmError> {
            self.patient.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.answer()
        }
        async fn complete_json_now(&self, _: &str, _: &str, _: &Value) -> Result<Completion, LlmError> {
            self.now.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.limited.map_or_else(|| self.answer(), |wait| Err(LlmError::RateLimited(wait)))
        }
    }

    #[tokio::test]
    async fn a_rate_limited_entry_hands_over_only_for_as_long_as_the_limit_lasts() {
        let schema = serde_json::json!({});
        let chain = |wait| LlmChain::new(vec![(Entry::new("limited", Some(wait)), None), (Entry::new("other", None), None)]);
        let asked_now = |c: &LlmChain<Entry>| c.slots.read().unwrap()[0].llm.now.load(std::sync::atomic::Ordering::SeqCst);

        let held = chain(Duration::from_secs(60));
        assert_eq!(held.complete_json("", "x", &schema).await.unwrap().provider, "other");
        assert!(held.health()[0].cooling, "{:?}", held.health());
        assert_eq!(held.complete_json("", "x", &schema).await.unwrap().provider, "other");
        assert_eq!(asked_now(&held), 1, "not asked again while the limit lasts");

        let over = chain(Duration::ZERO);
        over.complete_json("", "x", &schema).await.unwrap();
        over.complete_json("", "x", &schema).await.unwrap();
        assert_eq!(asked_now(&over), 2, "first again once the limit is over, not after the usual cooldown");
    }

    #[tokio::test]
    async fn a_declined_text_does_not_cool_its_entry() {
        struct Declines;
        impl LlmProvider for Declines {
            fn name(&self) -> &str {
                "declines"
            }
            async fn complete_json(&self, _: &str, input: &str, _: &Value) -> Result<Completion, LlmError> {
                match input {
                    "refused" => Err(LlmError::Declined("refused".into())),
                    _ => Ok(Completion { value: serde_json::json!({}), model: None, provider: "first".into() }),
                }
            }
        }
        let chain = LlmChain::new(vec![(Declines, None)]);
        assert!(matches!(chain.complete_json("", "refused", &serde_json::json!({})).await, Err(LlmError::Declined(_))));
        assert!(!chain.health()[0].cooling, "other articles still go to it: {:?}", chain.health());
        assert_eq!(chain.complete_json("", "other", &serde_json::json!({})).await.unwrap().provider, "first");
    }

    #[tokio::test]
    async fn the_last_entry_left_to_try_waits_out_a_rate_limit() {
        let schema = serde_json::json!({});
        let alone = LlmChain::new(vec![(Entry::new("limited", Some(Duration::from_secs(60))), None)]);
        assert_eq!(alone.complete_json("", "x", &schema).await.unwrap().provider, "limited", "an only entry must not turn a wait into a failure");
    }

    #[tokio::test]
    async fn a_rate_limited_entry_is_waited_for_when_the_others_cannot_answer() {
        let schema = serde_json::json!({});
        let dead = Entry { dead: true, ..Entry::new("dead", None) };
        let chain = LlmChain::new(vec![(Entry::new("limited", Some(Duration::from_secs(60))), None), (dead, None)]);
        assert_eq!(chain.complete_json("", "x", &schema).await.unwrap().provider, "limited");
        assert!(!chain.health()[0].cooling, "it answered: {:?}", chain.health());

        let both_dead = LlmChain::new(vec![
            (Entry { dead: true, ..Entry::new("a", Some(Duration::from_secs(60))) }, None),
            (Entry { dead: true, ..Entry::new("b", None) }, None),
        ]);
        let e = both_dead.complete_json("", "x", &schema).await.unwrap_err().to_string();
        assert_eq!(e.matches("dead").count(), 2, "the reasons, not the rate limit that was waited out: {e}");
    }

    #[test]
    fn an_entry_builds_its_provider_with_its_key_model_and_effort() {
        let s = Store::open_in_memory().unwrap();
        let entry = ChainEntry { kind: ProviderKind::ClaudeCli, model: Some("opus".into()), effort: Some(Effort::High) };
        let (llm, model) = build(&s, &entry).unwrap();
        let AnyLlm::Claude(c) = llm else {
            panic!("a Claude CLI entry builds the Claude CLI");
        };
        assert_eq!((c.model(), c.effort, model), (Some("opus".into()), Some(Effort::High), Some("opus".into())));

        let entry = ChainEntry { kind: ProviderKind::CodexCli, model: Some("gpt-6-astra".into()), effort: Some(Effort::Max) };
        let AnyLlm::Codex(c) = build(&s, &entry).unwrap().0 else {
            panic!("a Codex CLI entry builds the Codex CLI");
        };
        assert_eq!((c.model, c.effort), (Some("gpt-6-astra".into()), Some(Effort::Max)));

        for kind in [ProviderKind::Openai, ProviderKind::Gemini, ProviderKind::Anthropic] {
            let key = format!("key-{kind:?}");
            set_api_key(&s, kind, Some(&key)).unwrap();
            let entry = ChainEntry { kind, model: Some("m-1".into()), effort: Some(Effort::Low) };
            let built = match (kind, build(&s, &entry).unwrap().0) {
                (ProviderKind::Openai, AnyLlm::OpenAi(p)) => (p.key, p.model, p.effort),
                (ProviderKind::Gemini, AnyLlm::Gemini(p)) => (p.key, p.model, p.effort),
                (ProviderKind::Anthropic, AnyLlm::Anthropic(p)) => (p.key, p.model, p.effort),
                _ => panic!("a {kind:?} entry builds its own API"),
            };
            assert_eq!(built, (Some(key), Some("m-1".into()), Some(Effort::Low)), "{kind:?}: its own key itself, not where it was found");
        }
    }

    #[test]
    fn config_migrates_legacy_model_and_keys() {
        let s = Store::open_in_memory().unwrap();
        s.set_setting(LEGACY_MODEL_SETTING, Some("sonnet")).unwrap();
        assert_eq!(load_config(&s).unwrap(), vec![ChainEntry { kind: ProviderKind::ClaudeCli, model: Some("sonnet".into()), effort: None }]);
        let saved = save_config(
            &s,
            vec![
                ChainEntry { kind: ProviderKind::CodexCli, model: Some("  ".into()), effort: Some(Effort::Max) },
                ChainEntry { kind: ProviderKind::Gemini, model: Some(" gemini-pro-latest ".into()), effort: None },
            ],
        )
        .unwrap();
        assert_eq!(saved[0].model, None);
        assert_eq!(load_config(&s).unwrap(), saved);
        let json = s.setting(CHAIN_SETTING).unwrap().unwrap();
        assert!(json.contains(r#""effort":"max""#) && json.matches("effort").count() == 1, "default effort is not stored: {json}");
        let gemini = |effort| ChainEntry { kind: ProviderKind::Gemini, model: None, effort };
        let unsupported = save_config(&s, vec![gemini(None), gemini(Some(Effort::Xhigh))]);
        assert_eq!(unsupported, Err(msg!("chain.effortUnsupported", step = 2, effort = "xhigh")), "Gemini has no xhigh");

        // Chains saved before efforts existed still load, with the default effort.
        s.set_setting(CHAIN_SETTING, Some(r#"[{"kind":"openai","model":null}]"#)).unwrap();
        assert_eq!(load_config(&s).unwrap(), vec![ChainEntry { kind: ProviderKind::Openai, model: None, effort: None }]);
        save_config(&s, saved.clone()).unwrap();
        assert!(save_config(&s, vec![]).is_err());
        assert!(save_config(&s, vec![saved[0].clone(); 4]).is_err());

        set_api_key(&s, ProviderKind::Gemini, Some(" k ")).unwrap();
        assert_eq!(api_key(&s, ProviderKind::Gemini).unwrap(), Some(("k".into(), "stored")));
        assert!(s.setting("secret.gemini_api_key").unwrap().is_some(), "stored as a secret so backups drop it");
        assert!(set_api_key(&s, ProviderKind::ClaudeCli, Some("x")).is_err());
        set_api_key(&s, ProviderKind::Anthropic, Some("a")).unwrap();
        assert!(s.setting("secret.anthropic_api_key").unwrap().is_some());
        assert_eq!(serde_json::to_string(&ProviderKind::Anthropic).unwrap(), "\"anthropic\"");
        assert_eq!(load(&s).unwrap().len(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn a_program_without_an_execute_bit_is_not_offered() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("lattice-detect-mode-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (claude, codex) = (dir.join("claude"), dir.join("codex"));
        std::fs::write(&claude, "").unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o644)).unwrap();
        std::fs::write(&codex, "").unwrap();
        std::fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o755)).unwrap();
        let found = detect_local_clis(Some(dir.as_os_str()));
        assert_eq!(found.iter().map(|c| c.provider).collect::<Vec<_>>(), [ProviderKind::CodexCli]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_provider_counts_as_chosen_in_a_chain_or_as_a_claude_model_saved_before_chains() {
        let s = Store::open_in_memory().unwrap();
        assert!(!configured(&s).unwrap());
        s.set_setting(LEGACY_MODEL_SETTING, Some("sonnet")).unwrap();
        assert!(configured(&s).unwrap(), "a first-run setup must not replace it");
        s.set_setting(LEGACY_MODEL_SETTING, None).unwrap();
        save_config(&s, vec![ChainEntry { kind: ProviderKind::CodexCli, model: None, effort: None }]).unwrap();
        assert!(configured(&s).unwrap());
    }
}
