import type { ReactNode } from "react";
import type { PlainKey, T } from "../i18n";

// Kept apart from SettingsView so the palette can list the sections without loading the settings chunk.

/** The five sections of the settings tab (design-review §43). */
export type SettingsSection = "general" | "ai" | "collect" | "keyboard" | "data";

/** The settings within the sections, each a block of its section's page that the palette can jump to. */
export type SettingsBlock =
  | "provider"
  | "profile"
  | "render"
  | "feedFilter"
  | "images"
  | "translation"
  | "instructions"
  | "browser"
  | "classify"
  | "relevance"
  | "language"
  | "shortcuts"
  | "vim"
  | "taskbar"
  | "update"
  | "backup"
  | "r2"
  | "mobile"
  | "mcp"
  | "export"
  | "storage";

/** In display order. */
export const SECTIONS = {
  general: "settingsView.sectionGeneral",
  ai: "settingsView.sectionAi",
  collect: "settingsView.sectionCollect",
  keyboard: "settingsView.sectionKeyboard",
  data: "settingsView.sectionData",
} as const satisfies Record<SettingsSection, PlainKey>;

/** In display order; `lead` is a key, or rendered (text with markup). */
export const BLOCKS: { id: SettingsBlock; section: SettingsSection; title: PlainKey; lead?: PlainKey | ((t: T) => ReactNode) }[] = [
  { id: "language", section: "general", title: "language.title" },
  { id: "taskbar", section: "general", title: "settingsView.taskbar" },
  { id: "update", section: "general", title: "settingsView.update", lead: "settingsView.updateLead" },
  { id: "provider", section: "ai", title: "settingsView.provider", lead: "settingsView.providerLead" },
  { id: "profile", section: "ai", title: "instructionSettings.profile", lead: "settingsView.profileLead" },
  { id: "translation", section: "ai", title: "settingsView.translation", lead: "settingsView.translationLead" },
  { id: "instructions", section: "ai", title: "settingsView.instructions", lead: "settingsView.instructionsLead" },
  { id: "render", section: "collect", title: "settingsView.render" },
  { id: "images", section: "collect", title: "settingsView.images" },
  { id: "feedFilter", section: "collect", title: "settingsView.feedFilter", lead: "settingsView.feedFilterLead" },
  { id: "classify", section: "collect", title: "settingsView.classify" },
  { id: "relevance", section: "collect", title: "settingsView.relevance", lead: "settingsView.relevanceLead" },
  { id: "browser", section: "collect", title: "settingsView.browser", lead: "settingsView.browserLead" },
  { id: "shortcuts", section: "keyboard", title: "settingsView.shortcuts", lead: "settingsView.shortcutsLead" },
  { id: "vim", section: "keyboard", title: "settingsView.vim" },
  { id: "backup", section: "data", title: "settingsView.backup", lead: "settingsView.backupLead" },
  { id: "r2", section: "data", title: "settingsView.r2", lead: (t) => t.rich("settingsView.r2Lead", { code: <code>infra/r2</code> }) },
  { id: "export", section: "data", title: "settingsView.export" },
  { id: "mobile", section: "data", title: "settingsView.mobile", lead: "settingsView.mobileLead" },
  { id: "mcp", section: "data", title: "settingsView.mcp", lead: "settingsView.mcpLead" },
  { id: "storage", section: "data", title: "settingsView.storage" },
];
