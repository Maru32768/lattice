import { test } from "node:test";
import assert from "node:assert/strict";
import { MutationObserver } from "@tanstack/react-query";
import { fireAndForget } from "../lib/fireAndForget.ts";
import { createQueryClient } from "./client.ts";
import { routeMutationError } from "./errors.ts";

test("routeMutationError sends default and banner errors to the banner, and suppresses inline and silent errors", () => {
  const seen: unknown[] = [];
  const report = (e: unknown) => seen.push(e);

  routeMutationError("default-err", undefined, report);
  routeMutationError("banner-err", "banner", report);
  routeMutationError("inline-err", "inline", report);
  routeMutationError("silent-err", "silent", report);

  assert.deepEqual(seen, ["default-err", "banner-err"]);
});

test("createQueryClient MutationCache routes uncaught mutation failures through the 3-way error policy", async () => {
  const seen: unknown[] = [];
  const qc = createQueryClient({ onMutationError: (e) => seen.push(e) });

  const runMutation = async (errorDisplay?: "banner" | "inline" | "silent", message = "boom") => {
    const observer = new MutationObserver(qc, {
      mutationFn: () => Promise.reject(new Error(message)),
      meta: errorDisplay ? { errorDisplay } : undefined,
    });
    const unsub = observer.subscribe(() => {});
    try {
      await observer.mutate(undefined);
    } catch {
      // Expected rejection.
    } finally {
      unsub();
    }
  };

  await runMutation(undefined, "err-default");
  await runMutation("banner", "err-banner");
  await runMutation("inline", "err-inline");
  await runMutation("silent", "err-silent");

  assert.deepEqual(
    seen.map((e) => (e instanceof Error ? e.message : String(e))),
    ["err-default", "err-banner"],
  );
});

test("fireAndForget swallows async rejections and synchronous throws without unhandledRejection", async () => {
  let unhandled = 0;
  const onUnhandled = () => {
    unhandled += 1;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    fireAndForget(Promise.reject(new Error("async-fail")));
    fireAndForget(() => Promise.reject(new Error("fn-async-fail")));
    fireAndForget(() => {
      throw new Error("sync-fail");
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
