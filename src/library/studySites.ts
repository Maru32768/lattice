import type { StudySiteProfile, StudySiteRow } from "../api";

export const NEW_SITE_PROFILE: StudySiteProfile = { passthrough_keys: false, default_translate: "inherit", skip_translate: false, requires_login: false };

/** The backend's `normalize_prefix`: http folded into https (unless on its own port), no query or fragment, one `/` at the end. */
export function sitePrefixOf(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) {
    return null;
  }
  const scheme = u.protocol === "http:" && !u.port ? "https:" : u.protocol;
  return `${scheme}//${u.host}${u.pathname.replace(/\/+$/, "")}/`;
}

/** The study site whose prefix covers `url`, the longest when several do (the backend's `match_url`). */
export function studySiteOf(sites: readonly StudySiteRow[], url: string): StudySiteRow | null {
  const key = sitePrefixOf(url);
  let best: StudySiteRow | null = null;
  for (const s of sites) {
    if (key?.startsWith(s.url_prefix) && (!best || s.url_prefix.length > best.url_prefix.length)) {
      best = s;
    }
  }
  return best;
}

// shortcut: pages are told apart by their path, so `?page=2` is the page `?page=1` is; key the query too if a study site pages by it.
export const samePage = (a: string | null | undefined, b: string | null | undefined) => a != null && b != null && sitePrefixOf(a) === sitePrefixOf(b);

/** Where "続きから" opens: the page the user set, else the site's top. */
export const resumeOf = (s: StudySiteRow) => s.resume_url ?? s.url_prefix;

/** What registering the page's site proposes: its whole host, named after it. */
export function siteToRegister(url: string): { name: string; prefix: string } | null {
  const prefix = sitePrefixOf(url);
  if (!prefix) {
    return null;
  }
  const u = new URL(prefix);
  return { name: u.host, prefix: `${u.protocol}//${u.host}/` };
}
