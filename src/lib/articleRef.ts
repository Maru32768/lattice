/** What the user copies for an agent or `lattice-cli`, which `get` reads back (`crates/lattice-core/src/article_ref.rs`). */
export function articleRef(id: number, blocks?: [number, number]): string {
  if (!blocks) {
    return `lattice:article/${id}`;
  }
  const [from, to] = blocks;
  return `lattice:article/${id}#b${from}${from === to ? "" : `-b${to}`}`;
}

/** A workbench, feed, folder or study site as the scope of an agent's search, list or ask (`scope_ref` in `crates/lattice-core/src/article_ref.rs`). */
export function scopeRef(kind: "workbench" | "feed" | "folder" | "site", id: number): string {
  return `lattice:${kind}/${id}`;
}
