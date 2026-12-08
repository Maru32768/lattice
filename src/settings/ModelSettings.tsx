import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { api, type ChainEntry, type Effort, type KeySource, type LlmSettings, type ProviderHealth, type ProviderKind } from "../api";
import { llmHealthQueryOptions, llmSettingsQueryOptions, settingsKeys } from "../queries/settings";
import { useCommitMutation } from "../queries/provider";
import { SetRow } from "../ui/SetRow";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { ProviderHealthNotice } from "./ProviderHealth";
import { CUSTOM, EFFORTS, PROVIDERS, type EntryChoice, presets, toChoice, toEntry } from "./providers";
import { useT, type T } from "../i18n";
import { useDirty } from "../lib/dirty";

const KEYS = { openai: ["OpenAI", "OPENAI_API_KEY"], gemini: ["Gemini", "GEMINI_API_KEY"], anthropic: ["Anthropic", "ANTHROPIC_API_KEY"] } as const;
const EMPTY_HEALTH: ProviderHealth[] = [];

function withApiKeySource(prev: LlmSettings, kind: keyof typeof KEYS, source: KeySource): LlmSettings {
  if (kind === "openai") {
    return { ...prev, openai_key: source };
  }
  if (kind === "gemini") {
    return { ...prev, gemini_key: source };
  }
  return { ...prev, anthropic_key: source };
}

interface Slot extends Omit<EntryChoice, "kind"> {
  /** Stable key for drag and drop. */
  id: number;
  kind: ProviderKind | "";
}

const emptySlot = (id: number): Slot => ({ id, kind: "", model: "", custom: false, effort: "" });
const EMPTY_SLOTS: Slot[] = [emptySlot(0), emptySlot(1), emptySlot(2)];

function toSlots(chain: ChainEntry[]): Slot[] {
  return [0, 1, 2].map((id) => {
    const entry = chain[id];
    return entry ? { id, ...toChoice(entry) } : emptySlot(id);
  });
}

const dndText = (t: T) => ({
  screenReaderInstructions: { draggable: t("modelSettings.dndHelp") },
  announcements: {
    onDragStart: () => t("modelSettings.pickedUp"),
    onDragOver: () => "",
    onDragEnd: ({ over }: { over: { id: unknown } | null }) => (over ? t("modelSettings.dropped") : t("modelSettings.moveCancelled")),
    onDragCancel: () => t("modelSettings.moveCancelled"),
  },
});

/** One fallback-chain row; the ⋮⋮ handle drags it (pointer or keyboard). Empty rows stay put. */
function ChainRow({ slot, children }: { slot: Slot; children: React.ReactNode }) {
  const t = useT();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: slot.id, disabled: !slot.kind });
  return (
    <div ref={setNodeRef} className={`chain${isDragging ? " dragging" : ""}`} style={{ transform: CSS.Translate.toString(transform), transition }}>
      {slot.kind ? (
        <button ref={setActivatorNodeRef} className="grip" aria-label={t("modelSettings.drag")} title={t("modelSettings.drag")} {...attributes} {...listeners}>
          ⋮⋮
        </button>
      ) : (
        <span />
      )}
      {children}
    </div>
  );
}

function keyLabel(source: KeySource, env: string, t: T) {
  return source === "stored" ? t("modelSettings.keyStored") : source === "env" ? t("modelSettings.keyFromEnv", { env }) : t("modelSettings.keyNone");
}

function KeyPill({ kind, llm }: { kind: ProviderKind; llm: LlmSettings | null }) {
  const t = useT();
  if (kind === "claude_cli" || kind === "codex_cli") {
    return (
      <span className="pill cli">
        <i />
        {t("modelSettings.cliLogin")}
      </span>
    );
  }
  const source = llm?.[`${kind}_key`] ?? null;
  return (
    <span className={`pill${source ? "" : " off"}`}>
      <i />
      {t("modelSettings.keyPill", { source: source === "stored" ? "DB" : source === "env" ? t("modelSettings.envVar") : t("common.notSet") })}
    </span>
  );
}

export function ModelSettings() {
  const t = useT();
  const queryClient = useQueryClient();
  const commitMutation = useCommitMutation();
  const llmQuery = useQuery(llmSettingsQueryOptions());
  const healthQuery = useQuery(llmHealthQueryOptions());
  const llm = llmQuery.data ?? null;
  const health = healthQuery.data ?? EMPTY_HEALTH;
  const loadError = llmQuery.error != null ? String(llmQuery.error) : null;
  const serverSlots = useMemo(() => (llm ? toSlots(llm.chain) : EMPTY_SLOTS), [llm]);
  const [draftSlots, setDraftSlots] = useState<Slot[] | null>(null);
  const slots = draftSlots ?? serverSlots;
  const sensors = useSensors(useSensor(PointerSensor), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const [keys, setKeys] = useState({ openai: "", gemini: "", anthropic: "" });
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deletingKey, setDeletingKey] = useState<keyof typeof KEYS | null>(null);

  function update(i: number, patch: Partial<Slot>) {
    setDraftSlots((prev) => (prev ?? serverSlots).map((s, j) => (j === i ? { ...s, ...patch } : s)));
  }

  const remove = (i: number) =>
    setDraftSlots((prev) => {
      const base = prev ?? serverSlots;
      const nextId = Math.max(...base.map((s) => s.id), 0) + 1;
      return [...base.filter((_, j) => j !== i), emptySlot(nextId)];
    });

  function drop({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id) {
      return;
    }
    setDraftSlots((prev) => {
      const base = prev ?? serverSlots;
      const moved = arrayMove(
        base,
        base.findIndex((s) => s.id === active.id),
        base.findIndex((s) => s.id === over.id),
      );
      // Filled rows first: the first row has no "なし" option.
      return [...moved.filter((s) => s.kind), ...moved.filter((s) => !s.kind)];
    });
  }

  async function run(action: () => Promise<unknown>, done: string) {
    setError(null);
    try {
      await action();
      setStatus(done);
    } catch (e) {
      setError(String(e));
    }
  }

  const chain: ChainEntry[] = slots.flatMap((s) => (s.kind ? [toEntry({ ...s, kind: s.kind })] : []));
  const chainChanged =
    llm != null &&
    (chain.length !== llm.chain.length ||
      chain.some(
        (c, i) => c.kind !== llm.chain[i]!.kind || (c.model ?? null) !== (llm.chain[i]!.model ?? null) || (c.effort ?? null) !== (llm.chain[i]!.effort ?? null),
      ));
  useDirty(chainChanged || Object.values(keys).some((v) => v.trim() !== ""));

  const shownError = error ?? loadError;
  return (
    <>
      <section className="card" aria-label="Fallback chain">
        <div className="chain-head">
          Fallback chain<span>{t("modelSettings.chainHint")}</span>
        </div>
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={drop} accessibility={dndText(t)}>
          <SortableContext items={slots.map((s) => s.id)} strategy={verticalListSortingStrategy}>
            {slots.map((s, i) => (
              <ChainRow key={s.id} slot={s}>
                <span className="k">{i + 1}</span>
                <select
                  className="select"
                  value={s.kind}
                  disabled={!llm}
                  onChange={(e) => update(i, { kind: e.target.value as ProviderKind | "", model: "", custom: false, effort: "" })}
                  aria-label={t("modelSettings.provider", { x: i + 1 })}
                >
                  {i > 0 && <option value="">{t("common.none")}</option>}
                  {PROVIDERS.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </select>
                <span className="model">
                  {s.kind && (
                    <select
                      className="select"
                      value={s.custom ? CUSTOM : s.model}
                      onChange={(e) => update(i, e.target.value === CUSTOM ? { custom: true } : { model: e.target.value, custom: false })}
                      aria-label={t("modelSettings.model", { x: i + 1 })}
                    >
                      {presets(t)[s.kind].map((p) => (
                        <option key={p.value} value={p.value}>
                          {p.label}
                        </option>
                      ))}
                      <option value={CUSTOM}>{t("modelSettings.other")}</option>
                    </select>
                  )}
                  {s.kind && s.custom && (
                    <input
                      className="input sm mono"
                      value={s.model}
                      onChange={(e) => update(i, { model: e.target.value })}
                      placeholder={t("modelSettings.modelId")}
                      aria-label={t("modelSettings.modelIdLabel", { x: i + 1 })}
                      spellCheck={false}
                    />
                  )}
                  {s.kind && (
                    <select
                      className="select effort"
                      value={s.effort}
                      onChange={(e) => update(i, { effort: e.target.value as Effort | "" })}
                      aria-label={t("modelSettings.effort", { x: i + 1 })}
                      title={t("modelSettings.effortHint")}
                    >
                      <option value="">effort: {t(EFFORTS[s.kind].label)}</option>
                      {EFFORTS[s.kind].values.map((v) => (
                        <option key={v} value={v}>
                          effort: {v}
                        </option>
                      ))}
                    </select>
                  )}
                </span>
                <span className="kp">{s.kind && <KeyPill kind={s.kind} llm={llm} />}</span>
                <span>
                  {s.kind && (
                    <button
                      className="btn ghost"
                      onClick={() => remove(i)}
                      disabled={chain.length <= 1}
                      aria-label={t("modelSettings.removeStep", { x: i + 1 })}
                    >
                      {t("common.delete")}
                    </button>
                  )}
                </span>
              </ChainRow>
            ))}
          </SortableContext>
        </DndContext>
      </section>
      <ProviderHealthNotice health={health} />
      <div className="btn-row">
        <button
          className="btn pri"
          disabled={!llm}
          onClick={() => {
            const sent = draftSlots;
            const savedChain = chain;
            void run(async () => {
              await commitMutation(api.setLlmChain(savedChain));
              queryClient.setQueryData<LlmSettings>(settingsKeys.llm(), (prev) => (prev ? { ...prev, chain: savedChain, configured: true } : prev));
              setDraftSlots((cur) => (cur === sent ? null : cur));
            }, t("modelSettings.saved"));
          }}
        >
          {t("common.save")}
        </button>
        <span className="muted">{t("modelSettings.chainNote")}</span>
      </div>

      <section aria-labelledby="api-keys">
        <h2 id="api-keys">{t("modelSettings.apiKeys")}</h2>
        <p className="sec-d">
          {t.rich("modelSettings.apiKeysDesc", {
            code: <code>OPENAI_API_KEY</code>,
            code2: <code>GEMINI_API_KEY</code>,
            code3: <code>ANTHROPIC_API_KEY</code>,
          })}
        </p>
        <div className="grp">
          {(["openai", "gemini", "anthropic"] as const).map((kind) => {
            const source = llm?.[`${kind}_key`] ?? null;
            const [label, env] = KEYS[kind];
            return (
              <SetRow key={kind} title={label} desc={keyLabel(source, env, t)}>
                <input
                  className="input sm"
                  type="password"
                  value={keys[kind]}
                  onChange={(e) => setKeys((k) => ({ ...k, [kind]: e.target.value }))}
                  placeholder={source === "stored" ? t("modelSettings.replaceKey") : t("modelSettings.apiKey", { label })}
                  aria-label={t("modelSettings.apiKey", { label })}
                  autoComplete="off"
                />
                <button
                  className="btn"
                  disabled={!keys[kind].trim()}
                  onClick={() => {
                    const sentKey = keys[kind];
                    void run(
                      async () => {
                        await commitMutation(api.setApiKey(kind, sentKey));
                        queryClient.setQueryData<LlmSettings>(settingsKeys.llm(), (prev) => (prev ? withApiKeySource(prev, kind, "stored") : prev));
                        setKeys((k) => (k[kind] === sentKey ? { ...k, [kind]: "" } : k));
                      },
                      t("modelSettings.keySaved", { label }),
                    );
                  }}
                >
                  {t("common.save")}
                </button>
                <button
                  className="btn ghost"
                  disabled={source !== "stored"}
                  onClick={() => setDeletingKey(kind)}
                  aria-label={t("modelSettings.deleteKey", { label })}
                >
                  {t("common.delete")}
                </button>
              </SetRow>
            );
          })}
        </div>
      </section>

      <section aria-labelledby="untrusted">
        <h2 id="untrusted">{t("modelSettings.untrusted")}</h2>
        <div className="grp">
          <SetRow title={t("modelSettings.untrustedTitle")} desc={t("modelSettings.untrustedDesc")}>
            <span className="muted">{t("modelSettings.alwaysOn")}</span>
          </SetRow>
        </div>
      </section>
      {status && (
        <p role="status" className="msg">
          {status}
        </p>
      )}
      {shownError && (
        <p role="alert" className="msg error-text">
          {t.msg(shownError)}
        </p>
      )}
      {deletingKey && (
        <ConfirmDialog
          title={t("modelSettings.confirmDeleteKey", { label: KEYS[deletingKey][0] })}
          confirm={t("common.delete")}
          onConfirm={() => {
            const kind = deletingKey;
            setDeletingKey(null);
            void run(
              async () => {
                await commitMutation(api.setApiKey(kind, null));
                queryClient.setQueryData<LlmSettings>(settingsKeys.llm(), (prev) => (prev ? withApiKeySource(prev, kind, null) : prev));
              },
              t("modelSettings.keyDeleted", { label: KEYS[kind][0] }),
            );
          }}
          onCancel={() => setDeletingKey(null)}
        >
          <p>{t("modelSettings.deleteKeyDesc")}</p>
        </ConfirmDialog>
      )}
    </>
  );
}
