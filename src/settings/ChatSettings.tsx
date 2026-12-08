import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SetRow } from "../ui/SetRow";
import { api, type ChatBudget } from "../api";
import { SEND_KEYS, setSendKey, useSendKey, type SendKey } from "../chat/sendKey";
import { chatBudgetQueryOptions, settingsKeys } from "../queries/settings";
import { useCommitMutation } from "../queries/provider";
import { useT, type PlainKey } from "../i18n";

// Sizes mirror `chat::Budget::limits` (context characters per question).
const BUDGETS: { id: ChatBudget; label: PlainKey }[] = [
  { id: "small", label: "chatSettings.small" },
  { id: "standard", label: "chatSettings.standard" },
  { id: "large", label: "chatSettings.large" },
];

const SEND_LABELS: Record<SendKey, PlainKey> = {
  ctrlEnter: "chatSettings.sendCtrlEnter",
  enter: "chatSettings.sendEnter",
  enterOneLine: "chatSettings.sendEnterOneLine",
};

export function ChatSettings() {
  const t = useT();
  const queryClient = useQueryClient();
  const commitMutation = useCommitMutation();
  const sendKey = useSendKey();
  const budgetQuery = useQuery(chatBudgetQueryOptions());
  const [pending, setPending] = useState<ChatBudget | null>(null);
  const budget = pending ?? budgetQuery.data ?? "standard";
  const loaded = budgetQuery.data !== undefined;
  const loadError = budgetQuery.error != null ? String(budgetQuery.error) : null;
  const [error, setError] = useState<string | null>(null);

  async function save(b: ChatBudget) {
    setPending(b);
    setError(null);
    try {
      await commitMutation(api.setChatBudget(b));
      queryClient.setQueryData(settingsKeys.chatBudget(), b);
    } catch (e) {
      setError(String(e));
    }
    setPending((cur) => (cur === b ? null : cur));
  }

  const shownError = error ?? loadError;
  return (
    <div className="grp">
      <SetRow title={t("chatSettings.budget")} htmlFor="chat-budget" desc={t("chatSettings.budgetDesc")}>
        <select id="chat-budget" className="select" value={budget} disabled={!loaded} onChange={(e) => void save(e.target.value as ChatBudget)}>
          {BUDGETS.map((b) => (
            <option key={b.id} value={b.id}>
              {t(b.label)}
            </option>
          ))}
        </select>
      </SetRow>
      <SetRow title={t("chatSettings.sendKey")} htmlFor="chat-send-key" desc={t("chatSettings.sendKeyDesc")}>
        <select id="chat-send-key" className="select" value={sendKey} onChange={(e) => setSendKey(e.target.value as SendKey)}>
          {SEND_KEYS.map((k) => (
            <option key={k} value={k}>
              {t(SEND_LABELS[k])}
            </option>
          ))}
        </select>
      </SetRow>
      {shownError && (
        <p className="msg error-text" role="alert">
          {t.msg(shownError)}
        </p>
      )}
    </div>
  );
}
