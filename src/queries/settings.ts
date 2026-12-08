// Operational settings query keys and queryOptions (design-review §44 D2 & D4, slice 1d).
// DB-backed settings live under `settingsKeys.managed` (invalidated on sync-token reconcile), while
// expensive OS/CLI/PDF probes live under `settingsKeys.probe` so focus reconciliation never triggers them.
import { queryOptions } from "@tanstack/react-query";
import { api, mcp, mobile, r2 } from "../api.ts";
import { waitForDataSync } from "./gate.ts";

export const settingsKeys = {
  all: ["settings"] as const,
  managed: () => [...settingsKeys.all, "managed"] as const,
  probe: () => [...settingsKeys.all, "probe"] as const,

  // General operational settings (`DataChange::Settings`).
  general: () => [...settingsKeys.managed(), "general"] as const,
  app: () => [...settingsKeys.general(), "app"] as const,
  customInstructions: () => [...settingsKeys.general(), "customInstructions"] as const,
  autoRender: () => [...settingsKeys.general(), "autoRender"] as const,
  imageSettings: () => [...settingsKeys.general(), "imageSettings"] as const,
  networkSettings: () => [...settingsKeys.general(), "networkSettings"] as const,
  autoClassify: () => [...settingsKeys.general(), "autoClassify"] as const,
  autoSummarize: () => [...settingsKeys.general(), "autoSummarize"] as const,
  chatBudget: () => [...settingsKeys.general(), "chatBudget"] as const,
  taskbarBadge: () => [...settingsKeys.general(), "taskbarBadge"] as const,
  closeToTray: () => [...settingsKeys.general(), "closeToTray"] as const,
  autostart: () => [...settingsKeys.general(), "autostart"] as const,

  // LLM chain & health (`DataChange::LlmSettings`).
  llm: () => [...settingsKeys.managed(), "llm"] as const,
  llmHealth: () => [...settingsKeys.managed(), "llmHealth"] as const,

  // Translation settings & built-in prompt (`DataChange::TranslationSettings`).
  translationAll: () => [...settingsKeys.managed(), "translation"] as const,
  translateEngine: () => [...settingsKeys.translationAll(), "engine"] as const,
  translateKeepTerms: () => [...settingsKeys.translationAll(), "keepTerms"] as const,
  translateForm: () => [...settingsKeys.translationAll(), "form"] as const,
  autoTranslate: () => [...settingsKeys.translationAll(), "auto"] as const,
  autoTranslateOwnLanguage: () => [...settingsKeys.translationAll(), "ownLanguage"] as const,
  pageTranslateSkipSites: () => [...settingsKeys.translationAll(), "skipSites"] as const,
  translateParallel: () => [...settingsKeys.translationAll(), "parallel"] as const,
  translateInstructions: () => [...settingsKeys.translationAll(), "instructions"] as const,
  translationPrompt: () => [...settingsKeys.translationAll(), "prompt"] as const,

  // Subsystems with their own `DataChange` domains.
  r2: () => [...settingsKeys.managed(), "r2"] as const,
  mobile: () => [...settingsKeys.managed(), "mobile"] as const,
  mcp: () => [...settingsKeys.managed(), "mcp"] as const,

  // Slow OS/CLI/PDF probes (not under `managed`, so focus reconcile skips them).
  tailscale: () => [...settingsKeys.probe(), "tailscale"] as const,
  unusedTranslations: () => [...settingsKeys.probe(), "unusedTranslations"] as const,
  localClis: () => [...settingsKeys.probe(), "localClis"] as const,
};

const syncRead =
  <T>(fn: () => Promise<T>) =>
  async () => {
    await waitForDataSync();
    return fn();
  };

export const appSettingsQueryOptions = () => queryOptions({ queryKey: settingsKeys.app(), queryFn: syncRead(api.settings) });
export const customInstructionsQueryOptions = () => queryOptions({ queryKey: settingsKeys.customInstructions(), queryFn: syncRead(api.customInstructions) });
export const autoRenderQueryOptions = () => queryOptions({ queryKey: settingsKeys.autoRender(), queryFn: syncRead(api.autoRender) });
export const imageSettingsQueryOptions = () => queryOptions({ queryKey: settingsKeys.imageSettings(), queryFn: syncRead(api.imageSettings) });
export const networkSettingsQueryOptions = () => queryOptions({ queryKey: settingsKeys.networkSettings(), queryFn: syncRead(api.networkSettings) });
export const autoClassifyQueryOptions = () => queryOptions({ queryKey: settingsKeys.autoClassify(), queryFn: syncRead(api.autoClassify) });
export const autoSummarizeQueryOptions = () => queryOptions({ queryKey: settingsKeys.autoSummarize(), queryFn: syncRead(api.autoSummarize) });
export const chatBudgetQueryOptions = () => queryOptions({ queryKey: settingsKeys.chatBudget(), queryFn: syncRead(api.chatBudget) });
export const taskbarBadgeQueryOptions = () => queryOptions({ queryKey: settingsKeys.taskbarBadge(), queryFn: syncRead(api.taskbarBadge) });
export const closeToTrayQueryOptions = () => queryOptions({ queryKey: settingsKeys.closeToTray(), queryFn: syncRead(api.closeToTray) });
export const autostartQueryOptions = () => queryOptions({ queryKey: settingsKeys.autostart(), queryFn: syncRead(api.autostart) });

export const llmSettingsQueryOptions = () => queryOptions({ queryKey: settingsKeys.llm(), queryFn: syncRead(api.llmSettings) });
// Background job cooldowns and external OS/CLI/PDF probes mutate outside `data-changed`; always refresh on mount.
export const llmHealthQueryOptions = () => queryOptions({ queryKey: settingsKeys.llmHealth(), queryFn: syncRead(api.llmHealth), refetchOnMount: "always" });

export const translateEngineQueryOptions = () => queryOptions({ queryKey: settingsKeys.translateEngine(), queryFn: syncRead(api.translateEngine) });
export const translateKeepTermsQueryOptions = () => queryOptions({ queryKey: settingsKeys.translateKeepTerms(), queryFn: syncRead(api.translateKeepTerms) });
export const translateFormQueryOptions = () => queryOptions({ queryKey: settingsKeys.translateForm(), queryFn: syncRead(api.translateForm) });
export const autoTranslateQueryOptions = () => queryOptions({ queryKey: settingsKeys.autoTranslate(), queryFn: syncRead(api.autoTranslate) });
export const autoTranslateOwnLanguageQueryOptions = () =>
  queryOptions({ queryKey: settingsKeys.autoTranslateOwnLanguage(), queryFn: syncRead(api.autoTranslateOwnLanguage) });
export const pageTranslateSkipSitesQueryOptions = () =>
  queryOptions({ queryKey: settingsKeys.pageTranslateSkipSites(), queryFn: syncRead(api.pageTranslateSkipSites) });
export const translateParallelQueryOptions = () => queryOptions({ queryKey: settingsKeys.translateParallel(), queryFn: syncRead(api.translateParallel) });
export const translateInstructionsQueryOptions = () =>
  queryOptions({ queryKey: settingsKeys.translateInstructions(), queryFn: syncRead(api.translateInstructions) });
export const translationPromptQueryOptions = () => queryOptions({ queryKey: settingsKeys.translationPrompt(), queryFn: syncRead(api.translationPrompt) });

export const r2StatusQueryOptions = () => queryOptions({ queryKey: settingsKeys.r2(), queryFn: syncRead(r2.status), refetchOnMount: "always" });
export const mobileStatusQueryOptions = () => queryOptions({ queryKey: settingsKeys.mobile(), queryFn: syncRead(mobile.status), refetchOnMount: "always" });
export const mcpStatusQueryOptions = () => queryOptions({ queryKey: settingsKeys.mcp(), queryFn: syncRead(mcp.status), refetchOnMount: "always" });

export const tailscaleStatusQueryOptions = () =>
  queryOptions({ queryKey: settingsKeys.tailscale(), queryFn: syncRead(mobile.tailscale), refetchOnMount: "always" });
export const unusedTranslationsQueryOptions = () =>
  queryOptions({ queryKey: settingsKeys.unusedTranslations(), queryFn: syncRead(api.unusedTranslations), refetchOnMount: "always" });
export const localClisQueryOptions = () =>
  queryOptions({ queryKey: settingsKeys.localClis(), queryFn: syncRead(api.detectLocalClis), refetchOnMount: "always" });
