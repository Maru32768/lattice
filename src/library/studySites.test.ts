import { test } from "node:test";
import assert from "node:assert/strict";
import type { StudySiteRow } from "../api.ts";
import { samePage, sitePrefixOf, siteToRegister, studySiteOf } from "./studySites.ts";

const site = (id: number, url_prefix: string): StudySiteRow => ({
  id,
  name: `s${id}`,
  url_prefix,
  resume_url: null,
  last_visited_url: null,
  last_visited_at: null,
  profile: { passthrough_keys: false, default_translate: "inherit", skip_translate: false, requires_login: false },
  created_at: "",
  updated_at: "",
  pages: 0,
});

test("prefixes are keyed as the backend keys them", () => {
  assert.equal(sitePrefixOf("HTTP://Kernel-Internals.org/book"), "https://kernel-internals.org/book/");
  assert.equal(sitePrefixOf("https://a.dev/book///?x=1#top"), "https://a.dev/book/");
  assert.equal(sitePrefixOf("http://localhost:8080/x/"), "http://localhost:8080/x/");
  assert.equal(sitePrefixOf("ftp://a.dev/"), null);
  assert.equal(sitePrefixOf("not a url"), null);
});

test("the longest prefix wins and siblings do not match", () => {
  const sites = [site(1, "https://a.dev/"), site(2, "https://a.dev/book/")];
  assert.equal(studySiteOf(sites, "http://a.dev/book/ch1?x=1")?.id, 2);
  assert.equal(studySiteOf(sites, "https://a.dev/book")?.id, 2);
  assert.equal(studySiteOf(sites, "https://a.dev/bookshelf")?.id, 1);
  assert.equal(studySiteOf(sites, "https://b.dev/book/"), null);
  assert.equal(studySiteOf(sites, "about:blank"), null);
});

test("a page is the same page with another fragment, and registering proposes its host", () => {
  assert.ok(samePage("https://a.dev/book/ch1#x", "http://a.dev/book/ch1/"));
  assert.ok(!samePage("https://a.dev/book/ch1", "https://a.dev/book/ch2"));
  assert.ok(!samePage(null, "https://a.dev/"));
  assert.deepEqual(siteToRegister("https://Docs.a.dev:8443/x/y?q"), { name: "docs.a.dev:8443", prefix: "https://docs.a.dev:8443/" });
  assert.equal(siteToRegister("about:blank"), null);
});
