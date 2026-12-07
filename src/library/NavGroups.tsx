import { useState } from "react";
import type { GroupRow, WorkbenchRow } from "../api";
import { sameScope, type Scope } from "./library";
import { Menu, type MenuItem } from "../ui/Popover";
import { scopeRef } from "../lib/articleRef";
import { Icon } from "../ui/Icon";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { NameField } from "./NavFolders";
import { useT } from "../i18n";

/**
 * The drawer's Workbenches: the scratch desk, then each named desk as a scope; its ⋯ (or context) menu renames, describes,
 * copies or deletes it, ＋ makes another, 管理 opens the tab that lists them all.
 */
export function NavGroups({
  groups,
  scratch,
  scope,
  onScope,
  onCreate,
  onRename,
  onDelete,
  onManage,
  onMenu,
  onCopy,
  onDescribe,
}: {
  groups: GroupRow[];
  /** The scratch desk, which has no articles of its own: picked, the list shows its description and pad. */
  scratch?: WorkbenchRow;
  scope: Scope | null;
  onScope: (s: Scope) => void;
  onCreate: (name: string) => void;
  onRename: (id: number, name: string) => void;
  onDelete: (id: number) => void;
  onManage: () => void;
  /** Sets the items of the app's context menu, which opens on the group row's contextmenu event. */
  onMenu: (items: MenuItem[]) => void;
  onCopy: (text: string) => void;
  /** Opens the group's description on the Organize screen. */
  onDescribe: (id: number) => void;
}) {
  const t = useT();
  /** The group being named: `null` id for a new one. */
  const [naming, setNaming] = useState<{ id: number | null } | null>(null);
  const [deleting, setDeleting] = useState<GroupRow | null>(null);

  const nameField = (g: GroupRow | null) => {
    const commit = (name: string) => {
      setNaming(null);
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
      <NameField
        key={g?.id ?? "new"}
        name={g?.name}
        label={t("nav.groupName")}
        row={g ? `[data-group="${g.id}"]` : undefined}
        onCommit={commit}
        onCancel={() => setNaming(null)}
      />
    );
  };

  const menu = (g: GroupRow): MenuItem[] => [
    { label: t("nav.rename"), onSelect: () => setNaming({ id: g.id }) },
    { label: t("nav.editDescription"), onSelect: () => onDescribe(g.id) },
    { label: t("articleMenu.copyRef"), onSelect: () => onCopy(scopeRef("workbench", g.id)) },
    { label: t("common.delete"), danger: true, onSelect: () => setDeleting(g) },
  ];
  const scratchScope: Scope | null = scratch ? { kind: "group", id: scratch.id } : null;
  const scratchOn = !!scope && !!scratchScope && sameScope(scope, scratchScope);
  return (
    <>
      <div className="sec" id="drawer-desks">
        {t("drawer.workbenches")}
        <button className="link" onClick={onManage} aria-label={t("nav.manageGroups")} title={t("nav.manageGroups")}>
          {t("nav.manage")}
        </button>
        <button className="ib sm" onClick={() => setNaming({ id: null })} aria-label={t("nav.createGroup")} title={t("nav.createGroup")}>
          <Icon name="plus" size="sm" />
        </button>
      </div>
      {scratch && scratchScope && (
        <button
          className={`ni${scratchOn ? " on" : ""}`}
          onClick={() => onScope(scratchScope)}
          aria-current={scratchOn ? "page" : undefined}
          title={scratch.description ?? undefined}
        >
          <Icon name="note" />
          <span className="label">{t("drawer.scratch")}</span>
        </button>
      )}
      {groups.map((g) => {
        if (naming?.id === g.id) {
          return nameField(g);
        }
        const s: Scope = { kind: "group", id: g.id };
        const on = !!scope && sameScope(scope, s);
        return (
          <div className="ni-row desk" key={g.id}>
            <button
              className={`ni${on ? " on" : ""}`}
              onClick={() => onScope(s)}
              aria-current={on ? "page" : undefined}
              data-group={g.id}
              title={g.description ?? g.name}
              onContextMenu={() => onMenu(menu(g))}
            >
              <Icon name="folder" />
              <span className="label">{g.name}</span>
              <span className="n">{g.count.toLocaleString()}</span>
            </button>
            <Menu
              className="ib sm ni-more"
              label={t("drawer.deskMenu", { name: g.name })}
              trigger={<Icon name="more" size="sm" />}
              items={menu(g)}
              align="right"
            />
          </div>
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
