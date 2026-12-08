#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../../../..");
const CLI_BIN = join(ROOT, "target", "debug", process.platform === "win32" ? "lattice-cli.exe" : "lattice-cli");
const PDFIUM_DLL = join(ROOT, "target", "pdfium", "pdfium.dll");
const PDFVIEW_DIST = join(ROOT, "src-tauri", "pdfview-dist");
const SOURCE_CMAPS_DIR = join(ROOT, "node_modules", "pdfjs-dist", "cmaps");
const BUILD_TIMEOUT_MS = 600_000;
const CARGO_JOBS = "4";

interface VerifyStepResult {
  name: string;
  ok: boolean;
  checks?: Record<string, unknown>;
  details?: Record<string, unknown>;
  error?: string;
}

interface WorkbenchItem {
  id?: number;
  name?: string;
}

/** The phone's index names the workbenches as `groups`, for its filter. */
interface IndexPayload {
  groups?: WorkbenchItem[];
}

const VALID_MODES = new Set(["doctor", "cli-library", "mobile-server", "pdf-assets", "all"]);

function parseArgs(argv: string[]): { mode: string; evidenceDir: string; noBuild: boolean } {
  let mode = "all";
  let evidenceDir = "";
  let noBuild = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --mode. Allowed: doctor, cli-library, mobile-server, pdf-assets, all");
      }
      mode = next;
    } else if (arg === "--evidence-dir") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --evidence-dir");
      }
      evidenceDir = next;
    } else if (arg === "--no-build") {
      noBuild = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Unknown --mode "${mode}". Allowed: ${[...VALID_MODES].join(", ")}`);
  }
  return { mode, evidenceDir: evidenceDir ? resolve(evidenceDir) : "", noBuild };
}

function runBuildStep(name: string, cmd: string, args: string[]): VerifyStepResult {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    timeout: BUILD_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
  });
  const ok = res.status === 0 && !res.error;
  return {
    name,
    ok,
    details: {
      exitCode: res.status,
      signal: res.signal,
      error: res.error ? res.error.message : undefined,
      tail: `${res.stdout ?? ""}\n${res.stderr ?? ""}`.slice(-600),
    },
  };
}

function currentGitHead(): string {
  const res = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8", timeout: 10_000 });
  return res.status === 0 ? (res.stdout?.trim() ?? "") : "";
}

function cliBinaryMtime(): string | null {
  if (!existsSync(CLI_BIN)) {
    return null;
  }
  return statSync(CLI_BIN).mtime.toISOString();
}

function runDoctor(): VerifyStepResult {
  const expectedCmaps = existsSync(SOURCE_CMAPS_DIR)
    ? readdirSync(SOURCE_CMAPS_DIR)
        .filter((f) => f.endsWith(".bcmap"))
        .sort()
    : [];
  const cmapsDir = join(PDFVIEW_DIST, "cmaps");
  const actualCmapsSet = new Set(existsSync(cmapsDir) ? readdirSync(cmapsDir).filter((f) => f.endsWith(".bcmap")) : []);
  const missingCmaps = expectedCmaps.filter((name) => !actualCmapsSet.has(name));
  const wasms = ["openjpeg.wasm", "jbig2.wasm", "qcms_bg.wasm"].map((name) => ({
    name,
    exists: existsSync(join(PDFVIEW_DIST, name)),
  }));
  const checks = {
    cliBinaryExists: existsSync(CLI_BIN),
    cliBinaryMtime: cliBinaryMtime(),
    pdfiumDllExists: process.platform === "win32" ? existsSync(PDFIUM_DLL) : true,
    expectedCmapsCount: expectedCmaps.length,
    cmapsCount: actualCmapsSet.size,
    missingCmapsCount: missingCmaps.length,
    missingCmapsSample: missingCmaps.slice(0, 10),
    cmapsOk: expectedCmaps.length > 0 && missingCmaps.length === 0,
    wasmsOk: wasms.every((w) => w.exists),
    wasms,
  };
  const ok = checks.cliBinaryExists && checks.pdfiumDllExists && checks.cmapsOk && checks.wasmsOk;
  return { name: "doctor", ok, checks };
}

function makeIsolatedDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lattice-verify-"));
  writeFileSync(join(dir, "lattice.db"), Buffer.alloc(0));
  return dir;
}

function cleanChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env["LATTICE_ALLOW_WRITE"];
  return env;
}

function runCli(dataDir: string, extraArgs: string[]): { rc: number; stdout: string; stderr: string } {
  const res = spawnSync(CLI_BIN, ["--data-dir", dataDir, ...extraArgs], {
    cwd: ROOT,
    env: cleanChildEnv(),
    encoding: "utf8",
    timeout: 30_000,
  });
  return { rc: res.status ?? -1, stdout: res.stdout?.trim() ?? "", stderr: res.stderr?.trim() ?? "" };
}

function runCliLibrary(): VerifyStepResult {
  const dataDir = makeIsolatedDataDir();
  try {
    const denied = runCli(dataDir, ["create-workbench", "denied-workbench"]);
    const readOnlyBlocked = denied.rc !== 0 && denied.stderr.includes("--allow-write");

    const created = runCli(dataDir, ["--allow-write", "create-workbench", "verify-live-workbench"]);
    const listed = runCli(dataDir, ["workbenches"]);
    let workbenchesJson: WorkbenchItem[] = [];
    try {
      const parsed: unknown = JSON.parse(listed.stdout);
      if (Array.isArray(parsed)) {
        workbenchesJson = parsed as WorkbenchItem[];
      }
    } catch {
      workbenchesJson = [];
    }
    const matched = workbenchesJson.find((g) => g.name === "verify-live-workbench");
    const foundWorkbench = matched !== undefined;

    const delDenied =
      matched?.id !== undefined ? runCli(dataDir, ["--allow-write", "delete-workbench", String(matched.id)]) : { rc: -1, stdout: "", stderr: "" };
    const deleteGuardOk = matched?.id !== undefined && delDenied.rc !== 0 && delDenied.stderr.includes("--allow-delete");

    return {
      name: "cli-library",
      ok: readOnlyBlocked && created.rc === 0 && listed.rc === 0 && foundWorkbench && deleteGuardOk,
      details: {
        readOnlyBlocked,
        readOnlyStderr: denied.stderr.slice(0, 200),
        createdRc: created.rc,
        foundWorkbench,
        deleteGuardOk,
        deleteStderr: delDenied.stderr.slice(0, 200),
      },
    };
  } finally {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function stopChildAndCleanup(child: ReturnType<typeof spawn> | null, dataDir: string): Promise<string | undefined> {
  if (child && child.exitCode === null) {
    const exited = new Promise<void>((resolveExit) => {
      const timer = setTimeout(resolveExit, 5_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
    if (!child.killed) {
      child.kill();
    }
    await exited;
  }
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    return undefined;
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function runMobileServer(evidenceDir: string): Promise<VerifyStepResult> {
  const dataDir = makeIsolatedDataDir();
  let child: ReturnType<typeof spawn> | null = null;
  let stderrLog = "";
  let stepResult: VerifyStepResult = { name: "mobile-server", ok: false, error: "did not finish" };
  try {
    const seeded = runCli(dataDir, ["--allow-write", "create-workbench", "mobile-verify-workbench"]);
    if (seeded.rc !== 0) {
      stderrLog = seeded.stderr;
      stepResult = { name: "mobile-server", ok: false, error: `seed failed: ${seeded.stderr}` };
      return stepResult;
    }

    child = spawn(CLI_BIN, ["--data-dir", dataDir, "--allow-write", "serve", "--port", "0"], {
      cwd: ROOT,
      env: cleanChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const proc = child;
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      stderrLog += chunk;
    });

    const phoneUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let buf = "";
      const timer = setTimeout(() => rejectUrl(new Error("timeout waiting for serve URL")), 15_000);
      proc.stdout?.setEncoding("utf8");
      proc.stdout?.on("data", (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl !== -1) {
          clearTimeout(timer);
          resolveUrl(buf.slice(0, nl).trim());
        }
      });
      proc.once("error", (err) => {
        clearTimeout(timer);
        rejectUrl(err);
      });
      proc.once("exit", (code) => {
        clearTimeout(timer);
        rejectUrl(new Error(`serve exited early with code ${String(code)}: ${stderrLog}`));
      });
    });

    const parsed = new URL(phoneUrl);
    const base = `${parsed.protocol}//${parsed.host}`;
    const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
    const token = hashParams.get("t") || hashParams.get("token") || parsed.searchParams.get("t") || "";

    const rootRes = await fetch(`${base}/`);
    const rootHtml = await rootRes.text();
    const htmlOk = rootRes.status === 200 && /<html/i.test(rootHtml);

    const unauthRes = await fetch(`${base}/api/ping`);
    const unauthBlocked = unauthRes.status === 401;

    const authHeaders = { Authorization: `Bearer ${token}` };
    const pingRes = await fetch(`${base}/api/ping`, { headers: authHeaders });
    const pingOk = pingRes.status === 200;

    const idxRes = await fetch(`${base}/api/index`, { headers: authHeaders });
    const idxJson = (await idxRes.json()) as IndexPayload;
    const noStoreOk = idxRes.headers.get("cache-control") === "no-store";
    const workbenchVisible = Array.isArray(idxJson.groups) && idxJson.groups.some((g) => g.name === "mobile-verify-workbench");

    stepResult = {
      name: "mobile-server",
      ok: Boolean(token) && htmlOk && unauthBlocked && pingOk && idxRes.status === 200 && noStoreOk && workbenchVisible,
      details: {
        base,
        tokenPresent: Boolean(token),
        htmlOk,
        unauthStatus: unauthRes.status,
        pingStatus: pingRes.status,
        indexStatus: idxRes.status,
        noStoreOk,
        workbenchVisible,
      },
    };
  } catch (err: unknown) {
    stepResult = {
      name: "mobile-server",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    const cleanupError = await stopChildAndCleanup(child, dataDir);
    if (evidenceDir) {
      writeFileSync(join(evidenceDir, "server.stderr.log"), stderrLog, "utf8");
    }
    if (cleanupError) {
      stepResult = {
        ...stepResult,
        details: { ...stepResult.details, cleanupError },
      };
    }
  }
  return stepResult;
}

function runPdfAssets(): VerifyStepResult {
  const doc = runDoctor();
  const res = spawnSync(
    "mise",
    [
      "exec",
      "--",
      "cargo",
      "test",
      "-p",
      "lattice-core",
      "--lib",
      "-j",
      CARGO_JOBS,
      "pdf_engine::tests::pdfium_opens_extracts_renders_and_crops_vector_pdf",
      "--",
      "--exact",
    ],
    {
      cwd: ROOT,
      encoding: "utf8",
      timeout: BUILD_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  const c = doc.checks ?? {};
  return {
    name: "pdf-assets",
    ok: Boolean(c["pdfiumDllExists"]) && Boolean(c["cmapsOk"]) && Boolean(c["wasmsOk"]) && res.status === 0 && !res.error,
    details: {
      cmapsCount: c["cmapsCount"],
      missingCmapsCount: c["missingCmapsCount"],
      pdfiumTestRc: res.status,
      signal: res.signal,
      error: res.error ? res.error.message : undefined,
      tail: `${res.stdout ?? ""}\n${res.stderr ?? ""}`.slice(-400),
    },
  };
}

async function runSafe(name: string, fn: () => VerifyStepResult | Promise<VerifyStepResult>): Promise<VerifyStepResult> {
  try {
    return await fn();
  } catch (err: unknown) {
    return { name, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function main(): Promise<void> {
  let parsedArgs: { mode: string; evidenceDir: string; noBuild: boolean };
  try {
    parsedArgs = parseArgs(process.argv.slice(2));
  } catch (err: unknown) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  const { mode, evidenceDir, noBuild } = parsedArgs;
  if (evidenceDir) {
    mkdirSync(evidenceDir, { recursive: true });
  }
  const results: VerifyStepResult[] = [];
  let buildOk = true;
  if (!noBuild) {
    const needsOverlay = mode === "mobile-server" || mode === "pdf-assets" || mode === "all";
    const needsCli = mode === "cli-library" || mode === "mobile-server" || mode === "all";
    if (needsOverlay) {
      const overlayRes = runBuildStep("build-overlay", "mise", ["exec", "--", "npm", "run", "build:overlay"]);
      results.push(overlayRes);
      if (!overlayRes.ok) {
        buildOk = false;
      }
    }
    if (buildOk && needsCli) {
      const cliRes = runBuildStep("build-cli", "mise", ["exec", "--", "cargo", "build", "-p", "lattice-cli", "-j", CARGO_JOBS]);
      results.push(cliRes);
      if (!cliRes.ok) {
        buildOk = false;
      }
    }
  }
  if (buildOk && (mode === "doctor" || mode === "all")) {
    results.push(await runSafe("doctor", () => runDoctor()));
  }
  if (buildOk && (mode === "cli-library" || mode === "all")) {
    results.push(await runSafe("cli-library", () => runCliLibrary()));
  }
  if (buildOk && (mode === "mobile-server" || mode === "all")) {
    results.push(await runSafe("mobile-server", () => runMobileServer(evidenceDir)));
  }
  if (buildOk && (mode === "pdf-assets" || mode === "all")) {
    results.push(await runSafe("pdf-assets", () => runPdfAssets()));
  }
  const overallOk = results.length > 0 && results.every((r) => r.ok);
  const report = {
    timestamp: new Date().toISOString(),
    gitHead: currentGitHead(),
    cliBinaryMtime: cliBinaryMtime(),
    mode,
    overallOk,
    results,
  };
  if (evidenceDir) {
    writeFileSync(join(evidenceDir, "verify-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(overallOk ? 0 : 1);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
