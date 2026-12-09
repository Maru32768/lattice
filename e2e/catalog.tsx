// Static component catalog for visual regression across all themes (design-review §44 slice 0).
import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/noto-sans-jp/wght.css";
import "@fontsource/shippori-mincho/400.css";
import "@fontsource/shippori-mincho/600.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "../src/theme.css";
import "../src/app/App.css";
import "../src/ui/manage.css";
import "../src/vocab/vocab.css";
import "../src/knowledge/knowledge.css";
import "../src/reader/sidePanel.css";
import "../src/reader/stickies.css";
import { Icon } from "../src/ui/Icon.tsx";
import { THEMES, setDocumentTheme, type Theme } from "../src/lib/theme.ts";

const rawTheme = new URLSearchParams(location.search).get("theme") ?? "paper";
const theme: Theme = (THEMES as readonly string[]).includes(rawTheme) ? (rawTheme as Theme) : "paper";
setDocumentTheme(theme);

const noop = () => {};

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 12,
        padding: 16,
        borderRadius: 8,
        border: "1px solid var(--line)",
        background: "var(--panel)",
      }}
    >
      <h2 style={{ margin: 0, fontSize: 12, fontWeight: 600, color: "var(--ink3)", letterSpacing: "0.04em" }}>{title}</h2>
      {children}
    </section>
  );
}

function Catalog() {
  return (
    <main
      data-catalog-ready="true"
      style={{
        maxWidth: 1120,
        margin: "0 auto",
        padding: 24,
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        gap: 16,
      }}
    >
      <Section title="Buttons & Toolbar">
        <div className="btn-row">
          <button type="button" className="btn" data-testid="cat-btn">
            既定ボタン
          </button>
          <button type="button" className="btn pri">
            主操作
          </button>
          <button type="button" className="btn sm">
            小
          </button>
          <button type="button" className="btn lg">
            大
          </button>
          <button type="button" className="btn ghost">
            幽霊
          </button>
          <button type="button" className="btn" aria-pressed="true">
            選択中
          </button>
          <button type="button" className="btn danger">
            削除
          </button>
          <button type="button" className="btn" disabled>
            無効
          </button>
        </div>
        <div className="btn-row">
          <button type="button" className="tb">
            <Icon name="star" />
            お気に入り
          </button>
          <button type="button" className="tb" aria-pressed="true" data-active="true">
            <Icon name="star" />
            登録済み
          </button>
          <button type="button" className="tb pri">
            保存
          </button>
          <button type="button" className="tb" disabled>
            無効
          </button>
          <span className="vsep" />
          <button type="button" className="ib" aria-label="検索">
            <Icon name="search" />
          </button>
          <button type="button" className="ib" aria-pressed="true" aria-label="サイドパネル">
            <Icon name="panel" />
          </button>
          <button type="button" className="ib" aria-label="進む" disabled>
            <Icon name="right" />
          </button>
          <button type="button" className="link">
            テキストリンク
          </button>
        </div>
      </Section>

      <Section title="Segmented, Switch, Chips & Keys">
        <div className="btn-row">
          <div className="seg" role="group" aria-label="表示切替">
            <button type="button" aria-pressed="true">
              Reader
            </button>
            <button type="button" aria-pressed="false">
              Page
            </button>
            <button type="button" disabled>
              無効
            </button>
          </div>
          <div className="seg sm" role="group" aria-label="翻訳切替">
            <button type="button">原文</button>
            <button type="button" aria-pressed="true">
              混在50%
            </button>
            <button type="button" className="step">
              +
            </button>
          </div>
          <div className="stg" style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
            <input type="checkbox" className="tg" checked onChange={noop} aria-label="有効トグル" />
            <input type="checkbox" className="tg" checked={false} onChange={noop} aria-label="無効トグル" />
            <input type="checkbox" className="tg" disabled aria-label="非活性トグル" />
          </div>
        </div>
        <div className="btn-row">
          <span className="chip">
            <span className="k">タグ</span>postgres
          </span>
          <span className="chip" data-active="true">
            <span className="k">状態</span>未読
            <button type="button" className="x" aria-label="解除">
              ×
            </button>
          </span>
          <span className="chip open">開いたチップ</span>
          <span className="chip dashed">+ 条件</span>
          <span className="chip mono">v0.5.0</span>
          <span className="tg">tag-pill</span>
        </div>
        <div className="hints">
          <span>
            <kbd className="kbd">Ctrl</kbd>
            <kbd className="kbd">P</kbd> パレット
          </span>
          <span>
            <kbd className="kbd">/</kbd> 検索
          </span>
          <span>
            <kbd className="kbd">j</kbd> / <kbd className="kbd">k</kbd> 移動
          </span>
        </div>
      </Section>

      <Section title="Inputs & Selects">
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          <input type="text" className="input" defaultValue="PostgreSQL MVCC" aria-label="標準入力" data-testid="cat-input" />
          <input type="text" className="input sm" placeholder="小さい入力欄" aria-label="小入力" />
          <input type="text" className="input mono" defaultValue="https://example.com/feed.xml" aria-label="等幅入力" />
          <select className="select" defaultValue="recent" aria-label="並び順" data-testid="cat-select">
            <option value="recent">新しい順</option>
            <option value="relevance">重要度順</option>
          </select>
        </div>
      </Section>

      <Section title="Badges, Notes & Progress">
        <div className="btn-row">
          <span className="bd run">処理中</span>
          <span className="bd warn">注意</span>
          <span className="bd err">失敗</span>
          <span className="muted">補助テキスト</span>
          <span className="error-text">エラー文言</span>
          <mark>ハイライト語句</mark>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="note info">情報ノート: 同期済みのキャッシュを表示しています。</div>
          <div className="note warn">警告ノート: 翻訳の途中結果を保持しています。</div>
          <div className="note err">失敗ノート: バックエンドへの保存に失敗しました。</div>
          <span className="prog" aria-label="進捗">
            <b style={{ width: "65%" }} />
          </span>
        </div>
      </Section>

      <Section title="Navigation, Menu & Popover">
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, alignItems: "start" }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="sec">
              ライブラリ
              <button type="button" className="link">
                管理
              </button>
            </div>
            <button type="button" className="ni" aria-current="page">
              <span className="sw" style={{ background: "var(--sw1)" }} />
              <span className="label">すべての記事</span>
              <span className="n">42</span>
            </button>
            <button type="button" className="ni">
              <span className="sw" style={{ background: "var(--sw3)" }} />
              <span className="label">届いたもの</span>
              <span className="n">7</span>
            </button>
            <button type="button" className="ni dim">
              <span className="sw" style={{ background: "var(--sw5)" }} />
              <span className="label">未分類</span>
              <span className="n">0</span>
            </button>
          </div>
          <div className="menu" role="menu" aria-label="サンプルメニュー">
            <div className="cap">記事の操作</div>
            <button type="button" role="menuitem">
              <Icon name="check" />
              既読にする
            </button>
            <button type="button" role="menuitem" disabled>
              <Icon name="star" />
              無効な項目
            </button>
            <div className="sep" />
            <button type="button" role="menuitem" className="danger">
              <Icon name="x" />
              削除
            </button>
          </div>
        </div>
      </Section>

      <Section title="Card, Table & Reading Surface">
        <div className="card">
          <table className="tbl">
            <thead>
              <tr>
                <th>項目</th>
                <th>状態</th>
                <th className="num">件数</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>PostgreSQL Internals</td>
                <td>
                  <span className="bd run">翻訳済</span>
                </td>
                <td className="num">128</td>
              </tr>
              <tr>
                <td>Distributed Systems</td>
                <td>
                  <span className="bd warn">待機中</span>
                </td>
                <td className="num">14</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div
          style={{
            padding: 12,
            borderRadius: 6,
            background: "var(--doc)",
            border: "1px solid var(--line)",
            color: "var(--prose-ink)",
            fontFamily: "var(--serif)",
            fontSize: 15,
            lineHeight: 1.7,
          }}
        >
          <span className="vw" data-stage="learning">
            quorum
          </span>{" "}
          read ensures linearizability with{" "}
          <code style={{ background: "var(--code-bg)", color: "var(--code-ink)", padding: "1px 4px", borderRadius: 3 }}>PRAGMA data_version</code>.
          <div style={{ marginTop: 4, color: "var(--prose-dim)", fontSize: 13 }}>補足訳: 定足数読み取りにより線形化可能性を保つ。</div>
        </div>
      </Section>

      <Section title="List Rows">
        <div className="list" style={{ border: "1px solid var(--line)", borderRadius: 6, overflow: "hidden" }}>
          <button type="button" className="row sel">
            <span className="dot" aria-hidden="true" />
            <span className="t">PostgreSQL MVCC and Snapshot Isolation Internals</span>
            <span className="meta">
              <span className="with-ico">
                <span className="favicon letter">P</span>
                <span>postgres.org</span>
              </span>
              <span className="imp s5">★5</span>
              <span className="fav">
                <Icon name="star" size="sm" />
              </span>
              <span>04/12</span>
              <span className="tags">#postgres #storage</span>
            </span>
          </button>
          <button type="button" className="row cur">
            <span className="dot" aria-hidden="true" />
            <span className="t">Designing Reliable Multi-Window Desktop Apps</span>
            <span className="meta">
              <span className="with-ico">
                <span className="favicon letter">L</span>
                <span>lattice.dev</span>
              </span>
              <span className="imp">★4</span>
              <span>04/11</span>
            </span>
          </button>
          <button type="button" className="row read">
            <span className="t">Zero-downtime Schema Migrations in Practice</span>
            <span className="meta">
              <span className="with-ico">
                <span className="favicon letter">N</span>
                <span>netflixtechblog.com</span>
              </span>
              <span>04/10</span>
              <span className="tags">#db</span>
            </span>
          </button>
        </div>
      </Section>

      <Section title="Tab Strip & Drawer">
        <div style={{ border: "1px solid var(--line)", borderRadius: 6, overflow: "hidden" }}>
          <div className="tabs">
            <div className="tab-list" role="tablist">
              <div className="tab" role="tab" aria-selected="true">
                <span className="favicon letter">P</span>
                <span className="tab-t">PostgreSQL MVCC</span>
                <span className="tab-tr">50%</span>
                <button type="button" className="x" aria-label="閉じる">
                  <Icon name="x" size="sm" />
                </button>
              </div>
              <div className="tab" role="tab" aria-selected="false">
                <span className="favicon letter">D</span>
                <span className="tab-t">Distributed Consensus</span>
                <button type="button" className="x" aria-label="閉じる">
                  <Icon name="x" size="sm" />
                </button>
              </div>
            </div>
            <span className="grow" />
            <button type="button" className="ib" aria-label="新しいタブ">
              <Icon name="plus" size="sm" />
            </button>
          </div>
          <div className="drawer" style={{ width: "100%", borderRight: 0, height: 180 }}>
            <div className="drawer-top">
              <div className="drawer-q">
                <Icon name="search" size="sm" />
                <input type="text" className="input" defaultValue="mvcc" aria-label="ドロワー検索" />
              </div>
              <button type="button" className="ib" aria-pressed="true" aria-label="固定">
                <Icon name="pin" size="sm" />
              </button>
            </div>
            <div className="nav">
              <div className="sec">ライブラリ</div>
              <button type="button" className="ni" aria-current="page">
                <span className="label">すべての記事</span>
                <span className="n">42</span>
              </button>
              <button type="button" className="ni">
                <span className="label">未読</span>
                <span className="n">9</span>
              </button>
            </div>
          </div>
        </div>
      </Section>

      <Section title="Reader Body">
        <div style={{ background: "var(--doc)", border: "1px solid var(--line)", borderRadius: 6, overflow: "hidden" }}>
          <article className="reader" style={{ padding: "20px 24px 24px", maxWidth: "none" }}>
            <div className="art-meta">
              <span className="src">postgres.org</span>
              <span>2026-04-12</span>
              <span>8 min</span>
            </div>
            <h1 className="prose art-title" style={{ fontSize: 22, margin: "8px 0 10px" }}>
              Snapshot Isolation Without Blocking Readers
            </h1>
            <div className="art-chips" style={{ marginBottom: 12 }}>
              <span className="chip">
                <span className="k">タグ</span>postgres
              </span>
              <span className="chip">
                <span className="k">グループ</span>DB設計
              </span>
            </div>
            <div className="prose blocks">
              <div className="blk p">
                Readers inspect tuple visibility against a{" "}
                <span className="vw" data-stage="learning">
                  snapshot
                </span>{" "}
                using <code>TransactionId</code> bounds rather than acquiring shared locks.
              </div>
              <div className="blk p bi">
                <div>Each transaction observes a consistent view of committed state.</div>
                <div className="bi-tr">各トランザクションはコミット済み状態の一貫したビューを観測する。</div>
              </div>
            </div>
          </article>
        </div>
      </Section>

      <Section title="Sticky Cards & Dialog">
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <article className="sticky">
            <div className="sticky-h">
              <span className="sticky-kind">質問</span>
              <button type="button" className="ib fold" aria-label="折りたたむ">
                <Icon name="down" size="sm" />
              </button>
            </div>
            <blockquote className="sticky-quote">Readers inspect tuple visibility against a snapshot</blockquote>
            <p className="sticky-q">なぜ読み取りは共有ロックを取らないのか?</p>
            <div className="answer">行のバージョンにxmin/xmaxを持たせることで、読み取りと書き込みが互いに待たずに済むためです。</div>
            <div className="sticky-acts">
              <button type="button" className="btn sm">
                チャットで続ける
              </button>
            </div>
          </article>
          <article className="sticky" data-folded="">
            <div className="sticky-h">
              <span className="sticky-kind">メモ</span>
              <span className="sticky-quote">VACUUMとの関係をあとで確認する</span>
              <button type="button" className="ib fold" aria-label="開く">
                <Icon name="right" size="sm" />
              </button>
            </div>
          </article>
          <div className="dlg" role="dialog" aria-label="削除の確認" style={{ width: "100%", marginTop: 0 }}>
            <h2>2件の記事を削除しますか?</h2>
            <div className="dlg-body">
              <p>関連するメモと付箋も削除されます。</p>
              <ul className="delete-list">
                <li>PostgreSQL MVCC and Snapshot Isolation Internals</li>
                <li>Zero-downtime Schema Migrations in Practice</li>
              </ul>
            </div>
            <div className="dlg-acts">
              <button type="button" className="btn">
                キャンセル
              </button>
              <button type="button" className="btn danger">
                削除する
              </button>
            </div>
          </div>
        </div>
      </Section>
    </main>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Catalog />
  </React.StrictMode>,
);
