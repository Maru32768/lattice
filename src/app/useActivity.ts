import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, type Progress } from "../api";
import { fireAndForget } from "../lib/fireAndForget";
import { listenBroadcast } from "../queries/events";
import { attachUnreadBadgeSubscription } from "./unreadBadge";

export { attachUnreadBadgeSubscription };

const POLL_MS = 10_000;

const failedJobs = () => api.jobOverview().then((o) => o.counts.filter((c) => c.state === "failed").reduce((n, c) => n + c.count, 0));

/**
 * The sidebar's badge: failed jobs, polled; the jobs are read again soon after an article changes.
 * Only the main window draws them (`enabled`): pop-outs would poll the same store for nothing.
 */
export function useActivity(enabled: boolean) {
  const [jobFailures, setJobFailures] = useState(0);
  const loadJobs = () => fireAndForget(failedJobs().then(setJobFailures));

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const loadJobs = () => fireAndForget(failedJobs().then(setJobFailures));
    loadJobs();
    const poll = window.setInterval(loadJobs, POLL_MS);
    let jobTimer = 0;
    const sub = listenBroadcast("data-changed", () => {
      clearTimeout(jobTimer);
      jobTimer = window.setTimeout(loadJobs, 1000);
    });
    return () => {
      clearInterval(poll);
      clearTimeout(jobTimer);
      void sub.then((f) => f());
    };
  }, [enabled]);

  return { jobFailures, loadJobs };
}

/**
 * Articles being translated or waiting to be, by id, for the list's labels. Read again soon after an
 * article changes (a translate job reports each saved batch), and polled for jobs queued meanwhile.
 */
export function useTranslations(enabled: boolean) {
  const [progress, setProgress] = useState<Map<number, Progress>>(new Map());
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const load = () => fireAndForget(api.translationStatus().then((ps) => setProgress(new Map(ps.map((p) => [p.article_id, p])))));
    load();
    const poll = window.setInterval(load, POLL_MS);
    let timer = 0;
    const sub = listenBroadcast("data-changed", (env) => {
      if (env.changes.some((c) => c.kind === "article" || c.kind === "articles" || c.kind === "articles_deleted")) {
        clearTimeout(timer);
        timer = window.setTimeout(load, 500);
      }
    });
    return () => {
      clearInterval(poll);
      clearTimeout(timer);
      void sub.then((f) => f());
    };
  }, [enabled]);
  return progress;
}

/** The taskbar badge follows the unread count via QueryCache subscription; reading through a list changes it in bursts. */
export function useUnreadBadge(enabled: boolean) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!enabled) {
      return;
    }
    return attachUnreadBadgeSubscription(queryClient, (u) => fireAndForget(api.setUnreadBadge(u)));
  }, [queryClient, enabled]);
}
