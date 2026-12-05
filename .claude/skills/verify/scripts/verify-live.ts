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

interface GroupItem {
  id?: number;
  name?: string;
}

interface IndexPayload {
  groups?: GroupItem[];
}

function parseArgs(argv: string[]): { mode: string; evidenceDir: string; noBuild: boolean } {
  let mode = "all";
  let evidenceDir = "";
  let noBuild = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--mode" && argv[i + 1]) {
      mode = argv[++i]!;
    } else if (argv[i] === "--evidence-dir" && argv[i + 1]) {
      evidenceDir = argv[++i]!;
    } else if (argv[i] === "--no-build") {
      noBuild = true;
    }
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

function runCli(dataDir: string, extraArgs: string[]): { rc: number; stdout: string; stderr: string } {
  const res = spawnSync(CLI_BIN, ["--data-dir", dataDir, ...extraArgs], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30_000,
  });
  return { rc: res.status ?? -1, stdout: res.stdout?.trim() ?? "", stderr: res.stderr?.trim() ?? "" };
}

function runCliLibrary(): VerifyStepResult {
  const dataDir = makeIsolatedDataDir();
  try {
    const denied = runCli(dataDir, ["create-group", "denied-group"]);
    const readOnlyBlocked = denied.rc !== 0;

    const created = runCli(dataDir, ["--allow-write", "create-group", "verify-live-group"]);
    const listed = runCli(dataDir, ["groups"]);
    let groupsJson: GroupItem[] = [];
    try {
      const parsed: unknown = JSON.parse(listed.stdout);
      if (Array.isArray(parsed)) {
        groupsJson = parsed as GroupItem[];
      }
    } catch {
      groupsJson = [];
    }
    const matched = groupsJson.find((g) => g.name === "verify-live-group");
    const foundGroup = matched !== undefined;

    const delDenied = matched?.id !== undefined ? runCli(dataDir, ["--allow-write", "delete-group", String(matched.id)]) : { rc: -1 };
    const deleteGuardOk = matched?.id !== undefined && delDenied.rc !== 0;

    return {
      name: "cli-library",
      ok: readOnlyBlocked && created.rc === 0 && listed.rc === 0 && foundGroup && deleteGuardOk,
      details: {
        readOnlyBlocked,
        createdRc: created.rc,
        foundGroup,
        deleteGuardOk,
      },
    };
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function runMobileServer(evidenceDir: string): Promise<VerifyStepResult> {
  const dataDir = makeIsolatedDataDir();
  let child: ReturnType<typeof spawn> | null = null;
  let stderrLog = "";
  try {
    const seeded = runCli(dataDir, ["--allow-write", "create-group", "mobile-verify-group"]);
    if (seeded.rc !== 0) {
      return { name: "mobile-server", ok: false, error: `seed failed: ${seeded.stderr}` };
    }

    child = spawn(CLI_BIN, ["--data-dir", dataDir, "--allow-write", "serve", "--port", "0"], {
      cwd: ROOT,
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
    const groupVisible = Array.isArray(idxJson.groups) && idxJson.groups.some((g) => g.name === "mobile-verify-group");

    if (evidenceDir) {
      writeFileSync(join(evidenceDir, "server.stderr.log"), stderrLog, "utf8");
    }

    return {
      name: "mobile-server",
      ok: Boolean(token) && htmlOk && unauthBlocked && pingOk && idxRes.status === 200 && noStoreOk && groupVisible,
      details: {
        base,
        tokenPresent: Boolean(token),
        htmlOk,
        unauthStatus: unauthRes.status,
        pingStatus: pingRes.status,
        indexStatus: idxRes.status,
        noStoreOk,
        groupVisible,
      },
    };
  } finally {
    if (child && !child.killed) {
      child.kill();
    }
    await new Promise((r) => setTimeout(r, 300));
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function runPdfAssets(): VerifyStepResult {
  const doc = runDoctor();
  const res = spawnSync("mise", ["exec", "--", "cargo", "test", "-p", "lattice-core", "pdfium_opens_extracts_renders_and_crops_vector_pdf"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120_000,
  });
  const c = doc.checks ?? {};
  return {
    name: "pdf-assets",
    ok: Boolean(c["pdfiumDllExists"]) && Boolean(c["cmapsOk"]) && Boolean(c["wasmsOk"]) && res.status === 0,
    details: {
      cmapsCount: c["cmapsCount"],
      pdfiumTestRc: res.status,
      tail: `${res.stdout ?? ""}\n${res.stderr ?? ""}`.slice(-400),
    },
  };
}

async function main(): Promise<void> {
  const { mode, evidenceDir, noBuild } = parseArgs(process.argv.slice(2));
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
    results.push(runDoctor());
  }
  if (buildOk && (mode === "cli-library" || mode === "all")) {
    results.push(runCliLibrary());
  }
  if (buildOk && (mode === "mobile-server" || mode === "all")) {
    results.push(await runMobileServer(evidenceDir));
  }
  if (buildOk && (mode === "pdf-assets" || mode === "all")) {
    results.push(runPdfAssets());
  }
  const overallOk = results.every((r) => r.ok);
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
