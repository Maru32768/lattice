import { useState } from "react";
import type { GroupRow } from "../api";
import { sameScope, type Scope } from "./library";
import type { MenuItem } from "../ui/Popover";
import { scopeRef } from "../lib/articleRef";
import { Icon } from "../ui/Icon";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { useT } from "../i18n";

/** The sidebar's グループ section: each group is a scope; its context menu renames, copies or deletes it, 管理 opens the screen that lists them all. */
export function NavGroups({
  groups,
  scope,
  onScope,
  onCreate,
  onRename,
  onDelete,
  onManage,
  onMenu,
  onCopy,
}: {
  groups: GroupRow[];
  scope: Scope | null;
  onScope: (s: Scope) => void;
  onCreate: (name: string) => void;
  onRename: (id: number, name: string) => void;
  onDelete: (id: number) => void;
  onManage: () => void;
  /** Sets the items of the app's context menu, which opens on the group row's contextmenu event. */
  onMenu: (items: MenuItem[]) => void;
  onCopy: (text: string) => void;
}) {
  const t = useT();
  /** The group being named: `null` id for a new one. */
  const [naming, setNaming] = useState<{ id: number | null } | null>(null);
  const [deleting, setDeleting] = useState<GroupRow | null>(null);

  const nameField = (g: GroupRow | null) => {
    const commit = (value: string) => {
      setNaming(null);
      const name = value.trim();
      if (!name || name === g?.name) {
        return;
      }
      if (g) {
        onRename(g.id, name);
      } else {
        onCreate(name);
      }
    };
    return (
      <form
        key={g?.id ?? "new"}
        className="ni-edit"
        onSubmit={(e) => {
          e.preventDefault();
          commit(new FormData(e.currentTarget).get("name") as string);
        }}
      >
        <input
          name="name"
          className="input sm"
          defaultValue={g?.name}
          autoFocus
          aria-label={t("nav.groupName")}
          placeholder={t("nav.groupName")}
          onBlur={() => setNaming(null)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setNaming(null);
            }
          }}
        />
      </form>
    );
  };

  return (
    <>
      <div className="sec">
        {t("nav.groups")}
        <button className="link" onClick={onManage} aria-label={t("nav.manageGroups")} title={t("nav.manageGroups")}>
          {t("nav.manage")}
        </button>
      </div>
      {groups.map((g) => {
        if (naming?.id === g.id) {
          return nameField(g);
        }
        const s: Scope = { kind: "group", id: g.id };
        const on = !!scope && sameScope(scope, s);
        return (
          <button
            key={g.id}
            className={`ni${on ? " on" : ""}`}
            onClick={() => onScope(s)}
            aria-current={on ? "page" : undefined}
            data-group={g.id}
            onContextMenu={() =>
              onMenu([
                { label: t("nav.rename"), onSelect: () => setNaming({ id: g.id }) },
                { label: t("articleMenu.copyRef"), onSelect: () => onCopy(scopeRef("group", g.id)) },
                { label: t("common.delete"), danger: true, onSelect: () => setDeleting(g) },
              ])
            }
          >
            <Icon name="folder" />
            <span className="label">{g.name}</span>
            <span className="n">{g.count.toLocaleString()}</span>
          </button>
        );
      })}
      {naming?.id === null && nameField(null)}
      {groups.length === 0 && !naming && (
        <button className="ni dim" onClick={() => setNaming({ id: null })}>
          <Icon name="plus" />
          <span className="label">{t("nav.createGroup")}</span>
        </button>
      )}
      {deleting && (
        <ConfirmDialog
          title={t("nav.deleteGroup", { name: deleting.name })}
          confirm={t("common.delete")}
          onConfirm={() => {
            onDelete(deleting.id);
            setDeleting(null);
          }}
          onCancel={() => setDeleting(null)}
        >
          <p>{t("nav.deleteGroupDesc")}</p>
        </ConfirmDialog>
      )}
    </>
  );
}
