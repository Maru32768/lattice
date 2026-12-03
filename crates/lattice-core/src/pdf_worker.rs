//! PDFs are read in an isolated worker: this program started again, under a memory and a time limit.
//! PDFium rendering and `PP-DocLayoutV3` inference run inside the worker so malformed PDFs, native
//! crashes, or excessive memory/time fail only that PDF rather than taking down the app.
//!
//! A binary calls `init` before anything else: the app, and `lattice-cli` for its commands and `serve`.
//! A process that does not (a test run) reads PDFs itself, and so does the worker.

use std::ffi::OsString;
use std::io::{self, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::OnceLock;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::msg;
use crate::pdf::{ExtractProgress, ModelConfig};

/// Set in a worker's environment.
const WORKER: &str = "LATTICE_PDF_WORKER";

/// What a worker writes before its replies. What the program printed before it is passed over: a test run prints a line
/// or two of its own.
const MARKER: &[u8] = b"\0lattice pdf worker\0";

/// How much committed memory a worker may use. Covers PDFium rendering plus `PP-DocLayoutV3` ONNX
/// inference on multi-hundred-page books while capping runaway allocations from malformed PDFs.
const MEMORY: usize = 2 << 30;

/// How long a worker may take over one reply. Extracting a PDF (`Extract`, `Regions`) adds `PAGE_TIME` for each of its pages.
const TIME: Duration = Duration::from_secs(if cfg!(debug_assertions) {
    20 * 60
} else {
    5 * 60
});

/// How much longer extracting a PDF may take for each of its pages. The layout model takes about a second a page on 16 cores
/// and nearly 3 on one, so a book of 300 pages does not fit in `TIME`.
const PAGE_TIME: Duration = Duration::from_secs(3);

/// The longest extracting a PDF may take, however many pages it has.
const MOST_TIME: Duration = Duration::from_secs(60 * 60);

/// The largest reply this process takes in.
const REPLY: usize = 256 << 20;

/// A program that reads PDFs when started with `WORKER` set.
pub(crate) struct Worker {
    program: PathBuf,
    args: Vec<OsString>,
    memory: usize,
    time: Duration,
}

/// This program, once `init` has found that it starts workers.
static THIS: OnceLock<Worker> = OnceLock::new();

/// In a worker, answers the request on stdin and exits. Otherwise PDFs are read in workers from now on.
pub fn init() {
    if std::env::var_os(WORKER).is_some() {
        std::process::exit(i32::from(serve().is_err()));
    }
    match std::env::current_exe() {
        Ok(program) => {
            let _ = THIS.set(Worker { program, args: Vec::new(), memory: MEMORY, time: TIME });
        }
        Err(e) => log::warn!("PDFs are read in this process: {e}"),
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) enum Request {
    /// Single-pass `pdf::extract` returning `(ArticleIr, Vec<Region>)`.
    Extract { fallback: Option<String>, model: Option<ModelConfig> },
    /// `pdf::regions` returning `Vec<Region>` (cache miss on previously stored PDFs).
    Regions { model: Option<ModelConfig> },
    /// `pdf::Figures`: after the PDF, each `src` the worker is sent gets the figure's PNG bytes, or empty.
    Figures,
}

#[derive(Serialize, Deserialize)]
enum Reply<T> {
    Progress(ExtractProgress),
    Done(Result<T, String>),
}

/// `request` about `pdf`, answered in a worker, or by `here` when this process starts none.
pub(crate) fn ask<T: DeserializeOwned>(request: Request, pdf: &[u8], here: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    ask_with_progress(request, pdf, |_| {}, |_| here())
}

/// Like `ask`, forwarding worker progress frames (or in-process callbacks) to `on_progress`.
pub(crate) fn ask_with_progress<T: DeserializeOwned>(
    request: Request,
    pdf: &[u8],
    mut on_progress: impl FnMut(ExtractProgress),
    here: impl FnOnce(&mut dyn FnMut(ExtractProgress)) -> Result<T, String>,
) -> Result<T, String> {
    match THIS.get() {
        Some(worker) => worker.ask_with_progress(&request, pdf, on_progress),
        None => here(&mut on_progress),
    }
}

/// The worker this process starts, if it starts them.
pub(crate) fn this() -> Option<&'static Worker> {
    THIS.get()
}

impl Worker {
    #[cfg(test)]
    pub(crate) fn ask<T: DeserializeOwned>(&self, request: &Request, pdf: &[u8]) -> Result<T, String> {
        self.ask_with_progress(request, pdf, |_| {})
    }

    pub(crate) fn ask_with_progress<T: DeserializeOwned>(&self, request: &Request, pdf: &[u8], on_progress: impl FnMut(ExtractProgress)) -> Result<T, String> {
        self.start(request, pdf)?.reply_with_progress(on_progress)
    }

    /// A worker that has been sent `request` and `pdf`. `pdf.workerFailed`, here or as its first reply, when it does not
    /// start or ends before it has the PDF (the machine out of memory, say), which says nothing about the PDF.
    pub(crate) fn start(&self, request: &Request, pdf: &[u8]) -> Result<Session, String> {
        let mut command = Command::new(&self.program);
        command.args(&self.args).env(WORKER, "1").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000); // CREATE_NO_WINDOW
        let mut child = command.spawn().map_err(|e| {
            log::warn!("starting a PDF worker: {e}");
            msg!("pdf.workerFailed")
        })?;
        // Before the request: until it has one, the worker only waits.
        #[cfg(windows)]
        let job = job::limit(&child, self.memory);
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            return Err(msg!("pdf.workerFailed"));
        };
        let mut session = Session {
            child,
            stdin,
            replies: replies(stdout),
            time: self.time,
            #[cfg(windows)]
            _job: job,
        };
        let ended = |_: String| msg!("pdf.workerFailed");
        session.send(&serde_json::to_vec(request).map_err(|_| msg!("pdf.parseFailed"))?).map_err(ended)?;
        session.send(pdf).map_err(ended)?;
        Ok(session)
    }
}

/// A worker that has been sent a request. Ended when dropped.
pub(crate) struct Session {
    child: Child,
    stdin: ChildStdin,
    replies: Receiver<Result<Vec<u8>, String>>,
    time: Duration,
    #[cfg(windows)]
    _job: Option<job::Job>,
}

impl Session {
    pub(crate) fn send(&mut self, frame: &[u8]) -> Result<(), String> {
        write_frame(&mut self.stdin, frame).map_err(|_| msg!("pdf.parseFailed"))
    }

    /// The worker's next frame. One that comes too late ends the worker.
    pub(crate) fn frame(&mut self) -> Result<Vec<u8>, String> {
        self.frame_within(self.time, too_slow(self.time))
    }

    /// `error`: why the worker was stopped, to tell the user.
    fn timeout(&mut self, error: String) -> String {
        let _ = self.child.kill();
        // A reply that came meanwhile is for this question; the next one would take it as its own.
        self.replies = mpsc::channel().1;
        error
    }

    fn frame_within(&mut self, wait: Duration, error: String) -> Result<Vec<u8>, String> {
        match self.replies.recv_timeout(wait) {
            Ok(frame) => frame,
            Err(RecvTimeoutError::Timeout) => Err(self.timeout(error)),
            // Ended by its memory limit, by a crash, or by an earlier `frame`.
            Err(RecvTimeoutError::Disconnected) => Err(msg!("pdf.parseFailed")),
        }
    }

    /// Reads progress frames followed by the terminal `Done` reply, within the time for the pages the progress counts, all told,
    /// and within the time for one page after each frame.
    pub(crate) fn reply_with_progress<T: DeserializeOwned>(&mut self, mut on_progress: impl FnMut(ExtractProgress)) -> Result<T, String> {
        let start = Instant::now();
        let mut time = self.time;
        // A worker stuck on a page sends nothing more, and the pages after it would otherwise keep it up to `MOST_TIME`.
        let stall = time_for(self.time, 1);
        loop {
            let remaining = (start + time).checked_duration_since(Instant::now()).filter(|d| !d.is_zero()).ok_or_else(|| self.timeout(too_slow(time)))?;
            let (wait, error) = if remaining > stall {
                (stall, stalled(stall))
            } else {
                (remaining, too_slow(time))
            };
            let frame = self.frame_within(wait, error)?;
            let msg: Reply<T> = serde_json::from_slice(&frame).map_err(|_| msg!("pdf.parseFailed"))?;
            match msg {
                Reply::Progress(p) => {
                    time = time_for(self.time, p.total);
                    on_progress(p);
                }
                Reply::Done(res) => return res,
            }
        }
    }
}

fn too_slow(time: Duration) -> String {
    msg!("pdf.tooSlow", minutes = time.as_secs().div_ceil(60))
}

/// Rounded down: 5 minutes and 3 s is over 5 minutes, not 6.
fn stalled(time: Duration) -> String {
    msg!("pdf.stalled", minutes = time.as_secs() / 60)
}

/// How long extracting a PDF of `pages` pages may take.
fn time_for(time: Duration, pages: usize) -> Duration {
    let pages = u32::try_from(pages).unwrap_or(u32::MAX);
    time.saturating_add(PAGE_TIME.saturating_mul(pages)).min(MOST_TIME)
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The frames the worker writes, none larger than `REPLY`, until it ends or writes something else. `pdf.workerFailed`
/// when it ends before its marker: it has read nothing, though a small PDF fits in the pipe and so was sent.
fn replies(stdout: ChildStdout) -> Receiver<Result<Vec<u8>, String>> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = BufReader::new(stdout);
        if skip_to_marker(&mut out).is_err() {
            let _ = tx.send(Err(msg!("pdf.workerFailed")));
            return;
        }
        while let Ok(frame) = read_frame(&mut out, REPLY) {
            if tx.send(Ok(frame)).is_err() {
                return;
            }
        }
    });
    rx
}

fn skip_to_marker(out: &mut impl Read) -> io::Result<()> {
    let (mut matched, mut byte) = (0, [0]);
    for _ in 0..64 << 10 {
        out.read_exact(&mut byte)?;
        matched = if byte[0] == MARKER[matched] {
            matched + 1
        } else {
            usize::from(byte[0] == MARKER[0])
        };
        if matched == MARKER.len() {
            return Ok(());
        }
    }
    Err(io::ErrorKind::InvalidData.into())
}

/// A frame: its length as 8 bytes, little-endian, then its bytes.
fn write_frame(to: &mut impl Write, frame: &[u8]) -> io::Result<()> {
    to.write_all(&(frame.len() as u64).to_le_bytes())?;
    to.write_all(frame)?;
    to.flush()
}

fn read_frame(from: &mut impl Read, max: usize) -> io::Result<Vec<u8>> {
    let mut len = [0; 8];
    from.read_exact(&mut len)?;
    let len = usize::try_from(u64::from_le_bytes(len)).ok().filter(|&len| len <= max).ok_or(io::ErrorKind::InvalidData)?;
    // Grown as the bytes come, not by what the length says.
    let mut frame = Vec::new();
    from.take(len as u64).read_to_end(&mut frame)?;
    if frame.len() < len {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(frame)
}

/// The worker's side: reads the PDF here, since a worker starts no workers.
fn serve() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    output.write_all(MARKER)?;
    output.flush()?;
    let request: Request = serde_json::from_slice(&read_frame(&mut input, usize::MAX)?)?;
    let pdf = read_frame(&mut input, usize::MAX)?;
    match request {
        Request::Extract { fallback, model } => {
            let res = crate::pdf::extract_here_with_progress(&pdf, fallback.as_deref(), model.as_ref(), |p| {
                let _ = write_reply(&mut output, &Reply::<()>::Progress(p));
            });
            write_reply(&mut output, &Reply::Done(res))
        }
        Request::Regions { model } => {
            let res = crate::pdf::regions_here_with_progress(&pdf, model.as_ref(), |p| {
                let _ = write_reply(&mut output, &Reply::<()>::Progress(p));
            });
            write_reply(&mut output, &Reply::Done(res))
        }
        Request::Figures => {
            let engine = crate::pdf_engine::PdfEngine::open(&pdf).map_err(io::Error::other)?;
            let hash_prefix = crate::store::sha256_hex(&pdf)[..16].to_string();
            let mut cache: Option<crate::pdf::PageRenderCache> = None;
            while let Ok(src) = read_frame(&mut input, usize::MAX) {
                let src_str = String::from_utf8_lossy(&src);
                let bytes = crate::pdf::crop_figure_with_engine(&engine, &hash_prefix, &src_str, &mut cache).unwrap_or_default();
                write_frame(&mut output, &bytes)?;
            }
            Ok(())
        }
    }
}

fn write_reply(output: &mut impl Write, value: &impl Serialize) -> io::Result<()> {
    write_frame(output, &serde_json::to_vec(value)?)
}

#[cfg(windows)]
#[allow(unsafe_code, reason = "Windows job object calls")]
mod job {
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOB_OBJECT_LIMIT_PROCESS_MEMORY, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation, SetInformationJobObject,
    };

    /// Ends its process when closed, as when this process ends.
    pub(super) struct Job(HANDLE);

    // SAFETY: a job handle may be used and closed from any thread.
    unsafe impl Send for Job {}

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: the handle is this value's own, closed once.
            unsafe { CloseHandle(self.0) };
        }
    }

    /// `child` in a job that holds it to `memory` bytes of committed memory and keeps a crash from showing an error box.
    /// `None` when that could not be set up: then only the time limit holds.
    pub(super) fn limit(child: &Child, memory: usize) -> Option<Job> {
        // SAFETY: null attributes and name are allowed; a zeroed limit struct is valid, and it outlives the call that reads its
        // size; `child` is borrowed, so its handle is open.
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                log::warn!("no job object for a PDF worker: {}", std::io::Error::last_os_error());
                return None;
            }
            let job = Job(job);
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
            limits.ProcessMemoryLimit = memory;
            if SetInformationJobObject(job.0, JobObjectExtendedLimitInformation, (&raw const limits).cast(), std::mem::size_of_val(&limits) as u32) == 0 {
                log::warn!("setting a PDF worker's limits: {}", std::io::Error::last_os_error());
                return None;
            }
            if AssignProcessToJobObject(job.0, child.as_raw_handle() as HANDLE) == 0 {
                log::warn!("assigning a PDF worker to its job: {}", std::io::Error::last_os_error());
                return None;
            }
            Some(job)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::ArticleIr;
    use crate::pdf::tests::{pdf, quorum};
    use crate::pdf::{Figures, Region};

    /// Room for the test binary, PDFium, and a small PDF.
    const SMALL: usize = 512 << 20;
    const AMPLE: Duration = Duration::from_secs(120);

    /// This test run, started on `serves`.
    fn worker(memory: usize, time: Duration) -> Worker {
        Worker { program: std::env::current_exe().unwrap(), args: ["--exact", "pdf_worker::tests::serves"].map(OsString::from).to_vec(), memory, time }
    }

    #[test]
    fn serves() {
        if std::env::var_os(WORKER).is_some() {
            init();
        }
    }

    /// Set in a test run started to stand for a binary that calls `init`.
    const STARTS: &str = "LATTICE_PDF_WORKER_TEST_STARTS";

    #[test]
    fn init_has_this_program_read_pdfs_in_workers() {
        if std::env::var_os(STARTS).is_none() {
            let me = ["--exact", "pdf_worker::tests::init_has_this_program_read_pdfs_in_workers"];
            let run = Command::new(std::env::current_exe().unwrap()).args(me).env(STARTS, "1").output().unwrap();
            let out = String::from_utf8_lossy(&run.stdout);
            assert!(out.contains("test result: ok. 1 passed"), "{out}");
            return;
        }
        init();
        assert_eq!(this().map(|w| &w.program), Some(&std::env::current_exe().unwrap()));
    }

    fn ir(worker: &Worker, bytes: &[u8]) -> Result<ArticleIr, String> {
        worker.ask::<(ArticleIr, Vec<Region>)>(&Request::Extract { fallback: Some("Quorum".into()), model: None }, bytes).map(|(ir, _)| ir)
    }

    #[test]
    fn a_frame_is_taken_only_whole_and_within_its_limit() {
        let frame = |len: u64, body: &[u8]| [&len.to_le_bytes()[..], body].concat();
        let read = |bytes: Vec<u8>, max| read_frame(&mut &bytes[..], max).map_err(|e| e.kind());
        assert_eq!(read(frame(3, b"abc"), 3), Ok(b"abc".to_vec()));
        assert_eq!(read(frame(3, b"ab"), 3), Err(io::ErrorKind::UnexpectedEof), "cut short, as by a worker that was ended");
        assert_eq!(read(frame(4, b"abcd"), 3), Err(io::ErrorKind::InvalidData), "longer than the reader takes");
        assert_eq!(read(frame(u64::MAX, b"abc"), usize::MAX), Err(io::ErrorKind::UnexpectedEof), "not allocated by what the length says");
    }

    #[test]
    fn a_pdf_reads_in_a_worker_as_it_does_here() {
        let (worker, bytes) = (worker(SMALL, AMPLE), quorum());
        let scripts = pdf(
            &[vec![
                (72., 100., 10., "Each replica grants a lease at lease e"),
                (236., 96.4, 7., "grant"),
                (236., 103., 7., "i,r"),
                (254., 100., 10., ", after it"),
                (72., 112., 10., "receives a lease request from the leader of it."),
            ]],
            None,
        );
        let heading = pdf(
            &[vec![
                (72., 100., 10.5, "A long line of body text that runs across the whole of the column and on to its end,"),
                (72., 112.6, 10.5, "with a second line that is nearly as long as the first one and then comes to a stop."),
                (72., 138., 11.6, "Logical (row-based) log replication"),
                (72., 155., 10.5, "Another way is to use different log formats for replication and for the storage engine,"),
                (72., 167.6, 10.5, "which allows the log to be decoupled from the internals of the storage engine."),
            ]],
            None,
        );
        let json = |r: Vec<Region>| serde_json::to_value(r).unwrap();
        for (file, holds) in [(&bytes, r#""runs":"#), (&scripts, r#""script":"sup""#), (&heading, r#""level":2"#)] {
            assert_eq!(ir(&worker, file), crate::pdf::to_ir(file, Some("Quorum")));
            let here = json(crate::pdf::regions(file).unwrap());
            assert!(here.to_string().contains(holds), "{here}");
            let there: Result<Vec<Region>, String> = worker.ask(&Request::Regions { model: None }, file);
            assert_eq!(json(there.unwrap()), here);
        }
        let here = crate::pdf::to_ir(&bytes, Some("Quorum"));
        assert_eq!(ir(&worker, b"not a pdf"), crate::pdf::to_ir(b"not a pdf", Some("Quorum")), "an error comes back as it is");
        let mut srcs: Vec<String> = here.unwrap().blocks.into_iter().filter_map(|b| b.attrs.src).collect();
        // Out-of-range page and non-v2 src both return None cleanly.
        let prefix = srcs[0].split('/').next().unwrap().to_owned();
        srcs.extend([format!("{prefix}/p9999/0-0-10-10"), "pdf-figure:12.0".to_owned()]);
        let (there, here) = (Figures::read_by(Some(&worker), &bytes).unwrap(), Figures::read_by(None, &bytes).unwrap());
        assert!(there.image(&srcs[0]).unwrap().is_some());
        for src in &srcs {
            assert_eq!(there.image(src), here.image(src), "{src}");
        }
    }

    #[test]
    fn worker_streams_extract_progress_frames_before_done() {
        let bytes = pdf(&[vec![(72., 100., 11., "Page one text.")], vec![(72., 100., 11., "Page two text.")]], None);
        let mut events = Vec::new();
        let (ir, _regions) = worker(SMALL, AMPLE)
            .ask_with_progress::<(ArticleIr, Vec<Region>)>(&Request::Extract { fallback: Some("Two".into()), model: None }, &bytes, |p| events.push(p))
            .unwrap();
        assert!(!ir.blocks.is_empty());
        assert_eq!(
            events,
            vec![
                ExtractProgress { phase: crate::pdf::ExtractPhase::Model, done: 0, total: 2 },
                ExtractProgress { phase: crate::pdf::ExtractPhase::Pages, done: 0, total: 2 },
                ExtractProgress { phase: crate::pdf::ExtractPhase::Pages, done: 1, total: 2 },
                ExtractProgress { phase: crate::pdf::ExtractPhase::Pages, done: 2, total: 2 },
                ExtractProgress { phase: crate::pdf::ExtractPhase::Assemble, done: 2, total: 2 },
            ]
        );
    }

    #[test]
    fn offline_model_config_is_forwarded_to_worker() {
        let dir = std::env::temp_dir().join(format!("lattice-pdf-worker-missing-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let req = Request::Extract { fallback: None, model: Some(ModelConfig { models_dir: dir.clone(), allow_download: false }) };
        let res = worker(SMALL, AMPLE).ask::<(ArticleIr, Vec<Region>)>(&req, &quorum());
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(res.err(), Some(msg!("pdf.modelNotDownloaded")));
    }

    /// Set in a test run started to stand for a binary that has called `init`.
    const INITIALISED: &str = "LATTICE_PDF_WORKER_TEST_INIT";

    #[test]
    fn a_process_that_called_init_reads_no_pdf_itself() {
        let Some(how) = std::env::var_os(INITIALISED) else {
            for how in ["does not start", "is ended"] {
                let me = ["--exact", "pdf_worker::tests::a_process_that_called_init_reads_no_pdf_itself"];
                let run = Command::new(std::env::current_exe().unwrap()).args(me).env(INITIALISED, how).output().unwrap();
                let out = String::from_utf8_lossy(&run.stdout);
                assert!(out.contains("test result: ok. 1 passed"), "a worker that {how}: {out}");
            }
            return;
        };
        // Imported while this process still reads PDFs itself.
        let bytes = quorum();
        let store = crate::store::Store::open_in_memory().unwrap();
        let id = crate::pdf::import(&store, &bytes, None).unwrap();
        // A worker that does not start, or one that is ended at its first answer: what reads the PDF here would read it.
        let last = if how == "does not start" {
            assert!(THIS.set(Worker { program: "no such program".into(), ..worker(SMALL, AMPLE) }).is_ok());
            let failed = msg!("pdf.workerFailed");
            assert_eq!(crate::pdf::to_ir(&bytes, None), Err(failed.clone()));
            assert_eq!(crate::pdf::regions(&bytes).err(), Some(failed.clone()));
            assert!(Figures::parse(&bytes).is_err());
            assert_eq!(crate::pdf::import(&store, &bytes, None), Err(failed.clone()), "not an article that failed to read");
            // Re-extraction, which the user asks for and nothing retries, leaves the article as it is.
            assert_eq!(crate::pdf::reextract(&store, id, &bytes), Err(failed.clone()));
            assert_eq!(store.article_row(id).unwrap().unwrap().extraction_status, "ok");
            failed
        } else {
            assert!(THIS.set(worker(SMALL, Duration::ZERO)).is_ok());
            assert_eq!(crate::pdf::to_ir(&bytes, None), Err(msg!("pdf.tooSlow", minutes = 0)));
            assert_eq!(crate::pdf::regions(&bytes).err(), Some(msg!("pdf.tooSlow", minutes = 0)));
            msg!("pdf.parseFailed")
        };
        // The figures are left for a later try, not recorded as ones the PDF lacks.
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let run = runtime.block_on(crate::images::run(&store, &crate::fetch::client(), id));
        assert_eq!(run, Err(msg!("images.someFailed", error = last)), "the job fails for the figures");
        let recorded: i64 = store.conn().query_row("SELECT count(*) FROM article_images WHERE article_id = ?1", [id], |r| r.get(0)).unwrap();
        assert_eq!(recorded, 0);
        if how == "does not start" {
            // A PDF fetched from a URL is recorded as failed with what was fetched, and its job fails to try again.
            let url = "https://example.com/paper.pdf";
            let fetched = crate::fetch::Resource::Pdf { final_url: url.into(), bytes: bytes.clone() };
            assert_eq!(crate::ingest::store_fetch_result(&store, id, Ok(fetched)), Err(last.clone()));
            let article = store.article_row(id).unwrap().unwrap();
            assert_eq!((article.extraction_status.as_str(), article.last_error), ("failed", Some(last)));
            let kept = store.latest_snapshot(id).unwrap().unwrap();
            assert_eq!((kept.final_url.as_str(), kept.body), (url, bytes));
        }
    }

    #[test]
    fn figures_wait_for_a_worker_that_does_not_start() {
        let missing = Worker { program: "no such program".into(), ..worker(SMALL, AMPLE) };
        assert_eq!(Figures::read_by(Some(&missing), &quorum()).err(), Some(msg!("pdf.workerFailed")), "not a PDF without figures");
    }

    #[test]
    fn a_worker_that_ends_before_it_has_the_pdf_says_nothing_about_it() {
        // This test run with no test to run ends without reading what it is sent, as a worker that cannot set itself up.
        let ending = Worker { args: ["--exact", "no such test"].map(OsString::from).to_vec(), ..worker(SMALL, AMPLE) };
        // One that fits in the pipe, so is sent whole, and one that does not, so cannot be.
        for pdf in [quorum(), vec![b' '; 1 << 20]] {
            let read = ending.ask::<serde_json::Value>(&Request::Extract { fallback: None, model: None }, &pdf);
            assert_eq!(read, Err(msg!("pdf.workerFailed")), "a PDF of {} bytes", pdf.len());
        }
    }

    #[test]
    fn reply_with_progress_enforces_deadline_over_streaming_progress() {
        let progress =
            |done, total| serde_json::to_vec(&Reply::<()>::Progress(ExtractProgress { phase: crate::pdf::ExtractPhase::Pages, done, total })).unwrap();
        let done = serde_json::to_vec(&Reply::Done(Ok(()))).unwrap();

        // Already-buffered frames must not bypass an expired deadline.
        let mut expired = worker(SMALL, Duration::ZERO).start(&Request::Figures, &quorum()).unwrap();
        let (tx, rx) = mpsc::channel();
        let _ = tx.send(Ok(progress(1, 10)));
        let _ = tx.send(Ok(done.clone()));
        expired.replies = rx;
        let mut seen_expired = 0;
        assert_eq!(expired.reply_with_progress::<()>(|_| seen_expired += 1), Err(msg!("pdf.tooSlow", minutes = 0)));
        assert_eq!(seen_expired, 0);

        // Until its first frame a worker has `TIME`, not the 3.08 s of a page.
        let mut silent = worker(SMALL, Duration::from_millis(80)).start(&Request::Figures, &quorum()).unwrap();
        let (_tx, rx) = mpsc::channel();
        silent.replies = rx;
        let begun = Instant::now();
        assert_eq!(silent.reply_with_progress::<()>(|_| {}), Err(msg!("pdf.tooSlow", minutes = 0)));
        assert!(begun.elapsed() < Duration::from_secs(1), "stopped after {:?}", begun.elapsed());

        // Frames that keep coming until the parent stops taking them must not keep moving the deadline of 80 ms on. In this and
        // the next case the first frame is waiting before the parent starts, so the limit it sets does not depend on how soon
        // the thread runs.
        let mut session = worker(SMALL, Duration::from_millis(80)).start(&Request::Figures, &quorum()).unwrap();
        let (tx, rx) = mpsc::channel();
        session.replies = rx;
        let _ = tx.send(Ok(progress(0, 0)));
        let frame = progress(0, 0);
        let feeder = std::thread::spawn(move || {
            for _ in 0..400 {
                std::thread::sleep(Duration::from_millis(25));
                if tx.send(Ok(frame.clone())).is_err() {
                    return;
                }
            }
        });
        assert_eq!(session.reply_with_progress::<()>(|_| {}), Err(msg!("pdf.tooSlow", minutes = 0)));
        feeder.join().unwrap();

        // A page adds `PAGE_TIME` once, and finishing it moves nothing on: a PDF of one page has 3.08 s in all, so a reply at
        // 4 s, after the page at 2 s, is too late. The error rounds whole seconds up to minutes, so it says 1 where 80 ms says 0.
        let mut session = worker(SMALL, Duration::from_millis(80)).start(&Request::Figures, &quorum()).unwrap();
        let (tx, rx) = mpsc::channel();
        session.replies = rx;
        let _ = tx.send(Ok(progress(0, 1)));
        let (page, reply) = (progress(1, 1), done.clone());
        let feeder = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            let _ = tx.send(Ok(page));
            std::thread::sleep(Duration::from_secs(2));
            let _ = tx.send(Ok(reply));
        });
        assert_eq!(session.reply_with_progress::<()>(|_| {}), Err(msg!("pdf.tooSlow", minutes = 1)));
        feeder.join().unwrap();

        // A PDF of 10 pages has its time from the first frame, before any page is done, to the last, when all are.
        let mut session = worker(SMALL, Duration::from_millis(80)).start(&Request::Figures, &quorum()).unwrap();
        let (tx, rx) = mpsc::channel();
        session.replies = rx;
        let _ = tx.send(Ok(progress(0, 10)));
        let last = progress(10, 10);
        let feeder = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            let _ = tx.send(Ok(last));
            std::thread::sleep(Duration::from_millis(200));
            let _ = tx.send(Ok(done));
        });
        assert_eq!(session.reply_with_progress::<()>(|_| {}), Ok(()));
        feeder.join().unwrap();
    }

    #[test]
    fn a_worker_that_keeps_sending_progress_is_stopped_at_the_time_for_its_pages() {
        // A PDF of 2 pages has 6.08 s in all. Frames at most 2 s apart, well within the 3.08 s of a page, do not move that on, so
        // the worker is stopped before the reply at 7 s. When the last frame comes 0.58 s are left, and the error names the
        // 6.08 s, 1 minute, and not those 0.58 s, 0.
        let mut session = worker(SMALL, Duration::from_millis(80)).start(&Request::Figures, &quorum()).unwrap();
        let (tx, rx) = mpsc::channel();
        session.replies = rx;
        let progress = |phase, done| serde_json::to_vec(&Reply::<()>::Progress(ExtractProgress { phase, done, total: 2 })).unwrap();
        let _ = tx.send(Ok(progress(crate::pdf::ExtractPhase::Pages, 0)));
        let later = [
            (2000, progress(crate::pdf::ExtractPhase::Pages, 1)),
            (2000, progress(crate::pdf::ExtractPhase::Pages, 2)),
            (1500, progress(crate::pdf::ExtractPhase::Assemble, 2)),
            (1500, serde_json::to_vec(&Reply::Done(Ok(()))).unwrap()),
        ];
        let feeder = std::thread::spawn(move || {
            for (ms, frame) in later {
                std::thread::sleep(Duration::from_millis(ms));
                let _ = tx.send(Ok(frame));
            }
        });
        assert_eq!(session.reply_with_progress::<()>(|_| {}), Err(msg!("pdf.tooSlow", minutes = 1)));
        feeder.join().unwrap();
    }

    #[test]
    fn a_worker_that_sends_no_more_progress_is_stopped_the_time_of_a_page_after_its_last_frame() {
        // The time of one page is `TIME` and `PAGE_TIME`, however many pages are left and whatever the last frame says, here
        // that the model is being prepared: 3.9 s after the frame at 2 s, so before the reply at 7 s, and not 3.9 s after the
        // first frame or 3 s after the last. The error says the worker stalled, not that `TIME` ran out, and names those 3.9 s
        // in whole minutes rounded down, 0.
        let mut session = worker(SMALL, Duration::from_millis(900)).start(&Request::Figures, &quorum()).unwrap();
        let (tx, rx) = mpsc::channel();
        session.replies = rx;
        let model = serde_json::to_vec(&Reply::<()>::Progress(ExtractProgress { phase: crate::pdf::ExtractPhase::Model, done: 0, total: 1000 })).unwrap();
        let done = serde_json::to_vec(&Reply::Done(Ok(()))).unwrap();
        let _ = tx.send(Ok(model.clone()));
        let begun = Instant::now();
        let feeder = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            let _ = tx.send(Ok(model));
            std::thread::sleep(Duration::from_secs(5));
            // Stopping the worker drops what would have taken the reply.
            tx.send(Ok(done)).is_err()
        });
        assert_eq!(session.reply_with_progress::<()>(|_| {}), Err(msg!("pdf.stalled", minutes = 0)));
        assert!(begun.elapsed() >= Duration::from_millis(5800), "stopped after {:?}", begun.elapsed());
        assert!(feeder.join().unwrap(), "stopped only when the reply came");
    }

    #[test]
    fn a_worker_stuck_after_a_page_is_stopped_the_time_of_one_page_later() {
        stopped_a_page_after(ExtractProgress { phase: crate::pdf::ExtractPhase::Pages, done: 1, total: 1000 });
    }

    #[test]
    fn a_worker_stuck_after_its_last_page_is_stopped_the_time_of_one_page_later() {
        stopped_a_page_after(ExtractProgress { phase: crate::pdf::ExtractPhase::Assemble, done: 1000, total: 1000 });
    }

    /// A worker that sends `last`, having done some pages, and then nothing is stopped the time of one page, 3.9 s, after it:
    /// before the reply at 5 s, and not after the 6.9 s of two pages or the 3 s of `PAGE_TIME` alone.
    fn stopped_a_page_after(last: ExtractProgress) {
        let mut session = worker(SMALL, Duration::from_millis(900)).start(&Request::Figures, &quorum()).unwrap();
        let (tx, rx) = mpsc::channel();
        session.replies = rx;
        let done = serde_json::to_vec(&Reply::Done(Ok(()))).unwrap();
        let _ = tx.send(Ok(serde_json::to_vec(&Reply::<()>::Progress(last)).unwrap()));
        let begun = Instant::now();
        let feeder = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(5));
            let _ = tx.send(Ok(done));
        });
        assert_eq!(session.reply_with_progress::<()>(|_| {}), Err(msg!("pdf.stalled", minutes = 0)));
        assert!(begun.elapsed() >= Duration::from_millis(3800), "stopped after {:?}", begun.elapsed());
        feeder.join().unwrap();
    }

    #[test]
    fn a_stall_names_the_whole_minutes_it_waited() {
        assert_eq!(stalled(Duration::from_secs(303)), msg!("pdf.stalled", minutes = 5), "the time of a page in a release build");
    }

    #[test]
    fn the_time_for_a_pdf_stops_at_an_hour() {
        assert_eq!(time_for(TIME, 0), TIME);
        assert_eq!(time_for(TIME, 331), TIME + Duration::from_secs(331 * 3), "the 331-page book");
        assert_eq!(time_for(TIME, usize::MAX), Duration::from_secs(60 * 60), "however many pages a PDF claims");
    }

    #[test]
    fn a_reply_after_the_time_is_up_answers_nothing() {
        let mut session = worker(SMALL, Duration::from_millis(100)).start(&Request::Figures, &quorum()).unwrap();
        // The reply the worker might write between the timeout and the kill.
        let (reply, replies) = mpsc::channel();
        session.replies = replies;
        let late = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(1));
            let _ = reply.send(Ok(b"late".to_vec()));
        });
        assert_eq!(session.frame(), Err(msg!("pdf.tooSlow", minutes = 0)));
        late.join().unwrap();
        assert_eq!(session.frame(), Err(msg!("pdf.parseFailed")), "not the late reply, for the next figure");
    }

    #[test]
    fn figures_wait_for_a_worker_that_has_ended() {
        let bytes = quorum();
        let src = crate::pdf::to_ir(&bytes, None).unwrap().blocks[1].attrs.src.clone().unwrap();
        // No time to answer in: the worker is ended at the first figure.
        let figures = Figures::read_by(Some(&worker(SMALL, Duration::ZERO)), &bytes).unwrap();
        assert_eq!(figures.image(&src), Err(msg!("pdf.tooSlow", minutes = 0)), "not a figure the PDF lacks");
        assert_eq!(figures.image(&src), Err(msg!("pdf.parseFailed")), "nor are the ones after it");
        // Gone by now, so the next figure cannot even be sent, as after a worker that its memory limit has ended.
        std::thread::sleep(Duration::from_secs(1));
        assert_eq!(figures.image(&src), Err(msg!("pdf.parseFailed")), "nor once it has gone");
    }

    /// Set, to a file for the worker's id, in a test run started to stand for an app that ends while its worker reads.
    const PARENT: &str = "LATTICE_PDF_WORKER_TEST_PARENT";

    #[cfg(windows)]
    #[test]
    fn a_worker_ends_with_the_process_that_started_it() {
        if let Some(file) = std::env::var_os(PARENT) {
            // `Request::Figures` keeps the worker alive waiting on stdin until the parent exits.
            let session = worker(SMALL, AMPLE).start(&Request::Figures, &quorum()).unwrap();
            std::fs::write(file, session.child.id().to_string()).unwrap();
            // Without dropping the session, as an app that crashes.
            std::process::exit(0);
        }
        let file = std::env::temp_dir().join(format!("lattice-pdf-worker-{}", std::process::id()));
        // Its output goes nowhere: the worker would be handed a pipe from it as well, and waiting for that pipe to close
        // would wait for the worker.
        let me = ["--exact", "pdf_worker::tests::a_worker_ends_with_the_process_that_started_it"];
        let parent = Command::new(std::env::current_exe().unwrap()).args(me).env(PARENT, &file).stdout(Stdio::null()).stderr(Stdio::null()).status();
        assert!(parent.unwrap().success());
        let pid = std::fs::read_to_string(&file).unwrap();
        let _ = std::fs::remove_file(&file);
        // By its name as well: once the worker has ended, its id may be another process's.
        let name = std::env::current_exe().unwrap().file_name().unwrap().to_string_lossy().into_owned();
        let only =
            |tool: &str, flag: &str| Command::new(tool).args([flag, "/FI", &format!("PID eq {pid}"), "/FI", &format!("IMAGENAME eq {name}")]).output().unwrap();
        let gone = (0..50).any(|_| {
            std::thread::sleep(Duration::from_millis(100));
            let list = only("tasklist", "/NH");
            assert!(list.status.success(), "an empty list says nothing");
            !String::from_utf8_lossy(&list.stdout).contains(pid.as_str())
        });
        if !gone {
            only("taskkill", "/F");
        }
        assert!(gone, "worker {pid} is still running");
    }
}
