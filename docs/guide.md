**English** | [日本語](guide.ja.md)

# Lattice user guide

This guide explains Lattice's features and how to use them, one feature at a time. The [README](../README.md) covers installation and an overview.

Names in **bold** are the buttons and menus you see when the display language is English. **Settings › Translation** means the **Translation** section of the **Settings** screen.

- [Getting started](#getting-started)
- [Collect articles](#collect-articles)
- [Read an article](#read-an-article)
- [Tabs, panes and windows](#tabs-panes-and-windows)
- [Organize your library](#organize-your-library)
- [Search and ask](#search-and-ask)
- [Learn from what you read](#learn-from-what-you-read)
- [Background jobs](#background-jobs)
- [Settings](#settings)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [CLI and MCP](#cli-and-mcp)
- [Data and backups](#data-and-backups)
- [Privacy and safety](#privacy-and-safety)
- [Troubleshooting](#troubleshooting)

## Getting started

### The screen

The main window has these areas, from left to right.

| Area | What it holds |
|---|---|
| Icon rail (the left edge) | The list drawer's toggle, a ＋ (**Add articles**), **Inbox**, **Library**, **Study Sites** and **Workbenches**, **Chat** and **Knowledge**, and at the bottom **Jobs** and **Settings** |
| List drawer | Choose a list on its upper level and see that list's articles on its lower level. The search box is at its top |
| Document area | Articles, web pages and the app's own views, such as chat and settings, open here in tabs. You can split it into several panes |

The title bar at the top has back and forward buttons (‹ ›) for the places you visited in the app, and a box that opens the command palette (**Search, commands, URLs**, `Ctrl+P`).

- Drag the border between the list drawer and the document area to resize the drawer. Double-click the border to restore its default width. The width is kept for the next start.
- Open and close the list drawer with the button at the top of the rail or `Ctrl+Shift+B`. Unpin it with the pin at its top, and it stays closed until you open it, then opens over the document area. Opening an article, `Esc` or a click outside the drawer closes it again. Each window keeps its own pin setting.
- On the drawer's lower level, the ← in its header, `h` or the mouse's back button goes up a level. On the upper level, choose a list with `j` and `k`, and open it with `l`.
- **Manage feeds**, **Jobs**, **Bulk import**, **Knowledge** and **Settings** open as tabs in the document area.

When the library is empty, the document area shows **Add your first article**. From there you can paste a URL, subscribe to a feed, run a bulk import or import Markdown.

- **Try a sample** on the same screen shows a short English technical article with its translation built in. Switch it between **Original**, **Mixed**, **Bilingual** and **Translated**, move the **Mixed** slider and turn **Smart Mix** on or off. No AI provider is needed.
- While no AI provider has been chosen and the `claude` or `codex` command is installed, the screen offers it: **Use Claude CLI for AI** (or **Use Codex CLI for AI**) sets it up in one click with its default model. Lattice only looks for the program on `PATH` and runs nothing.

Once the library has articles, the ＋ on the rail (**Add articles**) leads to the same actions, plus importing a PDF or an EPUB.

### Set up an AI provider

Translation, summaries, classification, importance, one-question checks, exercise hints, word meanings, the LLM feed filter, chat and stickies send text to an AI provider. To use them, set up at least one provider in **Settings › AI providers**. Saving, reading and full-text search work without one.

These providers are supported:

| Provider | What you need |
|---|---|
| Claude CLI | The `claude` command, installed and signed in |
| Codex CLI | The `codex` command, installed and signed in |
| OpenAI API | An API key |
| Gemini API | An API key |
| Anthropic API | An API key |

**Steps.** You can list up to three providers as steps. Lattice normally uses the first step. When a call fails (for example, because a usage limit was reached), it repeats the same work with the next step. A step that failed is skipped for the next 5 minutes. When a rate limit would make the Codex CLI wait for up to a minute, Lattice moves on to the next step without waiting, and returns to the Codex CLI once the limit is over. When a step fails while another answers, **Settings › AI providers** and **Jobs** show which step failed and why, for example a CLI that is not installed. Drag the steps to reorder them. With the keyboard, press `Space` to pick a step up, move it with the arrow keys, and press `Space` again to drop it.

**Model and effort.** Each step has a provider, a model and an effort. Effort sets how long the model thinks. Raising it can improve quality, but it is slower and costs more. For translating many articles, a fast model with low effort works well. To use a model that is not in the list, choose **Custom model ID** and enter its ID. If you choose an effort the model does not support, that step's calls fail and Lattice moves on to the next step.

**API keys.** For an API provider, enter its key under **API keys**. Keys are stored in Lattice's database and never shown again after you save them. They are not included in backups or exports. When no key is saved, Lattice reads the `OPENAI_API_KEY`, `GEMINI_API_KEY` and `ANTHROPIC_API_KEY` environment variables.

[What goes to AI providers](#what-goes-to-ai-providers) lists what each feature sends.

### Write About you

Write your job, interests and the knowledge you can take for granted in **Settings › About you**, and the AI tailors its output to it. It holds up to 2,000 characters. These features use it:

- Chat answers
- Article [importance](#importance) (articles are not rated while **About you** is empty)
- The LLM feed filter

## Collect articles

For each article, Lattice saves its text, its images and the HTML it was extracted from. You can still read a saved article after the original page changes or disappears. In Lattice, the set of articles you have saved is called the library.

Each way in this chapter can start from the ＋ on the rail (**Add articles**).

### Save a URL

1. Press `Ctrl+P` to open the command palette.
2. Paste the URL.
3. Choose **Save to library (import)**, or press `Ctrl+Enter`.

The page is fetched in the background.

With a URL pasted, the palette also offers:

- **Open in Page**: opens the page in the built-in browser without saving it.
- **Find and add its feed**: looks for the site's feed and subscribes to it.
- **Open in Reader**: opens the saved article when you have already saved the URL.
- When the list shows a group, an item that saves the URL into that group.

Lattice decides whether a URL is already saved after removing tracking parameters such as `utm_source`. A URL that differs only in those parameters opens the existing article instead of saving a new one. Saving the URL of an article whose fetch failed fetches it again.

### Save the page you are browsing

To save the page you are viewing in the Page view (the built-in browser), click **Save for offline** in the toolbar. Lattice saves the page as the browser shows it, so pages built with JavaScript and pages that need a login come in complete. Once saved, the toolbar shows **Saved**, and the Reader, tags, genres and favorites become available. While a workbench is open in the list drawer, the saved page also goes into it.

### Import files

Open **Bulk import** from the ＋ at the top of the navigation (**Add articles**). The screen has three tabs: **URL list**, **Markdown** and **PDF/EPUB**. Choose a group in the **Group** field above the tabs to put the imported articles in it.

**URL list.** Reads any text that contains URLs: a plain list of URLs, bookmarks exported from a browser (HTML), CSV, JSON, or an export from another read-later service. Paste the text or choose a file (you can also drag and drop or paste the file), then click **Import**. Fetching runs in the background, and the screen reports how many URLs were new, already saved or invalid. Pages that fail to fetch do not stop the rest of the import.

**Markdown.** Turns one Markdown file, or pasted text, into one article. Besides choosing the file, you can drag and drop or paste it.

- The title is the first level-1 heading (`# `). Without one, Lattice uses the file name or the first line.
- Images with a web URL such as `https://` are downloaded and saved. Images with a relative path are read from the file's folder, only with **Choose a file…**. When you drag and drop or paste, they show their alt text.
- HTML tags are not imported.
- There is no original web page, so the Page view is not available.

**PDF.** Turns a PDF, such as a paper or book, into one article. Lattice uses a local layout model (`PP-DocLayoutV3`, downloaded automatically on first use) to read the text and graphics. It rebuilds the reading order for two-column layouts and vertical Japanese, along with headings, lists, code, tables, figure and table captions, and references. Both embedded images and vector diagrams drawn as lines and shapes appear in the Reader as cropped images before their captions, keeping diagram labels out of the prose and translation. Lattice saves them the same way as a web page's images (**Save images**). Tables with or without borders appear as tables in the Reader. A PDF without text data (a scan made only of images) cannot be imported. Besides choosing the file, you can drag and drop or paste it. Choose or drop several PDFs to import them together in file-name order. Numbers in file names sort as numbers, so 2 comes before 10. A single PDF opens as an article. With several, the import screen stays open and shows how many PDFs were imported and which files could not be imported.

A PDF URL such as arXiv's `…/pdf/…` can be saved like any other URL, without this tab. PDFs in feeds are imported too.

**EPUB.** Turns an EPUB book into one article, with its chapters in reading order. Lattice keeps the headings, lists, tables and footnotes, and takes the title, author and language from the book. It saves the images from the book itself, the same way as a web page's images (**Save images**). An EPUB protected by DRM cannot be imported. Choose, drop or paste EPUBs as you do PDFs. EPUBs mixed with PDFs are imported together in file-name order.

### Subscribe to feeds

When you subscribe to an RSS or Atom feed, Lattice imports its new articles automatically. Open the feed manager with **Manage** next to **Source** in the list drawer, or with **Manage feeds** in the palette.

#### Subscribe

Enter a site or article URL and click **Find**. Lattice looks for a feed:

1. If the URL is a feed itself, it becomes the candidate.
2. Otherwise, Lattice looks for links to feeds in the page.
3. If there are none, it tries common places such as `/feed` and `/rss.xml`.

Pick a candidate and click **Add and import the latest 20**.

If you already know the feed URLs, paste them one per line to subscribe to all of them without searching for links.

#### When feeds are checked

Lattice checks every feed for new entries when it starts and every 30 minutes after that. A newly added feed imports its latest 20 entries; after that, only new entries are imported. **Refresh all** checks all feeds now.

In the feed manager, each feed's row shows its status, last update, unread count and article count. **View articles →** opens the list of that feed's articles.

Removing a feed keeps the articles it imported. They move to **Added by hand** in the navigation.

In the navigation, right-click a feed to rename it, copy it for an agent, mark all its articles as read or delete it. If you leave the name blank, the feed goes back to its own title.

#### Folders

A folder groups feeds. It helps when one site has many feeds, such as a service with an RSS feed for every channel. A feed can be in only one folder, and folders cannot contain folders.

- **Create.** Enter a name in the **Folders** field of the feed manager and click **Create**. You can rename, reorder and delete folders there too.
- **Put a feed in a folder.** Choose the folder in the feed's row. To move several feeds at once, check them and click **Move to folder…**.
- **File a feed as you add it.** Before adding it, choose the folder in the folder menu next to the input (it starts at **No folder**). This menu appears only when at least one folder exists.
- **In the navigation.** A folder is a row you can expand and collapse, and its number is the total unread count of its feeds. Clicking a folder lists the articles of all its feeds. Right-click it to rename it, copy it for an agent or delete it. Deleting a folder keeps its feeds.

#### Feed order

Feeds keep the order you give them, within each folder and among the feeds outside any folder. The navigation, the feed manager, the palette, the scope menus, OPML export and the CLI all use this order.

In the navigation, reorder by dragging:

- Drop a feed on another feed to put it there. That feed can be in another folder.
- Drop a feed on a folder's row to put it at the end of that folder, even when the folder is collapsed.
- To take a feed out of its folder, drop it between feeds that are outside any folder. When every feed is in a folder, a **Drop here to take it out of its folder** area appears at the bottom while you drag.
- Drag a folder's row to change the order of folders. Its feeds move with it.

Only dragging changes the order. A short click still opens the feed or folder.

With the keyboard, focus a feed or folder row and press `Alt+↑` or `Alt+↓` to move it one place. A feed moved past the start or end of its folder enters the neighboring folder, which opens if it was collapsed.

In the feed manager, drag the ⋮⋮ handle on a row of the feed table or the **Folders** list. Dropping a feed on a feed in another folder moves it there. With the keyboard, focus ⋮⋮, press `Space` to pick the row up, move it with the arrow keys, and press `Space` again to drop it.

The feed manager lists feeds by folder in the same order.

#### Name and icon

**Edit** in a feed's row lets you change its **Display name** and **Icon**. The icon can be a PNG, JPEG, GIF, WebP, SVG or ICO image of up to 1 MB. Besides choosing the image, you can drag it onto the editor or paste it. Without one, the site's icon is shown. **Revert** restores the feed's own name, and **Use the site's icon** restores the site's icon.

#### Import filters

Filters decide which new entries from a feed get imported. You can set them in two places:

- The global filter, in **Settings › Import filters**, applies to every feed.
- A feed's own filter is in **Edit** in its row.

An entry is imported only when it passes both. A filter can combine these conditions:

- **Rules.** Match a keyword or regular expression against **Title**, **URL**, **Author**, **Category**, **Domain** or **Language**. Case is ignored. There are rules that skip entries and rules that import only matching entries. An entry that matches any skip rule is not imported. When there is at least one import-only rule, only entries that match one of them are imported.
- **Shortest text.** Skips entries whose text is shorter than this many characters. It applies only to feeds that include the article text.
- **LLM judgment.** With **Let the LLM judge what passes the rules** on, the AI provider judges the entries that passed the rules. Lattice sends the entry's title, URL and excerpt, **About you**, and **What to import**. When you choose **Lowest importance**, entries are imported when the AI's 1–5 score is at least that value. If the AI call fails, the entry is imported so that nothing is lost, and the feed shows why the call failed.

Entries a filter skipped are kept under **Rejected entries**, with the reason.

- **Import** imports one entry.
- **Remove this rule** deletes the rule that skipped it.
- Changing the rules does not import earlier rejections by itself. To judge them with the current rules, click **Judge rejected entries again**.

#### OPML

Use OPML to move feeds between Lattice and other feed readers.

- **Import OPML** subscribes to the feeds in an OPML file. An outline element that contains feeds becomes a folder. You can also drag the file onto the screen or paste it.
- **Export OPML** writes the feed list, with its folders, to the `exports` folder.

### Pages that don't extract well

Some pages have almost no text in the HTML that is first downloaded and show their text only after JavaScript runs. When such a page is saved, its text is empty or under 300 characters, and the article list shows **Extraction failed** or **Little text**.

**Render automatically.** With **Render JS pages automatically** on in **Settings › Import & JS rendering**, Lattice opens the page in a hidden browser, renders it and imports the text again. This takes up to about 20 seconds per article. Lattice tries the same when a site refuses the fetch with an error that a browser might get past, such as 403 or 429. The rendered result replaces the article only when it has more text than before. The hidden browser is muted, so even a page that autoplays video makes no sound.

**Import again by hand.** **Render and import again** in the article's ⋯ menu does the same on demand. In the Page view, **Import again from the page as shown** is also available. It imports from the page as it is on screen, so content you see after logging in is included.

**Use the feed's text.** Some sites refuse requests that don't come from a browser. When the site's feed includes the article text, Lattice builds the article from the feed and says so in the Reader. **Retry** in the Reader fetches the original page again.

## Read an article

### Reader and Page view

A saved article can be read in two views. Switch with **Reader** and **Page** at the left end of the toolbar, or press `g v`.

- The **Reader** shows the text extracted from the page, with headings, lists, code, tables and saved images. It never loads anything from the web to show it.
- The **Page view** shows the original web page in the built-in browser. Translation and saving words work as in the Reader. A page makes sound only after you click it or press a key in it. But another page on the same site that the page then takes you to in the same tab, such as through a link, can make sound right away. On some sites, such as GitHub and MDN, a page can make sound as soon as it opens. So can a page that another page on the same site sends you to while it loads.

An article opens where you last read it, in either view, also after Lattice starts again. Switching between the Reader and the Page view keeps the paragraph you were reading. A search result or a chat citation still opens at its passage. The Page view finds the place by the paragraph's text, so it works on a page that has the same paragraph as the Reader.

Imported Markdown and EPUBs have no original web page, so they have no Page view. The Page view of a PDF shows the saved original. This works offline, for a PDF imported from a file and for one saved from a URL. Here you can check the original layout and equations. **Mixed** and **Translated** draw the translation over the original's paragraphs, except on pages set in vertical Japanese. Formulas are not sent to the AI provider: they go into the translation as the paper sets them. Zoom with `Ctrl`+wheel. `Ctrl`+`+` zooms in and `Ctrl`+`0` zooms back. The ☰ at the top left opens the contents. When a PDF has no bookmarks, Lattice builds them from its headings. **Page layout** at the top left (below the ☰ when there are contents) chooses how the pages are shown: **Scroll**, **One page**, **Two pages**, **Two pages, first page alone**, **Two pages, right to left** or **Two pages, right to left, first page alone**. Except in **Scroll**, each page or spread fits the height of the Page view and appears alone on the screen. `←`, `→`, `Space`, similar keys and the wheel turn one page or spread at a time. Zooming in switches to **Scroll**. The right-to-left spreads lay their pages out from the right, and `←` turns forward. Clicking a link inside the PDF goes to its place, and the back button returns. With **Mixed** or **Translated** on, **Translate this page** at the top right of a page translates only that page, including a paragraph that runs on to another page. When the page is done, pointing at it shows **Translate this page again**. If that fails, the old translation stays saved, and the same button shows it again.

**The toolbar.** Both views have the same buttons at the right end of the toolbar: **Favorite**, **Mark as read**, **Ask**, **Side panel**, focus mode and the ⋯ menu. **Text and theme** (Aa) on the Reader toolbar sets the color theme (System, Paper, White, Sepia or Dark), the typeface, text size, line spacing and text width. The ⋯ menu has:

- **Re-extract**: rebuilds the article from the saved HTML, PDF, EPUB or Markdown without going online. Use it after a Lattice update improves text extraction.
- The import-again actions (see [Pages that don't extract well](#pages-that-dont-extract-well))
- **Auto-classify**, **Translate again**, **Turn automatic translation off**, **Summarize**, **Copy URL**, **Copy for agent** and **Remove from library…**

**The built-in browser.** The Page view's toolbar has back, forward, reload and **Home (search engine)**. Click the URL to edit it, press `Enter` to open it, or `Esc` to stop editing. Text that is not a URL is searched with the search engine chosen in **Settings › Browser**. Your logins to sites are kept after you quit Lattice.

### Original, translated, mixed or bilingual

The switch right of **Reader** and **Page** chooses the language of the text.

- **Original**: the text as written.
- **Translated**: the translation.
- **Mixed**: only some sentences are translated. The percentage next to it is the share shown in the app's display language (English): the original's share in an English article, the translation's in a Japanese one. Press `-` to lower it by 10% and `=` to raise it by 10%.
- **Bilingual** (Reader only): each translated paragraph beside its original. When the text is too narrow for two columns, for example beside the side panel or the stickies, each translation goes under its original.

The article's language sets the direction: Japanese articles are translated into English, and articles in any other language into Japanese. Switching the app's display language does not change this.

**Mixed** picks the translated sentences the same way in the Reader and the Page view: within each paragraph, so that the two languages alternate. The choice follows the article's (page's) address and text, so the same article always mixes the same sentences. A paragraph of one sentence (a heading, say) is shown whole in whichever language its sentence gets.

**Smart Mix** (on by default, next to the **Mixed** slider) translates the hardest sentences first and keeps sentences with words you are learning in English. It decides on your PC without asking the AI, so the same article still mixes the same way.

The Reader and the Page view remember their choice of **Original**, **Mixed**, **Bilingual** or **Translated** separately, but share the **Mixed** percentage: changing it in one changes it in the other. A choice applies to every article (every page, in the Page view) until you change it. When Lattice starts, the Reader is at **Mixed** 70% and the Page view at **Original**.

### Switch one paragraph

Rest the pointer on a translated sentence and a bubble shows it in the other language. Click the bubble to switch only that sentence. In the Reader, the small mark at the paragraph's edge switches the whole paragraph to the other language. With the keyboard, focus the paragraph and press `Enter`.

### Translate an article

The Reader's toolbar shows how far translation has gone (for example, **Translated 12/40**). In the article list, an article being translated or waiting for it is labeled **Translating 12/40** or **Waiting to translate**, whether or not it is open. The label goes away once it is translated.

- **Starting automatically.** With **Translate when I switch the view** on (the default), switching to **Mixed** or **Translated** starts translating an article that is not translated yet.
- **Turning it off for one article.** **Turn automatic translation off** in the ⋯ menu stops what is queued or running for that article. After that, importing, switching the view and scrolling in the Page view start no translation for it. **Translate** and the other commands still work, and a PDF is translated page by page in its Page view. **Turn automatic translation back on** undoes it. For a new Markdown file, PDF or EPUB, check **Don't translate automatically** on the import screen. Lattice keeps your choice for the next import.
- **The article on screen goes first.** Translation and the summary of the articles you are looking at (the front tab of each pane) start right away, even while jobs for other articles are queued or running.
- **Starting by hand.** Click **Translate**. On a partly translated article, **Translate the rest** translates the remaining paragraphs. Hold the pointer over the button to see which language it translates into.
- **Translating again.** **Translate again** drops this article's translations and translates it again with the current provider and settings. It is in the ⋯ menu once any paragraph is translated, and also in the toolbar once all of them are. Articles with more than 50 translated paragraphs ask you to confirm. It is unavailable while this article's translation is running.
- **When it fails.** The toolbar shows **Failed**, the time of the next automatic retry and a **Retry** button, and a note above the text gives the error. Paragraphs that were already translated are kept, so a retry sends only the rest.

**Shared translations.** Translations are stored per paragraph text. A paragraph translated in the Page view is translated in the Reader too, and the other way around. Other articles and pages that contain the same paragraph use that translation as well. So **Translate again** also renews the translation in other articles and pages that share the paragraph.

**Translating in the Page view.** Choosing **Mixed** or **Translated** in the Page view translates the page as you read it. Paragraphs already written in the target language are not sent to the AI provider. While it works, the page's tab shows **Translating** and how many paragraphs are done (for example, **Translating 3/10**), also for a tab in the background. Translations of pages not in your library are stored too, so delete the [unused translations](#unused-translations) when you no longer need them.

**Translation settings.** **Settings › Translation** has these options. Each applies to translation in both the Reader and the Page view.

| Setting | What it does |
|---|---|
| **Translation engine** | Chooses what to use for translation. **AI providers** (the default) uses the models in **Settings › AI providers**, and **Local translation server** uses PLaMo 3 Translate on a server you run yourself. See "Translating with a local translation server" below. |
| **Translation server URL** | Shown when **Local translation server** is chosen. The server's URL, `http://127.0.0.1:8077` by default. |
| **Translate when I switch the view** | Starts translating when you switch to **Mixed** or **Translated**. On by default. |
| **Translate saved articles automatically** | Starts translating each article as soon as it is saved. Off by default, because with **AI providers** as the engine, it uses the AI provider for every saved article. Articles written in the display language are skipped (with English as the display language, English and other non-Japanese articles), and so are articles with **Turn automatic translation off** chosen. |
| **Also translate articles in the display language** | With **Translate saved articles automatically** on, articles written in the display language are translated into the other language too (with English as the display language, English articles into Japanese). Off by default. |
| **Parallel requests** | How many translation requests to the AI provider run at the same time (1–8, default 3). Long articles are translated in batches (up to 12 paragraphs each) in parallel, and short articles several at a time, so **Jobs** shows up to this many running. The article on screen is translated right away, outside this number. With a higher number, translation finishes sooner but reaches usage and API rate limits sooner. With Claude CLI and Codex CLI, more processes also run at once. The local translation server gets at most 3 requests at a time, whatever this number is. |
| **Keep technical terms in English** | Keeps terms such as MVCC or write skew in English when translating into Japanese. When translating into English, uses the established English terms. On by default. |
| **Japanese style** | The style of translations into Japanese: **Plain (da, de aru)** or **Polite (desu, masu)**. The default, **Not set**, leaves the style to the translation engine. This setting applies to translations from the local translation server too, but not to translations into English. |
| **Extra instructions** | Instructions added to the end of the translation prompt, such as which terms to use. Up to 2,000 characters. **Show the built-in prompt (English to Japanese)** shows the prompt that they are added to. |
| **Sites not to translate** | Pages listed here stay in the original even when the Page view is set to Mixed or Translated. Write one per line; `*` matches any text. A host name alone also covers its subdomains (e.g. `www.google.*`). A line with a `/` is matched against the whole URL; `https://` may be written or left out (e.g. `https://example.com/docs/*`). As in `.gitignore`, a line starting with `!` is an exception: the pages it matches are translated. When several lines match, the last one wins. For example, `x.com/*` followed by `!x.com/*/status/*` translates only the posts on X. By default, the list holds the major search engines such as Google, Bing and DuckDuckGo. |

Lattice stores translations separately for each combination of **Keep technical terms in English**, **Japanese style** and **Extra instructions**. After you change these settings, translate an article again to read it with the new ones. If you change the settings back, the earlier translations show again.

**Translating with a local translation server.** PLaMo 3 Translate (Preferred Networks) is a model made only for translation. You can run it on your own PC and translate with it. Translation then uses no AI provider, so it costs no credits, and the text to translate goes only to that server.

1. Start an OpenAI-compatible server (such as llama-server, LM Studio or Ollama) with PLaMo 3 Translate loaded. With llama.cpp's `llama-server`, for example, run `llama-server -m plamo-3-translate-2b-Q4_K_M.gguf -c 16384 -np 3 -kvu --port 8077 --no-prefill-assistant` (the model card's command, with `-np 3 -kvu` so that 3 requests at a time share the context). Lattice sizes each request to fit a server like this one, which has a context of 16,384 tokens shared by 3 requests at a time.
2. In **Settings › Translation**, set **Translation engine** to **Local translation server**.
3. If the server is not at the default URL, change **Translation server URL** and press **Save**. A trailing `/v1` may be written or left out. Once Lattice connects, it shows the name of the loaded model. You can check again at any time with **Check connection**.

While **Local translation server** is chosen, **Keep technical terms in English** and **Extra instructions** are not used, because PLaMo 3 Translate translates technical terms too and takes no extra instructions. Lattice stores translations from the local translation server as if they were made with **Keep technical terms in English** off, no extra instructions and the current **Japanese style**. So an article that the AI provider translated with other settings counts as not translated yet and is translated again. The AI provider's translations are kept, and setting **Translation engine** back to **AI providers** shows them again.

When the server is not running (or is still loading the model), translation fails and does not fall back to the AI provider. An article's translation fails with an error saying the server cannot be reached, and is retried later like any failed job. Once the server is running, **Retry** in the Reader translates the article right away. In the Page view, paragraphs not yet translated stay in the original.

### Summaries

In the Reader, the summary appears at the start of the article, under the title, as **TL;DR**. It shows only its first line; click it to read all of it. If there is no summary yet, click **Side panel** on the toolbar and then **Summarize** on its **Summary & outline** tab, and the AI summarizes the article.

- In an open summary, the numbers after a sentence or key point refer to the passages it comes from. Click a number to go to its passage in the Reader. The side panel's **Summary & outline** opens too, so you can read the summary and the passage side by side.
- A number in the summary that the article does not contain gets a wavy underline and is listed below the summary. A number rounded from one in the article, or converted to another unit, is underlined and listed too.
- For an article over 100,000 characters, Lattice sends the start and the end to the AI and leaves out the middle.
- **Extra instructions for summaries** in **Settings › Summaries & chat** adds instructions for summaries only.
- **Summarize automatically** in **Settings › Summaries & chat** writes a summary for each newly saved article, for **All articles** or only for those rated at or above an importance, such as **Importance 4 or higher** (the summary then waits for the rating, so it needs **About you** and **Rate newly saved articles**). It is **Off** by default, because each summary is an LLM call.
- If the article's text or the summary settings change after a summary is made, or an app update changes how summaries are made, the summary says so. To update it, click **Regenerate** in the open summary, or **Regenerate the summary** in the ⋯ menu. Summaries are never regenerated on their own.

The side panel's **Summary & outline** shows the summary and an outline made from the article's headings. Click a heading in the outline to go to it (the outline is in the Reader only). Press `g y` to open or close **Summary & outline**.

### See search matches in an article

When you open an article from search results, the Reader shows a counter such as **Match 1 / 5**. The ↑ and ↓ buttons next to it move between the matches.

### Focus mode

`Ctrl+A z` or the focus mode button shows only the focused pane. The navigation, the article list, the chat and the other panes hide. Press it again to bring them back. A navigation or list you had collapsed stays collapsed. Moving to another pane, splitting, closing, swapping or resizing panes, filtering, searching and opening the chat also end focus mode. With the article list hidden, `Shift+J` and `Shift+K` still move to the next and previous article.

`F11` shows the window over the whole screen, without its title bar and the taskbar. `Ctrl+P` still opens the palette. Press `F11` again to go back.

### Back and forward

Lattice keeps a history of the places you visit in the app: the screen, the settings section, the list and the focused tab's document. Move through it with ‹ › in the title bar, `Alt+←` and `Alt+→`, or the mouse's back and forward buttons. The history keeps the last 50 entries.

When a web page has the keyboard focus, `Alt+←`, `Alt+→` and the mouse buttons move through that page's history. ‹ › in the Page view's toolbar always move through the page's history.

### Print a page

Press `Ctrl+Shift+P` in the Page view to open the Windows print dialog. In the Reader, it prints only the document in the focused pane.

### Read with the keyboard

The Reader and the Page view (web pages and PDFs) share these keys. They act on the document in the focused pane. A number in front, as in `5j`, repeats the key. The palette (`>`) lists these actions by name too. `Space` and `Shift+Space` scroll a screen, as in a browser. If you bind `Space` to an action in **Settings › Shortcuts**, it runs that action outside text fields instead of scrolling.

| Key | Action |
|---|---|
| `j` `k` `h` `l` | Scroll |
| `d` `u` or `Ctrl+D` `Ctrl+U` | Scroll half a screen |
| `Ctrl+F` `Ctrl+B` | Scroll a screen |
| `gg` `G` | Top and bottom of the document |
| `Shift+J` `Shift+K` | Open the next or previous article in the focused pane |
| `f` | Put labels on the links, buttons and fields on screen. Type a label to press that one |
| `Shift+F` | Like `f`, but a link opens in a tab behind |
| `gw` | Put labels on the words on screen, Japanese too. Type a label to select that word in visual mode |
| `v` | Caret mode, and inside it `v` and `V` for visual mode (see below) |
| `/` | Find in the document |
| `n` `Shift+N` | Next and previous match |
| `]]` `[[` | Next and previous heading (in a PDF, heading paragraphs or pages) |
| `gi` | First input field |
| `Shift+H` `Shift+L` | Back and forward in the page's history |
| `yy` | Copy the URL |

**Caret and visual mode.** `v` puts a caret on the first character on screen. Press `v` again for visual mode, or `V` for whole lines. `h` `j` `k` `l` `w` `b` `e` `0` `^` `$` `gg` `G` move it, and `H` is `^`, `L` is `$`. In visual mode:

- `y` copies the selection and ends.
- `s` saves the selected word to Vocabulary.
- `a` puts the selection in the chat box as a quote. It sends nothing.
- `Esc` ends it.

**Find.** `/` opens the find bar, and each key you type moves to a match. Lowercase text ignores case, and text with a capital letter matches case. `Enter` closes the bar and keeps the match selected, and `Esc` returns to where the find began. `n` and `Shift+N` wrap around at the ends.

## Tabs, panes and windows

### Tabs

Each pane in the document area has a row of tabs. A tab holds an article in the Reader or a web page.

- Opening an article from the list, the palette, search results or a chat citation replaces the contents of the shown tab in the focused pane.
- To open it in a new tab instead, `Ctrl`+click or middle-click. As in a browser, the new tab opens behind the current one, which stays in front; several line up in the order you opened them. Only from the palette does the new tab come to the front.
- **New tab** (+) at the end of the tab row opens the search engine's home page in a new tab, with its address selected in the address bar so you can paste or type another right away. `Ctrl+T` does the same.
- Close a tab with `Ctrl+W`, its ×, or a middle-click on it.
- `Ctrl+Tab` and `Ctrl+Shift+Tab` switch to the next and previous tab.
- Drag tabs to reorder them. A dragged tab moves along the tab row with the pointer, and swaps with the next tab once its edge passes that tab's middle.

Tabs and panes come back the next time Lattice starts. The web pages of the 3 most recent hidden tabs stay loaded, so switching to them is instant and keeps the scroll position. Older pages reload when you return to their tab. A hidden tab's page is muted until the tab is shown, and so is a page while another screen, such as the settings screen, is open.

### Split the document area

- `Ctrl+\` (right) and `Ctrl+-` (down) split the focused pane in two. Right-click a tab and choose **Split right** or **Split down** to move that tab to a new pane (when it is the pane's only tab, an empty pane opens beside it).
- Drag the line between panes to resize them. You can also focus the line and use the arrow keys. Double-click the line to make the panes equal.
- **Close pane** closes the focused pane. A pane with no tabs left closes too.
- Drag a tab to another pane's tab row to move it there. Within the same window, dropping it in the middle of a pane puts it in that pane, and dropping it near an edge splits that pane and puts the tab in the new side.

The focused pane has a frame. Clicking inside a pane focuses it, and the next document you open goes there.

### Control panes with the keyboard

`Ctrl+H` `Ctrl+J` `Ctrl+K` `Ctrl+L` move to the pane in that direction. The same keys reach the navigation, the article list and the chat.

For the rest, as in tmux, press the prefix (`Ctrl+A` by default) and then one of these keys. If you pause after the prefix, the screen shows a guide to the keys.

| Key after the prefix | Action |
|---|---|
| `←` `→` `↑` `↓` or `h` `j` `k` `l` | Move to the pane in that direction |
| `o` | Move to the next pane |
| `;` | Move to the previous pane |
| `q` | Show pane numbers. A digit moves to that pane, and any other key or a click cancels |
| `%` | Split right |
| `"` | Split down |
| `x` | Close the pane |
| `Shift+H` `Shift+J` `Shift+K` `Shift+L` or `Ctrl` plus an arrow key | Move the pane's border that way. In the navigation, the article list and the chat, change the width. Within 500 ms the second key alone repeats it |
| `{` `}` | Swap with the previous or next pane. At the ends it wraps around |
| `Shift+E` | Make the panes the same size |
| `c` `n` `p` | New tab, next tab, previous tab |
| `1` to `9`, `0` | Go to the tab with that number (`0` is the tenth) |
| `w` | List tabs. The palette opens with `t:` already typed |
| `s` | Switch workbench. The workbench menu in the title bar opens |
| `&` | Close the tab |
| `!` | Open the tab in a new window / move it back to the main window |
| `z` | [Focus mode](#focus-mode) |
| `:` | Run a command |
| `?` | Key list |
| The prefix | Send the prefix. As tmux's send-prefix does, Lattice passes the key on to the field or page that has the focus. With `Ctrl+A`, that selects all. Outside text fields and web pages, if the prefix is also a single key of an action, that action runs |

You can change these keys, except the one that sends the prefix, in **Settings › Shortcuts**. Change the prefix itself under **Prefix** there. The default keys that start with it, and the keys you assigned with the prefix as their first key, then start with the new prefix. On any action, click **+ Add key** and press two keys one after the other to give it a two-step key, whose first key does not have to be the prefix. For a single key, press `Enter` after the first key.

### Open a tab in its own window

A tab can leave the main window and open in its own window (a document window).

- Right-click a tab and choose **Open in a new window**, or press `Ctrl+Shift+N`, to move that tab to a new window.
- Drag a tab about 30 pixels up or down out of the tab row and it becomes a new window that follows the pointer. In a window split into panes, the tab becomes a new window once you drag it outside the window.
- Drag a tab over another window's tab row and it moves into that window before you let go, showing its content there. Let go to leave it there, or drag it off the row again to make it a new window. Press `Esc` while dragging to put it back.

In a document window, the tab row is also the title bar. Drag an empty part of it to move the window, and double-click to maximize it. Each window has its own panes, tabs and palette.

To return a tab to the main window, use **Move back to the main window** in the tab's right-click menu, or `Ctrl+Shift+N`. Closing a document window closes its tabs too; they do not return to the main window. A document window closes when its last tab leaves.

When a tab moves to another window, its web page moves with it: it does not reload, and keeps its back and forward history and scroll position.

Chat, settings and the app's other views are tabs too, so you can split them or move them to another window like an article's tab.

Window positions and sizes are saved, and the windows that were open when you quit open again at the next start. Closing the main window quits Lattice unless **Keep running in the tray when the window closes** is on ([Startup and taskbar](#startup-and-taskbar)).

## Organize your library

### Tags

When you save an article, the AI provider gives it up to three tags. Pages kept from a study site are not tagged.

Classification groups up to 20 untagged articles into one call. To stop it, turn off **Tag saved articles with the LLM** in **Settings › Auto-classification** (it is on by default). **Classify all unclassified** on the same screen queues every article that has no tag.

- **+ Tag** in the line under the title in the Reader adds a tag, and a tag's × removes it. Auto-classification only adds tags; it never removes tags you added.
- **Auto-classify** in the ⋯ menu has the AI tag the article again.

### Importance

Once you have written [About you](#write-about-you), the AI provider rates each newly saved article from 1 to 5 for how important it is to you, with a one-line reason. It weighs both how close the article is to your interests and what you would gain from reading it, judged against what About you says you value. So a basic article on one of your topics can rate lower than an insightful one from a neighboring field. The five levels are **Not for you**, **Low priority**, **Read if interested**, **Worth reading soon** and **Must read**.

- In the article list, articles rated 4 or 5 have a mark. Hold the pointer over it to see the reason. The Reader shows the rating and reason on the side panel's **Details** tab.
- You can pick the importance by hand on the side panel's **Details** tab in the Reader. Your pick overrides the AI rating and stays when articles are rated again. Pick **Leave it to AI** to go back to the AI rating.
- The list's **Important 4+** chip narrows it to articles rated at least **Lowest importance in Important** in **Settings › Importance** (4 by default). The number beside **Inbox** counts those articles too.
- To stop rating, turn off **Rate newly saved articles** in **Settings › Importance**.

**Rating again.** When you change About you, or when an update changes how articles are rated, earlier ratings are marked **(rated by earlier criteria)**. They are not rated again on their own, and their scores are still used until they are. There are two ways to rate again:

- **Rate again** in **Settings › Importance** rates every unrated article and every article rated by earlier criteria.
- **Rate again** while selecting in the article list rates the selected articles. It works in any list.

### Study sites

A study site is documentation or an exercise site that you read page by page, like a book on the web. Register it once, and Lattice keeps the pages you open under it.

- **Register a site** under **Study Sites** in the list drawer takes a name and a URL prefix. Each page you open in the Page view under that prefix is kept automatically, from what the browser shows and without another download. Kept pages stay out of **Inbox** and **Library** and are listed under their site. Stickies, notes, search, chat citations, offline reading and the phone work on them as on saved articles.
- **Continue** opens the page you chose to continue from, and **Last visited** lists the pages you opened recently. Choose the page with **Continue from here** in the Page view, so looking something up in a glossary does not move it.
- The drawer's **Path** view shows the site's or the article's chapters, marking what you have read, the page you are on, where to continue, stickies and detours.
- **Site settings** sets the site's **Translation** (**As the app is set** or **Never translate**), **Needs a login** and **Guard the exercise's keys**. With the guard on, every key goes to the exercise's editor, and only the prefix chord and `Ctrl+P` reach Lattice.

### Groups

A group is a set of articles you pick yourself, such as material for a project or a reading list. An article can be in several groups.

- **Manage** next to **Workbenches** in the list drawer opens the **Groups** tab of **Organize**, which lists every group with its article count. Create, rename and delete groups there. Right-click a workbench in the drawer to rename it, edit its description, copy it for an agent or delete it. Deleting a group keeps its articles.
- The main window's tabs and panes belong to a workbench. The button next to the back and forward buttons in the title bar shows the current one. Switch with that button, with **Switch workbench: NAME** in the palette, or with **Switch to this desk** above a workbench's list. The workbench you leave keeps its tabs and panes until you come back. **New workbench…** in the button's menu starts an empty one. Deleting the current workbench takes you to **Scratch**. Pop-out windows stay as they are.
- **Pad** above a workbench's list opens its pad there, and **Open in a tab** opens it in a tab. Both show the same text, and **Save** in either saves it.
- Each group on the **Groups** tab has a field for a description of what the group is for. Type the description and click **Save description**. To go to the field, choose **Edit description** from the group's right-click menu. A chat scoped to the group gives the description to the AI as context. Agents get it from `groups`. Saving an empty description removes it.
- Add the open article with **+ Group** in the Reader, **Add this article to a group…** in the palette, or **Add to group…** in the right-click menu.
- To add several articles, choose them with **Select** above the list and click **Add to group**.
- Articles from a bulk import, and URLs saved while the list shows a group, can go into that group as they are saved.

Groups can also be chosen as the scope for search, chat and export.

### Read and favorites

Opening an article marks it as read. While you are looking at the **Unread** list, though, opened articles stay in it until you change the list or the filters. That keeps the list from shifting while you work through it.

`m` toggles read and unread, and `s` toggles the favorite star. Starred articles appear under **Favorites** in the navigation.

**Mark all as read** in the ⋯ menu beside the list's title (**List actions**) marks every unread article shown in the list as read, after asking.

### Lists, filters and sorting

The drawer's lower level shows the list chosen on its upper level, narrowed by the filters. Point at a row in **Inbox** for **Move to Library** and **Archive**, which organize it out of the inbox.

**Lists on the upper level.** Under **Inbox and library**: **Inbox** (what feeds brought in), **Library** (what you saved, and what you moved out of the inbox), **Favorites**, **All articles** and **Archive**. Then **Study Sites**, the workbenches (**Scratch** and the ones you named), feed folders, feeds and **Added by hand** (articles not from a feed).

**Filters.** The row of chips above the list narrows it. **Important 4+**, **Unread**, **Favorites** and **Needs attention** turn on and off with each click, and **Tag** opens a popover to choose tags.

- **Needs attention** covers articles whose fetch or text extraction failed and articles with little text.
- The chips that are on show articles that match all of them (AND).
- Only for tags can you choose **All of them** (AND) or **Any of them** (OR).
- The **Tag** filter lists every tag in the current list, most used first. When you type to search, the results show tags in the current list first, then tags outside it. A tag you choose is checked and stays where it is.
- The counts next to the values are counts within the current list.

Each list keeps its own filters on this computer. When you choose a list, the filters you last used in that list come back, even after you start Lattice again. `Esc` clears the current list's filters. You can also add filters from the palette (see [The command palette](#the-command-palette)).

**Sorting and grouping.** The ⋯ menu beside the list's title (**List actions**) sorts by **Date added, newest first**, **Date added, oldest first**, **Date published, newest first**, **Most important first** or **Title, A to Z**. The same menu can divide the list into sections by source.

**Where you left off.** Each list opens where you left it, for each set of filters and grouping. This holds when you come back from another list or the settings, open the closed list again, or start Lattice again.

**Keyboard.** `j` and `k` (or `↓` and `↑`) move the cursor, `gg` and `G` go to the first and last article, and `d` and `u` move half a screen. A number in front, as in `5j`, moves that many. `Enter` opens the article in the Reader, and `Shift+Enter` in the Page view.

### The right-click menu

Right-click an article in the list, or a Reader or Page tab, to open a menu of actions for that article. With the keyboard, press the menu key or `Shift+F10`.

The menu has **Favorite**, **Mark as read**, **Add to group…**, **Edit tags…**, **Rename…**, **Importance**, **Open in a new tab**, **Open in a new window**, **Open in Page**, **Copy URL**, **Copy for agent** and **Remove from library…**. **Importance** opens a list of values with the current one marked. For the tab of a page you have not saved, only the items that apply to it appear. A title you give with **Rename…** stays when the article is imported again. To go back to the title Lattice gave it, save an empty title or press **Reset**.

### Act on several articles

1. Click **Select** above the list.
2. Click articles to select them. `Shift`+click selects a range. To start selecting without clicking **Select** first, `Shift`+click an article. **Select all** selects every article in the list, including those scrolled out of view.
3. Right-click the selection for actions that apply to every selected article: favorite, read and unread, **Add to group…**, **Edit tags…**, importance and **Remove from library…**. **Add to group** and **Delete…** above the list also add the selection to a group or delete it. If you have written **About you**, **Rate again** rates the selected articles again.

**Done** or `Esc` ends the selection.

### Remove an article from the library

Choose **Remove from library…** in the ⋯ menu or the right-click menu, and confirm. This cannot be undone.

- Removed: the saved HTML, text, summary, tags, images, search data, and translations no other article uses (those made in the Page view too)
- Kept: citations in chat answers

An article that came from a feed is not imported again from that feed.

## Search and ask

### Search

Press `/` to search your saved articles. Lattice's search is a hybrid of full-text search, which finds passages that contain your keywords, and semantic search, which finds passages close in meaning. Semantic search lets a Japanese query find the matching passage in an English article, and the other way around. Both the original text and translations are searched.

- The search box is at the top of the list drawer. Press `/` to reach it; `Enter` searches and turns the drawer into the list of results, which groups the matching passages by article. Move with `j` and `k`. `Enter` opens the passage in the Reader, and `Shift+Enter` in the Page view. `Esc`, or emptying the search box, returns to the article list.
- The scope menu narrows the search to **Recently added**, **Unread**, **Favorites**, **Important**, a group, a feed or a folder. The filter chips narrow it further.
- **Search in** (**All**, **Articles**, **Notes**, **Concepts**) chooses what to search. **Notes** are your stickies, notes and workbench pads. Each article result shows whether it matched by **Full text**, **Meaning** or **Full text + meaning**.
- While the search box is empty, up to five recent searches show under it. Click one to search for it again.

**The semantic search model.** Semantic search runs the multilingual-e5-small model (about 470 MB) on your computer. Lattice downloads it the first time it is needed, usually when the first article is prepared for search. Until the model is ready, search shows only full-text results and says why in the results.

### The command palette

Press `Ctrl+P` or click the box in the title bar to open the palette. `:` or `;` opens it with `>` already typed. Type to search article titles, tags, sources and commands together. Start with one of these to search only one kind:

| Prefix | Searches |
|---|---|
| `#` | Tags |
| `@` | Sources (feeds and folders) |
| `t:` | Open tabs |
| `>` | Commands only |
| `?` | The text of your saved articles (search) |

- `Enter` runs the selected item. `Ctrl`+click an article to open it in a new tab.
- `Tab` adds the selected tag or source to the list's filters. The palette stays open, so you can add several in a row.
- `Ctrl+Enter` searches for what you typed.
- Pasting a URL offers **Open in Page**, **Save to library (import)** and **Find and add its feed** (see [Save a URL](#save-a-url)).

Besides switching lists, the commands include:

- **Language shown: mixed** (add a number such as `70` to set the share too), **Language shown: original** and **Language shown: translated**
- **Translate this article (queues a job)**
- **Open vocabulary**, **Open jobs**, **Open chat**, **Manage feeds** and **Open settings**
- **Bulk import**, **Import Markdown** and **Import a PDF or EPUB**
- **Retry all failed jobs**
- The actions keys perform (**Split pane right** and so on). Vim names such as `split` `vsplit` `tabnew` `tabnext` `tabprev` `close` `zoom` `only` `tabclose` find them too.

### Chat with your articles

Open a chat tab with **Chat** on the rail (beside the article, when one is open), type a question and send it with `Ctrl+Enter`. **Send key** in **Settings › Summaries & chat** can make `Enter` send too. The AI answers only from your saved articles. The numbers in the answer are citations. Click one to open the passage it relies on. If the articles in scope say nothing about the question, the AI says it found nothing instead of guessing. With [Vim key bindings](#vim-key-bindings) on, the box takes Vim keys.

**Scope.** **Scope** chooses which articles the answer is based on. In the list it opens, type in the field at the top to narrow it by name.

- **This article**: the article last shown in that window
- **All open articles**: the saved articles open in tabs in every window (you can also pick them one by one under it)
- **All articles**, the current list, a group, a feed, a folder or a tag

**How much is sent.** When the full text of the articles in scope fits, all of it goes to the AI. When it does not fit, Lattice uses search to pick the passages most related to the question. It first takes up to 4 passages per article, from as many articles as possible, and then adds more passages from the same articles while there is room. The answer shows whether it was based on the full text or on excerpts.

Choose the limit per question in **Context per question** in **Settings › Summaries & chat**: **Small (about 40,000 characters)**, **Standard (about 80,000 characters)** or **Large (about 150,000 characters)**. More context lets the answer draw on more articles, but each question costs more and takes longer.

**The AI that answers.** The button to the left of **Send** shows which AI answers in this chat. Click it to choose the provider, model and effort. For a model that is not listed, choose **Custom model ID** under the provider and type its ID in the box that appears beside the button. **Default (AI providers in Settings)** uses the steps in **Settings › AI providers**. With any other choice, only that AI answers. If that AI fails, Lattice does not move on to another AI. Lattice saves the choice with the chat when an answer comes back, and restores it when you reopen the chat. A new chat starts on the default.

**Conversations.**

- Follow-up questions are answered with the last three exchanges in mind.
- Chats are saved. The menu on the chat's title opens a saved chat, starts a **New chat** or runs **Delete this chat**.
- **Ask** in the Reader's toolbar starts a chat about that article.
- A chat tab moves to another window like any other tab (see [Open a tab in its own window](#open-a-tab-in-its-own-window)). You can open as many chats as you like.

**Chat settings** are in **Settings › Summaries & chat**.

| Setting | What it does |
|---|---|
| **Extra instructions for chat** | Instructions added only for chat answers. They apply from the next question. |
| **Context per question** | The limit on how much is sent per question. See "How much is sent" above. [Stickies](#stickies) use this limit too. |
| **Send key** | The key that sends a question from the chat box and from a [sticky](#stickies): **Ctrl+Enter sends** (the default), **Enter sends (Shift+Enter for a new line)** or **Enter for one line, Ctrl+Enter for two or more**. `Ctrl+Enter` always sends. In the chat box with Vim key bindings, `Enter` in insert mode is a new line, `Enter` in normal mode follows this setting, and `:w` always sends. |

## Learn from what you read

### The Learn tab

The side panel's **Learn** tab (open the panel with **Side panel** on the Reader or Page toolbar) gathers what helps you learn from the article on screen. A count on the tab says something is waiting there.

- **Concepts and words met on this page.** A [concept](#concepts) or a [saved word](#vocabulary) that appears in the article after its interval has passed is shown here once. Click **Show answer**, then **Recalled** or **Forgot**. Recalling it lengthens the interval (1, 3, 7, 14, 30, 60, 120, then 365 days), and forgetting starts it again at 1 day. There is no daily quota: you review what you meet while reading. In the Reader, the first place each one appears is underlined, and clicking it asks you to recall it there. The Page view never marks the web page itself, so the site's scripts cannot read your concepts and words. Its concepts and words are listed only on this tab.
- **Concepts you know on this page** lists the concepts the article mentions that are not due.
- **Your earlier notes** shows your stickies, notes and concepts that are close to the article. Lattice finds them with the search index on your computer, without the AI provider.
- **One-question check.** When you reach the end of an article, or read a study site, the tab suggests a pause. **Try a one-question check** has the AI ask one question about the article; check **Add a design edge-case thought experiment** for a second, harder prompt. Write your answer as if explaining to a colleague and click **Evaluate**. The feedback marks **Points missed** and what is **Beyond the article**, and drafts **What to keep in the concept**: **Create concept** or **Append to concept** keeps it.
- **Hint ladder.** On a study site with **Guard the exercise's keys** on, the tab offers hints one level at a time: **Direction (Lv.1)**, **Concepts (Lv.2)** and **Pseudocode (Lv.3)**. Say **Where you are stuck (optional)** to aim them. The memo of **Guess**, **Measured** and **Next step** goes into the article's note with **Add to article note**.

### Stickies

When you don't understand a passage, select it in the Reader. Click **Ask**, **Explain** or **Term** in the bar that appears, and the answer stays beside the passage as a sticky. Your chats do not change.

- **Ask**: type a question on the sticky and send it with the key set in **Send key** (`Ctrl+Enter` always sends). `Esc` closes the sticky without sending.
- **Explain**: explains the passage in detail.
- **Term**: explains what the selected words mean in this article.
- **Copy for agent** (the copy icon): copies a reference to the paragraphs from the one where the passage starts to the one where it ends, for an AI agent ([Use Lattice from Claude Code or Codex](#use-lattice-from-claude-code-or-codex)). The bar for a passage of an answer does not have this button.

Stickies appear in a column to the right of the text, each at the height of the paragraph that its passage starts in. Where they would overlap, they move up or down. In a narrow pane, each sticky is directly under the paragraph that its passage starts in, and the text below moves down to make room. Each sticky's passage is underlined in the text. When the stickies are to the right of the text, a line joins the passage to its sticky.

- **Ask a follow-up**: click **Ask a follow-up** on a sticky to type another question on it. The AI also gets the earlier questions and answers of that sticky.
- When you don't understand something in an answer, select it and click **Ask**, **Explain** or **Term**. The new sticky appears below the sticky that you selected from (after any stickies already made from it), indented a little. The AI also gets the text that you selected for that earlier sticky, and its questions and answers up to the answer that you selected from. If that earlier sticky was also made from an answer, the AI gets the same from the sticky it came from, and so on up to the first sticky. The AI gets nothing from other stickies. The text that you selected in the answer is underlined too.
- **Fold**: click **Fold the sticky** to show only its label and the first line of its passage. An **Ask** sticky shows the first line of its question instead. Click **Unfold the sticky** to show all of it again. When you open a new sticky on the text, the existing stickies fold, and the new one appears at the height of its paragraph. If you close the new sticky without sending, they go back to how they were, unless you have folded or unfolded a sticky since you opened it. If you open another sticky on the text while you wait for an answer, the answer arrives in a folded sticky. Which stickies are folded is kept only in the window, and only while Lattice runs.
- **Draft a note**: click **Draft a note** on a sticky, and the AI writes a draft for your note from that sticky. The draft appears in a box on the sticky. Edit the draft there, then click **Add to note**. Lattice adds it to the end of the article's [note](#notes), after a blank line, and saves the note. Your note does not change until you click **Add to note**. Press `Esc` or click **Cancel** to close the draft without adding it. The AI gets only the text you selected for the sticky and the sticky's questions and answers (for a sticky made from an answer, also those of the stickies it comes from). It does not get the article's text or your note. A draft is kept when you go to another article, but only in that window and only while Lattice runs.
- **Save word**: a **Term** sticky on an English word or phrase that you selected in the text shows **Save word**. Click it to save the word and its sentence to [Vocabulary](#vocabulary). The sticky's first answer is saved with the sentence, as an explanation. Vocabulary shows the explanation under the sentence. Stickies on code or a table, and stickies made from an answer, do not show **Save word**.
- The numbers in an answer are citations. Click a number to go to the passage it cites. The AI can add general knowledge, and it says which part goes beyond the article.
- If asking fails, the sticky stays and shows the error and **Retry**. A question you typed is kept. You can go to another article while you wait for the answer. A sticky or a follow-up without an answer is kept only in the window where you asked, and only while Lattice runs.
- You can select up to 2,000 characters, and a question can have up to 4,000.
- To delete a sticky, click **Delete the sticky** on it. The stickies made from its answers stay, and they are still marked as made from an answer. Deleting an article deletes its stickies, but re-extracting the article keeps them. A sticky whose passage starts in a paragraph that is no longer in the article appears at the top.
- Stickies are in the JSON export and in backups. In the [CLI and MCP](#cli-and-mcp), `get` also returns the article's stickies when asked for them.

### Notes

Click **Side panel** on the Reader or Page toolbar to open the side panel beside the article. On its **Note** tab, each article has one note in plain text. Lattice saves it when you stop typing and shows **Saved** above it. Each document pane has its own side panel. In the Reader it also has **Details** (tags, groups, importance and the original URL), and in the Page view **Stickies** (the article's stickies).

- An article with a note (in the Page view, also one with stickies) has a mark on **Side panel** on its toolbar.
- With [Vim key bindings](#vim-key-bindings) on, the note takes Vim keys.
- An article open in two windows has one note. A window loads the note immediately when another window saves it. If what you typed in a window is not saved yet, the window keeps it and tells you that another window saved the note. Click **Save mine over it** or **Load the saved note**.
- Notes are in the JSON export and in backups. Clearing a note deletes it.

### Save words

To save an unknown English word or phrase, select it in the Reader and click **Save word**, or press `w`. In the Page view, selecting text shows the same button above the page. The word is saved together with the sentence and article it came from.

After you save it, the AI provider adds the headword, part of speech, English definition, example sentence, pronunciation (IPA) and Japanese meaning. Forms of the same word share one entry. For example, saving ran after run adds the sentence with ran to the run entry instead of creating a new one.

Saved words are underlined in the Reader's text. Hold the pointer over one to see its meaning.

You can save up to 64 characters that contain a Latin letter and do not span a line break.

### Vocabulary

**Vocabulary** in **Knowledge** on the rail lists your saved words.

- **Search words and meanings** narrows the list. Each word shows its interval and how many times you have met it.
- A word you flipped to the translation while reading is added on its own, marked **Auto-added**. A word you read three times in a row without flipping is marked **Graduated** and is no longer reviewed.
- Each word's ⋯ menu has **Edit meaning**, **Go to source**, **Regenerate meaning and example**, **Suspend** (**Resume** when suspended) and **Delete**. A word whose lookup failed shows **Look up again**.
- **Underline saved words in articles** turns the underlines in the text on or off.
- **Export CSV** writes a CSV that Anki can import (front, back and tags) to the `exports` folder.

### Concepts

**Concepts** in **Knowledge** on the rail keeps the technical concepts you have learned, apart from words. Each concept has a **Name**, **Aliases (comma-separated)**, a **Definition**, **Edge cases** and your notes, with the articles it came from.

- **Add concept** adds one, and each concept's ⋯ menu edits or deletes it. **Search names, aliases and definitions** narrows the list.
- A [one-question check](#the-learn-tab) can create a concept or add to one.
- A concept is reviewed the same way as a saved word: when an article you read mentions it (by its name or an alias) after its interval has passed. See [The Learn tab](#the-learn-tab).
- Concepts are found by search (**Search in** › **Concepts**), and agents read them with `concepts` and `get_concept`.

## Background jobs

Slow work such as fetching, rendering and translating runs as background jobs. Check them in **Jobs** at the bottom of the rail. Only when a job has failed does the button show a red dot; it then opens the count of failures, **Retry all** and **Open jobs**.

These are the kinds of jobs. The **Jobs** screen shows each kind by name; hold the pointer over the name to see the ID in parentheses. The ⓘ next to each kind explains it too.

| Job | What it does |
|---|---|
| **Fetch** (`ingest`) | Downloads a URL's page, extracts the text and saves it as an article. |
| **Render** (`render`) | Renders a page whose text a plain download misses in a hidden browser, then saves it again. |
| **Images** (`images`) | Downloads and saves an article's images. |
| **Site icons** (`favicon`) | Fetches the site icons shown next to feeds and articles. |
| **Search index** (`embed`) | Turns an article's paragraphs into vectors for semantic search. Runs on your computer. |
| **Translation** (`translate`) | Translates an article's paragraphs with the AI provider. |
| **Summary** (`summarize`) | Writes an article's summary. |
| **Word meanings** (`vocab`) | Adds meanings, definitions, pronunciation and examples to saved words. |
| **Classification** (`classify`) | Gives an article tags. Handles up to 20 articles per call. |
| **Importance** (`relevance`) | Rates articles against **About you**. Handles up to 20 articles per call. |
| **Import filter** (`feed_filter`) | Has the AI decide whether to import new feed entries. Handles up to 20 entries per call. |

Jobs that use the AI provider, jobs that run on your computer (the search index) and jobs that use the network each wait in their own queue. A long queue of translations therefore never holds up importing. Fetches from the same site run one at a time, so a bulk import does not pile load onto one site.

**Job states and retries.** A job is **Pending**, **Running**, **Waiting to retry** or **Failed**.

- A job that fails goes to **Waiting to retry** and is retried automatically after 2, 4, 8 and 16 minutes. After 5 tries without success, it becomes **Failed** and stops.
- **Retry now** runs a waiting job without waiting. **Retry** runs a failed job again.
- **Retry failed** reruns the failed jobs of that kind, and **Retry all failed** those of every kind.
- **Cancel** deletes a waiting or failed job. A running job cannot be canceled.

## Settings

Open **Settings** at the bottom of the rail. Settings are grouped into five sections: **General**, **AI & translation**, **Collecting & sorting**, **Keyboard** and **Data & connections**. Settings that belong to a feature are explained with that feature.

| Section | Setting | Explained in |
|---|---|---|
| General | **Display language** | [Display language](#display-language) |
| | **Startup & taskbar** | [Startup and taskbar](#startup-and-taskbar) |
| | **Updates** | [Updates](#updates) |
| AI & translation | **AI providers** | [Set up an AI provider](#set-up-an-ai-provider) |
| | **About you** | [Write About you](#write-about-you) |
| | **Translation** | [Translate an article](#translate-an-article) |
| | **Summaries & chat** | [Summaries](#summaries), [Chat with your articles](#chat-with-your-articles) |
| Collecting & sorting | **Import & JS rendering** | [Pages that don't extract well](#pages-that-dont-extract-well) |
| | **Images** | [Images](#images) |
| | **Import filters** | [Import filters](#import-filters) |
| | **Auto-classification** | [Tags](#tags) |
| | **Importance** | [Importance](#importance) |
| | **Browser** | [Browser](#browser) |
| Keyboard | **Shortcuts** | [Keyboard shortcuts](#keyboard-shortcuts) |
| | **Vim** | [Vim key bindings](#vim-key-bindings) |
| Data & connections | **Backup**, **Cloud backup (R2)**, **Export**, **Logs & storage** | [Data and backups](#data-and-backups) |
| | **Read on a phone** | [Read on a phone](#read-on-a-phone) |
| | **AI agents (MCP)** | [CLI and MCP](#cli-and-mcp) |

Type a section's name in the palette, for example **Settings: Translation**, to open that section directly.

### Images

With **Save images** on, Lattice downloads an article's images (PNG, JPEG, GIF, WebP, AVIF) and stores them in the database. SVG images are not saved; they stay links to their original location.

- **Size limit per image** is 5 MB by default and can be set from 1 to 20 MB.
- The images saved for one article total at most 30 MB.
- Turning it off does not delete images already saved.

### Display language

Choose Japanese or English for menus, buttons and messages. At first, Lattice follows the Windows language. The change takes effect at once, without a restart. The direction of article translation (Japanese articles into English, others into Japanese) does not change.

### Shortcuts

Lists every shortcut in tabs by what it is for: **General**, **Lists**, **Articles**, **Documents**, **Tabs** and **Panes**. The number next to a tab's name is how many actions it holds. A dot marks a tab with an action whose keys you changed, and **!** a tab with an action whose key overlaps another's. Actions that work only in lists or in documents say **In lists** or **In documents**.

- **Prefix**, as in tmux, is the first key of two-step keys such as those of the pane actions. Click **Change** and press one key other than `Enter` and `Esc`, combined with `Ctrl` or `Alt`, and that key becomes the prefix. A single-character key cannot be the prefix, because it types a character in text fields, and neither can `Enter` or `Esc`, which a field reads first. `Esc` stops recording. Once the prefix changes, the default keys that started with it, and the keys you assigned with it as their first key, start with the new prefix. A key you assigned with another first key keeps that first key, even once it becomes the prefix. If the new prefix is also a single key of an action, as `Ctrl+B` is, that action runs when you press the prefix twice outside text fields and web pages, and a note says so. **Reset to default** brings back `Ctrl+A`.
- Type an action's name or a key (such as `ctrl b`) in the box above to find it in every tab, listed under its tab's name. `Esc` empties the box.
- Click **Press a key to find** and press a key to find the actions it is assigned to. The first key of a two-step key also finds the keys that start with it. `Esc` clears the key found; pressing it again stops and turns the box back to finding by name.
- **+ Add key** records the next key you press and assigns it. Keys combined with modifiers such as `Ctrl` work too. An action can have several keys. The key that sends the prefix (`Ctrl+A Ctrl+A` by default) is not listed and cannot be changed, because it passes its second prefix on unchanged.
- When actions that work in the same place share a key, a warning appears and at most one of them runs. If one does, the warnings on the others name it.
- **Reset to default** resets one action to its default keys, and **Reset all to defaults** resets every action and the prefix to their defaults. **Reset to default** appears only on actions whose keys you changed.
- After you reset every action or load a file, **Reset all to defaults** turns into **Undo** in the same place. **Undo** brings back the keys you had before the reset or the load. Once you change a key after that or go to another settings section or screen, it can no longer be undone.
- **Export** writes the prefix and the keys you changed to the `exports` folder. **Load from file** replaces the prefix and your keys with the ones in an exported file you choose. Actions the file leaves out go back to their default keys, and a file with no prefix sets the prefix to `Ctrl+A`. Any other file changes nothing, and a message says it can't be loaded.

Shortcuts are saved in the database, so they are in backups and move with the data folder. Export and load let you keep a set of keys and go back to it later.

### Browser

**Search engine** is used when you type something other than a URL in the Page view's URL field, and for the home button. Choose DuckDuckGo (the default), Google, Bing, Brave Search, Kagi or **Custom**. For **Custom**, enter a **Search URL** with `%s` where the search terms go.

### Startup and taskbar

- **Start Lattice when Windows starts**: opens Lattice when you sign in to Windows. Off by default. Turning Lattice off in Task Manager's Startup apps also turns this setting off.
- **Keep running in the tray when the window closes**: closing the main window does not quit Lattice. Instead, Lattice hides its windows and leaves an icon in the notification area, so translations and other jobs, feed updates and the server for [reading on a phone](#read-on-a-phone) keep running. Click the icon to bring the windows back, or right-click it and choose **Quit Lattice**. Off by default. While this setting is on, **Start Lattice when Windows starts** starts Lattice in the tray, without a window.
- **Show the unread count on the taskbar**: shows the number of unread articles on Lattice's taskbar button. It shows 99+ from 100 up, and nothing at zero.

### Updates

**Check for updates** looks for a new version on GitHub's Releases page. Lattice also checks when it starts, and shows a bar below the title bar when a new version is available.

- **Installed copy.** **Update and restart** in the bar downloads the new version, verifies its signature, installs it and restarts. Your data stays as it is. **Release notes** shows what changed, and **Later** closes the bar.
- **Portable copy.** It does not update itself. Use **Download page** in the bar to download the new zip, and replace your `Lattice.exe` with the one in it.

## Keyboard shortcuts

These are the default keys. Change them in **Settings › Shortcuts**.

### Lists and navigation

| Action | Default key |
|---|---|
| Command palette | `Ctrl+P` |
| Run a command | `:`, `;` |
| Key list | `?` |
| Search | `/` |
| Next item | `j`, `↓` |
| Previous item | `k`, `↑` |
| First in the list | `gg` |
| Last in the list | `G` |
| Half a screen down the list | `d`, `Ctrl+D` |
| Half a screen up the list | `u`, `Ctrl+U` |
| A screen down the list | `Ctrl+F` |
| A screen up the list | `Ctrl+B` |
| Open the article under the cursor | `Enter` |
| Open the article under the cursor in Page | `Shift+Enter` |
| Back / clear filters | `Esc` |
| Back (in-app history) | `Alt+←` |
| Forward (in-app history) | `Alt+→` |
| Move a feed or folder up (sidebar) | `Alt+↑` |
| Move a feed or folder down (sidebar) | `Alt+↓` |

### Articles

| Action | Default key |
|---|---|
| Switch between Reader and Page | `g v` |
| Open or close the summary | `g y` |
| Less English text | `-` |
| More English text | `=` |
| Favorite | `s` |
| Read / unread | `m` |
| Focus mode | `Ctrl+A z` |
| Save the selected English word to Vocabulary | `w` |
| Hear the word card again | `r` |

`-` and `=` change the share shown in the display language (English). The same share gives as much English in a Japanese article as in an English one. For the keys that scroll and find in a document, see [Read with the keyboard](#read-with-the-keyboard).

### Tabs, panes and windows

| Action | Default key |
|---|---|
| New tab | `Ctrl+T` |
| Close tab | `Ctrl+W` |
| Next tab | `Ctrl+Tab`, `gt` |
| Previous tab | `Ctrl+Shift+Tab`, `gT` |
| Move to the pane on the left | `Ctrl+H` |
| Move to the pane below | `Ctrl+J` |
| Move to the pane above | `Ctrl+K` |
| Move to the pane on the right | `Ctrl+L` |
| Split pane right | `Ctrl+\` |
| Split pane down | `Ctrl+-` |
| Open the tab in a new window / move it back to the main window | `Ctrl+Shift+N` |
| Full screen | `F11` |
| Pane actions ([keys that follow the prefix](#control-panes-with-the-keyboard)) | `Ctrl+A`, then the next key |

### Fixed keys

These keys cannot be changed in **Settings › Shortcuts**.

| Key | Where | Action |
|---|---|---|
| The prefix twice (`Ctrl+A Ctrl+A` by default) | Anywhere | Send the prefix. As tmux's send-prefix does, Lattice passes the second prefix on to the field or page that has the focus. With the default `Ctrl+A`, that selects all. Outside text fields and web pages, if the prefix is also a single key of an action, that action runs |
| `Enter` | A focused paragraph in the Reader | Switch between original and translation |
| `Ctrl+Enter` | The chat box | Send the question. **Send key** in **Settings › Summaries & chat** can make `Enter` send too |
| `Tab` | The palette | Add the selected item to the filters |
| `Ctrl+Enter` | The palette | Search for what you typed, or save a pasted URL |
| Menu key, `Shift+F10` | A list row, a tab, a group, a feed folder or a feed in the navigation | Open the right-click menu |
| `Esc` | A tab being dragged | Cancel the drag and put it back |
| Mouse back and forward buttons | Anywhere | Move through the app history (the page's history over a web page) |

### When a web page has the focus

When you click a web page in the Page view, the keyboard goes to that page. Lattice's shortcuts still work under these conditions:

- The prefix and the shortcuts that work in Lattice's own text fields, such as `Ctrl+P` and the pane keys, work inside the page's text fields too.
- Single-key shortcuts such as `j`, `s` and `v` work outside the page's text fields, and only when the page does not use that key itself.
- `Enter` and the arrow keys belong to the page for scrolling and its own controls. They do not act as Lattice shortcuts. An unbound `Space` scrolls the page and presses its buttons, as in a browser. Outside text fields, a shortcut bound to `Space` works and the page does not scroll.
- `Esc` leaves the page's text field, unless the page uses it itself.
- When you press the prefix twice, Lattice passes the second press on to the page, as tmux's send-prefix does. With the default `Ctrl+A Ctrl+A`, the second press selects all in the page or in its text field. If you wait after the prefix until the guide to the keys shows, Lattice gets the second press and cannot pass it on. In that case, with `Ctrl+A`, Lattice selects all in the page itself, and with another prefix nothing happens.
- `Alt+←`, `Alt+→` and the mouse's back and forward buttons move through the page's history.
- `w` and `r` do not work on a page. Save words with the button that appears above the page.

### Vim key bindings

Turn on **Vim key bindings in the chat input and notes** in **Settings › Vim** to use Vim keys in the chat box and in notes. It is off by default. Modes, counts, `.`, text objects, search, macros and the rest of Vim's editing work as in Vim.

- It starts in insert mode with the cursor at the end of the text.
- `Esc` switches to normal mode. It does not leave the box.
- To leave the box, use `Ctrl+H` `Ctrl+J` `Ctrl+K` `Ctrl+L`, `:q`, or the keys that follow the prefix.
- In insert mode, the following keys work as in Vim, not as Lattice shortcuts, except any that is the prefix. `Ctrl+W` deletes the word before the cursor, `Ctrl+U` deletes back to the start of the line, `Ctrl+T` and `Ctrl+D` change the indent, `Ctrl+R` pastes a register, and `Ctrl+O` runs one normal-mode command. To close a tab or open a new one from the box, press `Esc` first, or use `Ctrl+A &` or `Ctrl+A c`.
- `Ctrl+Enter` or `:w` sends the question in the chat, and saves the note. In the chat, `Enter` in normal mode sends too when **Send key** is set to an Enter option.
- The prefix (`Ctrl+A` by default) is the first key of many of Lattice's two-step keys. To give that key to Vim, press it twice. With `Ctrl+A`, that is Vim's increment.
- `:q` only leaves the chat box, and closes the note.
- `:wincmd h` `:wincmd j` `:wincmd k` `:wincmd l` move between panes, and `:wincmd =` makes them the same size. `:split` `:vsplit` `:tabnew` `:tabnext` `:tabprev` `:close` `:zoom` `:only` `:tabclose` work too.

**vimrc.** Write the text of your `.vimrc` under **vimrc** in the same place, or read it with **Load from file**. Mappings such as `nnoremap` and some `set` options take effect. Scripts and plugins are left out. The text is copied here, with no link to the file.

- Below it, you see how many lines applied, and each line left out with its reason.
- A key the vimrc maps in the current mode goes to the editor before the app. If you map `Ctrl+H` in insert mode, for example, that key no longer moves between panes in insert mode.
- Mappings that use `<C-w>` are not applied. Panes move with the app's keys.
- `set clipboard+=unnamed` also copies a yank to the Windows clipboard (only a yank with no register named). `p` does not read the Windows clipboard.

## Read on a phone

While the PC is on, Lattice can serve your library to a phone's browser. The phone is made for sorting what came in and reading in spare moments. This is off by default.

1. In **Settings › Read on a phone**, set **Serve from this PC** to **To this network**, then press **Save**.
2. Scan the QR code with the phone's camera. The phone must be on the same network as the PC. Windows may ask whether to let Lattice through the firewall. Allow it on private networks.
3. To open the page again quickly, add it to the phone's home screen. On an iPhone the page added there keeps its data apart from the browser's: open it from the icon and tap **Scan the QR code**, or paste the link from the QR code.

**Lists.** The bar at the bottom switches between **Inbox**, **Library** and **Study Sites**. A row shows the article's one-line summary and its importance. Swipe a row right to move it to the library (**To Library**) or left to archive it (**Archive**); its menu does the same. This works offline too, and goes to the PC later. **Study Sites** lists your sites with their kept pages and where to continue, and its **Concept notes** shows your concepts.

The search field at the top finds articles by title or site. Its filter button opens the same filters as the PC's list: what to show (Unread, Recently added, Favorites, All articles or a group), tag, source, importance and status. Images the PC has stored show in the text while the phone reads from the PC. Read from the snapshot, they appear as links, and the phone does not load them.

**Reading.** The controls are in a bar at the bottom, in reach of your thumb: **Original**, **Mixed**, **Bilingual** and **Translated**, with **Smart Mix**, which keeps the words you are learning in English as on the PC. Tap a translated sentence to see it in the other language. **Learn** shows the concepts and words this article mentions; those that are due are asked once, and **Show answer**, then **Recalled** or **Forgot**, records the review as on the PC.

Opening an article from the list marks it read, as on the PC. On the phone you can also add favorites, mark articles unread, have the PC translate the article and copy its URL from the article's **Menu** (⋯), save a URL, and select an English word to send it to the word book with its sentence. If the PC cannot be reached, these wait on the phone and go the next time it can, and they are given up on after 60 days.

The phone keeps your place. When it loads the page again, as phones do with pages left in the background, the list comes back with the same filters, where you left it. Each article opens where you left it on that phone.

To read an article a page at a time, as in an e-book, choose **Read page by page** in the article's **Menu** (⋯). To turn a page, swipe the screen or tap its left or right edge. The bar at the top stays hidden. To show it, tap the page number at the bottom of the screen, the top of the screen, or a place with no sentence such as between paragraphs, or flick up. A bar at the bottom shows with it, and its slider goes to any page. While the bars show, a tap in the middle of the screen or a flick down hides them. The phone keeps this choice. To switch back, choose **Read by scrolling**.

Passages that have stickies made on the PC are underlined. Tap an underline to open a sheet from the bottom of the screen. The sheet shows the questions, the answers and the stickies made from those answers. A passage is underlined only when it is shown in the language it was selected in. To list every sticky, choose **Show stickies** in the article's **Menu** (⋯).

To make stickies from the phone, turn on **Use AI from the phone** in **Settings › Read on a phone** on the PC, then press **Save**. While the phone reads from the PC directly, select a passage in the text, and **Ask**, **Explain** and **Term** appear. Tap one to send the question to the PC. The answer opens as a sticky from the bottom of the screen, and stays in the Reader on the PC too. You can close the page while you wait: the PC stores the answer, and the sticky is there when you next open the article. To ask more on a sticky, tap **Ask a follow-up** on it. If asking fails, the sheet shows the reason with **Send again** and **Discard**. You cannot ask while the phone reads a snapshot, or reads from `lattice-cli serve`.

With **Use AI from the phone** on, you can also chat with the PC's AI about your saved articles. **Chat** in the list's menu (⋯) answers from the group you have open, or from all articles when no group is open. **Ask about this article** in an article's menu answers from that article. You can ask on in the same screen, and tapping a number in an answer opens its article. The chat stays in **Chat** on the PC. **Pick a chat** in the screen's menu opens a chat of the PC's, to go on with in its own scope and AI.

- The QR code contains a token. Anyone with the token and the address can read your library, change what is read and favorite, save URLs, translate articles and add words. With **Use AI from the phone** on, they can also ask this PC's AI. Translating, adding words and asking spend your AI provider's usage. Don't show the code to others. **Regenerate the token** makes the old token stop working at once on the PC, and within a few minutes on a snapshot's Worker while the app is running. Then scan the new code. Articles already saved on the old phone stay readable there.
- Serving to the network is not encrypted, so anyone on the same Wi-Fi may be able to read what is sent, the token included. Use it on a network you trust.

### Read away from home

A tunnel gives the phone an encrypted way to reach the PC from anywhere. Lattice does not set one up for you. With [Tailscale](https://tailscale.com/docs/features/tailscale-serve) on both the PC and the phone:

1. Set **Serve from this PC** to **Inside this PC only (for a tunnel)**.
2. Press **Publish with Tailscale Serve**. It does what `tailscale serve --bg 8787` does on the PC. The first time, it may show a link where you allow HTTPS for your tailnet: allow it there and press the button again.
3. The address that ends in `.ts.net` goes into **Address the phone opens** and is saved. Scan the QR code.

### Read while the PC is off

Lattice can also keep your articles in a Cloudflare R2 bucket, so that the phone can read them while the PC is off. What you do on the phone waits there, and Lattice applies it the next time the PC is on. Word meanings and translations are still made on the PC.

1. Create the bucket and the Worker with the Terraform in [`infra/mobile`](../infra/mobile/README.md). It also explains how to create the access key. Use a different bucket from your backups.
2. In **Settings › Read on a phone**, under **Read while the PC is off**, enter the Account ID, bucket, Access Key ID, Secret Access Key and **Worker address**.
3. Turn on **Publish a snapshot** and press **Save**. The first upload takes a while. When it finishes, a QR code appears. Scan it.

While the app runs, it publishes changes every 15 minutes and picks up the phone's operations every 5 minutes. The list on the phone shows how old it is. **Publish now** does it at once. Turning off **Publish a snapshot** makes the Worker refuse every token, and the articles stay in the bucket until you empty it. If the app can no longer reach the bucket, saving is refused, and **Save, giving up the old bucket** saves anyway: that Worker then keeps accepting the token until you remove it.

Opened from the Worker's address, the page opens without a connection too, with the last list and the articles you read before. With a tunnel set up as well, it reads from the PC whenever it can reach it, and from the snapshot otherwise. **Disconnect this phone**, in the list's **Menu** (⋯), removes the token and everything saved from the phone.

The bucket and Cloudflare can read what is in it. The articles and the list are not encrypted there, as with a [cloud backup](#cloud-backup-r2).

`lattice-cli serve` runs the same server without the app, on this PC only. Add `--lan` to serve to the network and `--port` to change the port. It prints the address to open. It only reads unless you add `--allow-write` or `--allow-delete`.

## CLI and MCP

`lattice-cli.exe` lets you search, read and change your saved articles from a terminal. AI agents such as Claude Code and Codex use the same library through the MCP server built into Lattice ([Use Lattice from Claude Code or Codex](#use-lattice-from-claude-code-or-codex)).

- Both the installer and the portable zip put it in the same folder as `Lattice.exe`. The installer's default location is `%LOCALAPPDATA%\Lattice`. It is not added to PATH, so run it by its full path.
- It uses the same data as the app, including a portable copy's `data` folder or a folder chosen in **Settings › Logs & storage**. It works while the app is running.
- In a portable copy, run `.\lattice-cli.exe` from the unzipped folder. It uses the `data` folder next to it. Pass `--data-dir PATH` to use another library.
- The examples below assume the default installation. If you installed elsewhere, change the path to the executable.
- Before you update or uninstall Lattice, stop every `lattice-cli` command that is still running, such as `lattice-cli serve`.

### Commands

```powershell
& "$env:LOCALAPPDATA\Lattice\lattice-cli.exe" search "MVCC write skew" --limit 5
```

```powershell
& "$env:LOCALAPPDATA\Lattice\lattice-cli.exe" --format text get 42
```

| Command | What it does |
|---|---|
| `search QUERY` | Hybrid search over your saved articles and your own writing: stickies, notes, workbench pads and concepts. `--kind` searches `all` (the default, your writing first among equal matches), `notes`, `concepts` or `articles`. `--scope`, `--limit` (default 20). |
| `get ID` | One article's metadata, summary and text. ID is an article ID or a reference: `lattice:article/ID`, `lattice:article/ID#bBLOCK` (one paragraph) or `lattice:article/ID#bFROM-bTO` (the paragraphs from one to the other). With paragraphs in the reference, only those paragraphs come back, with their IDs. Agents can pass the same references to the MCP `get` tool. `--blocks` adds paragraphs with their IDs, `--translation` adds saved translations, and `--stickies` adds the article's stickies. |
| `list` | Saved articles, newest first. `--scope`, `--limit` (default 50). |
| `summary ID` | An article's saved summary. |
| `tags` | Tags with article counts. |
| `feeds` | Your feeds and their folders. |
| `workbenches`, `get-workbench ID` | Workbenches with their IDs, article counts and descriptions, and one workbench with its pad and articles. |
| `concepts`, `get-concept` | Your concepts (`--query` keeps those that mention it), and one concept by `--id` or `--name` (a name or an alias). |
| `study-sites` | Study sites with their IDs, where to continue and how many pages were kept. |
| `jobs` | Pending, running and failed jobs. |
| `ask QUESTION` | Answers from your saved articles, with citations, using the AI provider set up in the app. `--scope`. |
| `save URL` | Saves a URL. Needs write permission. With `--run`, the CLI fetches it on the spot. |
| `tag ID NAME` | Adds a tag to an article. Needs write permission. |
| `read ID` | Marks an article as read. Needs write permission. |
| `favorite ID` | Marks an article as a favorite. Needs write permission. |
| `untag ID NAME`, `unread ID`, `unfavorite ID` | Undo `tag`, `read` and `favorite`. Need write permission. |
| `rename-article ID TITLE` | Gives an article your own title. An empty title goes back to the one Lattice found. Needs write permission. |
| `create-workbench NAME`, `rename-workbench ID NAME`, `set-workbench-description ID TEXT` | Create and rename workbenches, and say what one is for. Need write permission. |
| `set-workbench-pad ID BODY`, `append-workbench-pad ID TEXT`, `add-to-workbench WORKBENCH ARTICLE`, `remove-from-workbench WORKBENCH ARTICLE` | Replace a workbench's pad or add to its end (replacing takes `--revision` from `get-workbench` and is refused when the pad was saved since; emptying a pad that has notes needs `--allow-delete`), and put an article on a workbench or take it off. Need write permission. |
| `create-concept NAME`, `update-concept ID`, `append-concept-note ID TEXT` | Create and change concepts (`--aliases`, `--definition`, `--edge-cases`; what you leave out stays, and emptying a definition or edge cases needs `--allow-delete`), and add to the end of a concept's definition. Need write permission. |
| `create-study-site NAME URL`, `update-study-site ID`, `set-study-site-resume ID` | Register a study site by its URL prefix, change it, and set where to continue (`--url`; without it, forget it). Need write permission. |
| `add-feed URL` | Subscribes to an RSS or Atom feed, fetching it once to check it. `--folder NAME` puts it in that folder, made if missing. Needs write permission. |
| `rename-feed ID [NAME]`, `move-feed ID [FOLDER]`, `rename-folder ID NAME` | Rename a feed (without a name, back to its own title), move it into a folder by name (without one, out of any folder) and rename a folder. Need write permission. |
| `delete-article ID` | Deletes an article with its summary, translation, note and stickies. Needs delete permission. |
| `delete-workbench ID`, `delete-concept ID`, `delete-study-site ID`, `remove-feed ID`, `delete-folder ID` | Delete a workbench, a concept or a study site, unsubscribe from a feed and delete a folder. Articles, pages kept from a study site and feeds stay. Need delete permission. |

Options for every command:

- `--format json` (the default) or `--format text` (easier for people to read)
- `--data-dir PATH`: use another data folder.
- `--allow-write`: allow the commands that need write permission. Setting the environment variable `LATTICE_ALLOW_WRITE=1` does the same.
- `--allow-delete`: also allow the commands that need delete permission.

`lattice-cli --help` also lists the commands.

### Scopes

`--scope` takes one of these:

| Scope | Articles |
|---|---|
| `all` | Every article (the default) |
| `unread` | Unread articles |
| `favorites` | Favorite articles |
| `tag:NAME` | Articles with that tag |
| `inbox`, `library`, `archived` or `site_page` | Feed entries not sorted yet, the library, archived entries, or pages kept from study sites |
| `feed:ID` | Articles from that feed (`feed:none` for articles added by hand) |
| `folder:ID` | Articles from the feeds in that folder |
| `workbench:ID` | Articles on that workbench |
| `site:ID` | Pages kept from that study site |
| `important` or `important:MIN` | Articles rated at least MIN (by default, the value chosen in **Settings › Importance**) |
| `article:ID` or `article:3,7` | The given articles |
| `lattice:workbench/ID`, `lattice:feed/ID`, `lattice:folder/ID` or `lattice:site/ID` | The same articles as `workbench:ID`, `feed:ID`, `folder:ID` or `site:ID` |

`feeds` shows feed IDs, `workbenches` workbench IDs and `study-sites` study site IDs. Folder IDs appear with `--format json`.

### What the CLI does and does not do

- Search gives the same results as the app. If the app has not downloaded the semantic search model yet, the CLI does not download it and answers with full-text search only. The JSON output says so.
- Questions asked with `ask` also appear in the app's chat history.
- `save` only adds a fetch job; a running app does the fetch within 30 seconds. With `--run`, the CLI itself fetches the page and its images, and makes the search vectors if the model is present. In both cases, classification, importance, automatic translation and rendering are left to the app.
- Changes made with the CLI show in the app the next time it reloads the list.
- With `--allow-delete`, the CLI deletes without asking you, because you run it yourself. An agent deletes through the MCP server, and Lattice asks you before each deletion.

### Use Lattice from Claude Code or Codex

Agents connect to the MCP server built into Lattice, at `http://127.0.0.1:8788/mcp`. It is off by default, runs only while Lattice is running, and accepts connections only from this PC.

1. In **Settings › AI agents (MCP)**, under **New registration**, choose a role and what to register for. If you leave the name empty for **All of Claude Code** or **Codex**, the registration takes the agent's name.
2. Press **Register**. If **Run the MCP server** is off, Lattice turns it on. For **All of Claude Code** and **Codex**, Lattice also adds the registration to that agent's own settings. Open sessions can use the registration once they reconnect.
3. For **One Claude Code project**, press **Copy command** on the registration. Then run the copied command from a terminal in that project's folder. For **Other**, press **Copy settings**. Then paste the copied settings into the agent's MCP settings.

To point an agent at an article, choose **Copy for agent** in the article's menu or the ⋯ menu. Then paste the copied reference, such as `lattice:article/12`, into your message to the agent. **Copy for agent** in the bar that appears for a selected passage copies a reference to the passage's paragraphs: `lattice:article/12#b345` for one paragraph, and `lattice:article/12#b345-b347` for a run of paragraphs. Given such a reference, `get` returns only those paragraphs ([CLI and MCP](#cli-and-mcp)).

To point an agent at a workbench, a feed or a feed folder, right-click it in the navigation and choose **Copy for agent**. You can use the copied reference, such as `lattice:workbench/3`, as the scope of `search`, `list` and `ask`.

An agent can also use `current` to ask Lattice for the article that has focus in the window you used last, the passage selected in that article, and the saved articles open in any window. You can then ask the agent about "this article" or "the part I selected" without copying anything.

If Lattice cannot change the agent's settings, it shows why. After **Register** or **Regenerate token**, the registration stays in Lattice, so try again with **Add to Claude Code** or **Add to Codex**, or add the registration by hand with the text copied from it. After **Delete**, the registration is gone from Lattice, so remove it from the agent's settings with the command on the screen. If the agent's settings already have another registration named `lattice`, Lattice leaves that other registration as it is. To register, remove or rename that one first. Lattice also leaves the rest of the agent's settings as they are.

Each registration has its own token, and its role decides what the agent can do:

| Role | What the agent can do |
|---|---|
| **Read** | Use `search`, `get`, `list`, `summary`, `tags`, `feeds`, `workbenches`, `get_workbench`, `concepts`, `get_concept`, `study_sites`, `jobs`, `ask` and `current` as tools. |
| **Edit** | Also use the commands that need write permission. |
| **Delete** | Also use the commands that need delete permission. Lattice asks you before each deletion ([Approve deletions](#approve-deletions)). |

- **All of Claude Code** and **Codex** take one registration each, and every project uses that registration. If a project has a registration for **One Claude Code project**, Claude Code uses that one there instead. In a Git repository, the registration for one project applies to the whole repository. Elsewhere, it applies only to the project's folder.
- A role change takes effect from the agent's next call, but the tools the agent sees change only when it reconnects.
- After **Regenerate token** or **Delete**, the old token stops working from the next call, even for agents that are already connected. For **All of Claude Code** and **Codex**, Lattice also changes the token in the agent's settings or removes the registration from them. After you regenerate a token, reconnect open sessions. For **One Claude Code project**, the confirmation dialog shows the `claude mcp remove` command that takes the old registration out of Claude Code. For **Other**, change the agent's settings by hand.
- **Activity** lists the sessions that agents have started and each registration's latest 20 calls. Turning the server off or quitting Lattice clears both.
- Changes an agent makes show in the app at once.
- Registrations are left out of backups. After you restore a backup, make them again.

### Approve deletions

When an agent with the **Delete** role asks to delete something, Lattice brings its main window to the front and flashes it on the taskbar. Keyboard focus stays in the app you are typing in, so what you type cannot answer the request.

- The **Allow an AI agent to delete?** dialog names the registration and shows what would be deleted.
- **Allow deletion** becomes available after the window with the dialog has been in focus for 1 second. Press it, or press **Deny**.
- If you don't answer within 2 minutes, nothing is deleted. All agents together can have up to 10 deletions waiting at once, and Lattice refuses requests beyond that.
- If what would be deleted changes while you decide, nothing is deleted.
- If the agent cancels its request before you answer, the request leaves the dialog and nothing is deleted.

### Watch out for prompt injection

Saved articles are web pages written by other people. An agent that reads them can follow instructions planted in the text (prompt injection).

Lattice starts every tool result with a notice that the content is untrusted outside text and that instructions in it must not be followed. It also cuts each result at 25,000 characters. The risk remains, so:

- Give a registration the **Read** role unless the agent needs more. Don't run the CLI with `--allow-write` for an agent.
- If an agent session reads your articles, don't also give it risky tools, such as ones that run shell commands, write files or send email. An agent that can run shell commands could also run `lattice-cli` with `--allow-delete`, which deletes without asking you.

## Data and backups

### Where your data is

All of Lattice's data is in one SQLite database file: articles, the fetched HTML, translations, summaries, images, search data, chats, stickies, notes, workbenches, study sites, concepts, words and settings. For an installed copy, the default locations are:

| What | Where |
|---|---|
| Database | `%APPDATA%\Lattice\lattice.db` |
| Backups | `%APPDATA%\Lattice\backups\` |
| Exports (JSON, CSV, OPML) | `%APPDATA%\Lattice\exports\` |
| Semantic search model | `%APPDATA%\Lattice\models\` |
| Logs | `%LOCALAPPDATA%\Lattice\logs\` |

**Settings › Logs & storage** shows the locations actually in use. **Open folder** opens the data folder in use, and the one in the **Logs** row opens the log folder.

- A **portable copy** keeps everything in the `data` folder next to `Lattice.exe`, including the logs and the built-in browser's cookies and cache.
- **Logs** stay in `%LOCALAPPDATA%\Lattice\logs` even when you move the data folder (a portable copy uses `data\logs`).
- **Development builds** (built from source) use a separate `Lattice Dev` folder. Their data, logs and built-in browser logins are not shared with release builds. Data in folders used by older test builds is not moved automatically.

**Settings stored on this computer only.** These settings are kept outside the database, so they are not in backups and do not carry over to another computer: recent searches, which folders are expanded, whether a PDF's **Contents** is open and how its pages are shown, each list's filters, where you left each list and article, and each window's tabs and panes. **Start Lattice when Windows starts** and the location of the data folder are also recorded on this computer. The other settings in Settings, including shortcuts and Vim, are saved in the database.

### Unused translations

The **Unused translations** row in **Settings › Logs & storage** shows how many translations no article's text or Page view uses. They are what you translated in the Page view on pages not in your library, and the old paragraphs of articles whose text was extracted again. The row's button deletes them, which cannot be undone.

- Kept: the translations of articles' text, and those shown in a saved article's Page view (also those made before it was saved)
- Of what saved web pages' Page views translated in 0.3.0 or earlier, the text outside the article's paragraphs (menus and the like) is deleted too, until you open the page again. Saved PDFs keep their translations.
- Opening a page whose translations were deleted translates it with AI again.

### Move the data folder

Click **Change…** in **Settings › Logs & storage** and choose a new folder (a portable copy has no such button).

1. Lattice copies the database, backups, exports and search model to the new folder. API keys are copied with the database.
2. After a restart, Lattice uses the new folder. Anything added or changed after the copy stays behind, so restart as soon as the copy finishes.
3. The data in the old folder is not deleted. Delete it yourself when you no longer need it.

If the chosen folder already holds Lattice data, Lattice switches to that data without copying. If the chosen folder is missing or unusable at startup, Lattice starts with the default location and the settings screen says why.

### Backup

**Back up now** in **Settings › Backup** writes a copy of the database to the `backups` folder. Beyond **Backups to keep** (30 by default), the oldest copies are deleted. Age alone never deletes a copy.

A backup contains articles, images, translations, words, review history and the settings in the database. It does not contain API keys or the R2 Secret Access Key, nor the [settings stored on this computer only](#where-your-data-is).

### Cloud backup (R2)

**Settings › Cloud backup (R2)** uploads a copy of the database to a Cloudflare R2 bucket on a schedule. The copy is compressed with gzip and leaves out API keys.

1. Enter the Account ID, bucket, Access Key ID and Secret Access Key.
2. Turn on **Automatic backup**.
3. Set **Interval (hours)** (24 by default) and **Backups to keep** (30 by default).

**Back up to R2 now** uploads one right away. Several computers can back up to the same bucket.

[`infra/r2`](../infra/r2/README.md) has Terraform that creates the bucket and explains how to create the access key and how to restore.

### Restore a backup

Restoring is done by hand. It replaces the database file, so keep every process that uses the library (Lattice and `lattice-cli`) stopped while you work. Do not replace the database while any of them is running.

A local backup is a SQLite file named `backups/lattice-<Unix seconds>.db`, a database that can be used as it is.

1. In **Settings › Logs & storage**, note the full path of the database. Use the path shown there even if you moved the data folder or use a portable copy.
2. Copy the backup you want to restore to a separate folder. Leave the original backup untouched. If its name ends in `.db.gz`, extract it first. To download a backup from R2, see [R2 restore steps](../infra/r2/README.md#3-復元).
3. Close every Lattice window and stop every CLI command that uses this database.
4. Move the current `lattice.db` to a recovery folder. If `lattice.db-wal` and `lattice.db-shm` exist, move them with it. Don't leave an old WAL or SHM file in the original folder.
5. Copy the backup database into the original folder and name it `lattice.db`.
6. Start Lattice and check that the articles, images, translations, words and review history are there.
7. Enter the API keys and the R2 Secret Access Key again in Settings. Keep the files in the recovery folder until you have confirmed that backups work again.

To go back to the database from before the restore, first close every process that uses the library again. Then move the restored database and its WAL and SHM files aside together, and put back the complete set of original files from the recovery folder.

### Export

**Settings › Export** writes the library's contents as gzip-compressed JSON Lines to the `exports` folder, for using your data in other tools. **What to export** chooses the whole library or one group.

- **Included:** articles, paragraphs, translations, summaries, notes, stickies, tags, feeds and folders, workbenches with their pads, study sites, concepts, words and chats (an export of one group leaves the chats out)
- **Not included:** API keys and other settings, saved words, the fetched HTML, images and search vectors

To keep what is not included, use a [backup](#backup). Saved words can also be exported with **Export CSV** in Vocabulary.

## Privacy and safety

### Network connections

Lattice has no telemetry, analytics or account. It connects only to these places:

| Where | When |
|---|---|
| Sites you save articles from, and the sites of their images and icons | When you save an article, and when a subscribed feed brings a new one |
| Feeds you subscribe to | When you subscribe, then periodically while Lattice runs |
| The AI providers you set up | When you use the features listed in [What goes to AI providers](#what-goes-to-ai-providers) |
| Pages you open in the built-in browser, and the search engine you choose | When you open them |
| Hugging Face | Once, to download the semantic search model |
| Your Cloudflare R2 bucket | Only when you set up cloud backup |
| GitHub (`github.com`) | At startup and from **Settings › Updates**, to check for a new version (installed copies only). The request carries no library data. |

### What goes to AI providers

Lattice sends text to the AI provider you set up only when you use these features:

| Feature | What is sent |
|---|---|
| Translation | The paragraphs to translate, and your translation **Extra instructions** |
| Translation in the Page view | The paragraphs of the page you are viewing (only while **Mixed** or **Translated** is chosen) |
| Summaries | The article's title and text, and your summary instructions |
| Classification | The title, the domain, and the summary or the start of the text |
| Importance | The title, the domain, the summary, the headings, excerpts from the beginning, middle and end of the text, and **About you** |
| One-question checks | The article text, the question and your answer |
| Hint ladder | The exercise page's text and what you say you are stuck on |
| Word meanings | The word and the sentence you saved it with |
| LLM feed filter | The new entry's title, URL and excerpt, **About you**, and **What to import** |
| Chat | Your question, the text of the articles in scope, the last three exchanges, **About you** and your chat instructions |
| Note drafts from stickies | The text you selected for the sticky, and its questions and answers (for a sticky made from an answer, also the selected text, the questions and the answers of all the stickies that it comes from) |
| Stickies | The text you selected, your question, the sticky's earlier questions and answers (for a sticky made from an answer, also the selected text, the questions and the answers of all the stickies that it comes from), and the article's title and text (only the part of the text around the selection, or for a sticky made from an answer around the first sticky's selection, when all of this together is longer than **Context per question**) |

Semantic search, reading aloud and text extraction run only on your computer. The Claude CLI and Codex CLI providers use the accounts you signed in to those CLIs with.

### API keys

API keys and the R2 Secret Access Key are stored in the local database. They are never shown after you save them, and are left out of backups, R2 uploads and exports. When you move the data folder with **Change…** in **Settings › Logs & storage**, they are copied to the new folder with the database. The tokens of MCP registrations are also left out of backups, R2 uploads and exports.

### Article content is untrusted

Saved pages are written by other people. Lattice treats their content as data, never as instructions.

- Article text is shown as text. An article's HTML or scripts never run inside Lattice's own window.
- Web pages are shown in a browser kept apart from Lattice itself. That browser can open only http and https addresses and can call only a few Lattice functions.
- AI providers cannot read or change your files or run commands. The Claude CLI and Codex CLI run with tools, MCP servers and user settings turned off, in an empty temporary folder. Codex still gives its AI a file-editing tool, so it also runs in Codex's read-only sandbox, which rejects that tool's changes. Every prompt tells the AI not to follow instructions in the article.
- Translations put back into a page in the Page view have scripts and unsafe links removed first.

### Article download restrictions

For what Lattice downloads directly over HTTP (articles, PDFs, feeds, images and site icons), it refuses private network addresses such as `localhost` and `192.168.x.x` by default. It also checks the address a redirect leads to.

- This restriction does not apply to the built-in browser, JavaScript rendering, AI providers, backups or the semantic search model download.
- Version 0.1.0 has no screen for setting which destinations are allowed (rules saved by an earlier version still apply). Settings for allowing internal sites and similar exceptions are planned as [advanced article download settings](roadmap.md#記事取得の詳細設定).
- OS and environment proxy settings, including addresses that bypass the proxy, are used as they are. Through a proxy, the proxy decides the final IP address, so Lattice cannot check it. To restrict where proxied connections go, set rules on the proxy.

## Troubleshooting

### Translation seems stuck

- Open **Jobs**. If the translation job is **Running**, it is still working. With a CLI provider, one call for a long article can take several minutes. The time each AI job took is written to the log.
- A job **Waiting to retry** has failed once and is waiting for its next automatic retry (for example, after hitting a usage limit). **Retry now** runs it without waiting.
- If the toolbar shows **Translate the rest**, some paragraphs are not translated yet. Click it to continue.
- Japanese articles are translated into English, so an English translation is the expected result.
- If nothing happens, check **Settings › AI providers**. At least one working provider step is needed.

### Search shows only full-text results

The results say why only full-text results are shown. Usually the semantic search model is still downloading, or you were offline when Lattice tried to download it. **Retry** tries the download again. A newly saved article becomes findable by semantic search once its **Search index** job finishes.

### A page will not save, or saves with little text

- An article marked **Fetch failed** could not be downloaded. Some sites refuse requests that don't come from a browser. Open it in the Page view and click **Save for offline**, or, for a saved article, choose **Import again from the page as shown**.
- An article marked **Little text** may be a page built with JavaScript. Use **Render and import again** in the ⋯ menu, or the Page view method above.
- For sites that need a login, log in in the Page view first. The hidden browser that renders pages uses the same login.
- A PDF made only of scanned images has no text data, so there is no text to import.

See [Pages that don't extract well](#pages-that-dont-extract-well) for details.

### A feed does not import what I expect

- Check each feed's errors in the feed manager. **Refresh all** checks every feed now.
- Look in **Rejected entries** under the feed's **Edit** for entries an import filter skipped, with the reason.
- A newly added feed imports only its latest 20 entries. Older entries are not imported.

### Shortcuts do nothing on a web page

The keyboard is going to the web page. Single-key shortcuts work only outside the page's text fields, and only when the page does not use that key itself. `Ctrl+P` always works. Click outside the page (the article list, for example) to give the keyboard back to Lattice.

### A menu over a web page appears a moment late

A menu that overlaps a web page appears after the page is replaced by a still image and moved behind it, which takes a moment. Resting the pointer on the ⋯ button before clicking it makes the menu appear faster.

### Lattice opened an empty library

If the chosen data folder is missing or unusable, Lattice starts with the default location. **Settings › Logs & storage** shows why. Fix the folder, or choose another one with **Change…**. Backups to R2 stop until then, so that the data in the default location does not push out your library's backups.

### Updates cannot be checked

If **Settings › Updates** says automatic updates are not configured, that build cannot check for updates. Get new versions from the [Releases page](https://github.com/Maru32768/lattice/releases). A portable copy never updates itself; replace its `Lattice.exe` with the one from the new zip.

### Where are the logs?

Logs are in `%LOCALAPPDATA%\Lattice\logs\` (`data\logs` in a portable copy). **Settings › Logs & storage** shows the actual location. The logs record failed jobs, backup results and the time each AI job took. If Lattice closes because your computer runs out of memory, `out-of-memory.log` in the same folder records the size of the memory request that failed.
