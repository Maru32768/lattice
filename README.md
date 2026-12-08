**English** | [日本語](README.ja.md)

# Lattice

Lattice is a Windows app for collecting technical articles, reading them with translation, and searching them later. It keeps each article's text and images on your computer, so you can still read an article after the original page is gone. Translations, summaries and answers to your questions come from the AI you choose: the Claude or Codex CLI, or the OpenAI, Gemini or Anthropic API.

![Lattice showing a Rust Blog post in the Page view, with about 40% of the text in Japanese and the rest in English](docs/images/main_image.png)

<sub>The page shown is [Announcing Rust 1.99.0](https://blog.rust-lang.org/2026/10/01/Rust-1.99.0/) from the Rust Blog.</sub>

## Read with partial translation

Lattice's main feature is partial translation: you translate part of an article and read the rest in the original.

Choose **Mixed** in the toolbar and set how much to translate, for example 70%. That share of the sentences is shown in Japanese and the other sentences stay in English. The share moves in steps of 10%; the lower it is, the more you read in English. When an English paragraph is hard to follow, switch just that paragraph to the translation. The other way round, hold the pointer over a translated sentence to check the original.

This works both in the Reader, which shows the saved text, and in the Page view, which shows the original web page. Japanese articles work the other way: Lattice translates them into English and mixes them the same way. You can also read a whole article in the original or entirely translated.

This way of reading is inspired by [Mazelingo](https://github.com/Yeq6X/mazelingo). The code that decides which units to translate and the code that shows translations on top of web pages are adapted from Mazelingo.

## What it does

- **Collect.** Add articles in any of these ways: paste a URL, save the page you are viewing in the built-in browser, subscribe to RSS / Atom feeds, or import bookmarks, URL lists, Markdown, PDF papers and EPUB books. Pages that build their text with JavaScript are rendered before Lattice extracts it. Feeds can have filters that choose which entries get imported.
- **Read.** The Reader shows the extracted text and the Page view opens the original page; both support the partial translation above, and the Reader can also put each translated paragraph beside its original. The AI also writes summaries. Articles open in tabs, which you can split into panes or move to their own windows.
- **Organize.** The AI adds tags (you can change them later). It also rates how important each article is to you, given your interests. You can also gather articles into your own workbenches, register documentation and exercise sites as study sites that keep each page you read, and narrow the list by stacking conditions such as tag, source and unread.
- **Search and ask.** Search matches both keywords and meaning, so a Japanese query finds the matching passage in an English article. Ask a question in a chat tab and the AI answers only from your saved articles. Click a citation in the answer to jump to the paragraph it relied on.
- **Learn.** Keep technical concepts and unknown English words, each with where you met it, and export the words to Anki. Each is reviewed when you meet it again in your reading, not by a daily quota. A one-question check at the end of an article and a hint ladder on exercise sites help you test what you understood.
- **Keep your data.** All data is in one SQLite file. Lattice can back it up on your computer, back it up automatically to Cloudflare R2, and export it as JSON.

## Install

Lattice runs on Windows 11. Download one of these from the [Releases page](https://github.com/Maru32768/lattice/releases):

- **Installer** (`Lattice_x.y.z_x64-setup.exe`): the usual choice. Lattice can update itself when a new version comes out. The installer also installs the Microsoft Visual C++ runtime if it is missing, which may ask for administrator approval.
- **Portable zip**: unzip it anywhere and run `Lattice.exe`. All data is stored in a `data` folder next to it. It does not update itself.

The first time you run the installer or `Lattice.exe`, Windows may show "Windows protected your PC", because Lattice is not yet signed with a publisher certificate. Make sure you downloaded it from the Releases page above, then click **More info** and **Run anyway**.

Lattice needs WebView2, which comes with Windows 11. With the portable zip, install WebView2 and the Microsoft Visual C++ x64 runtime yourself if they are missing (the bundled CLI needs the same runtime). Microsoft's [latest supported Visual C++ Redistributable](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist?view=msvc-170#latest-supported-redistributable-version) page has the runtime.

To build from source, see the [developer guide](docs/development.md).

## Getting started

1. Open **Settings** with the gear at the bottom left, and set up at least one provider under **AI providers**. Translation, summaries, classification and chat need one. Saving, reading and full-text search work without one.
2. Press `Ctrl+P`, paste an article's URL and choose **Save to library (import)**. In Lattice, the library is the set of articles you have saved.
3. Open the article from the list and switch between **Original**, **Mixed** and **Translated** in the toolbar. Switching to **Mixed** or **Translated** starts translating an article that is not translated yet.

To subscribe to a feed, use **Manage** next to **Source** in the sidebar. To import files, use the ＋ at the top of the navigation (**Add articles**).

## Learn more

The [user guide](docs/guide.md) explains every feature. Places you may want first:

- [Set up an AI provider](docs/guide.md#set-up-an-ai-provider)
- [Keyboard shortcuts](docs/guide.md#keyboard-shortcuts) (`Ctrl+P` opens the command palette; change keys in **Settings › Shortcuts**)
- [Data and backups](docs/guide.md#data-and-backups)
- [Privacy and safety](docs/guide.md#privacy-and-safety) (what is sent to AI providers)

## CLI and MCP

AI agents such as Claude Code and Codex can search, read and change your saved articles through the MCP server built into Lattice. To connect an agent, make a registration for it in **Settings › AI agents (MCP)**. For Claude Code and Codex, Lattice adds the registration to the agent's own settings. For another agent, copy the settings from the registration and paste them. With the bundled `lattice-cli.exe`, you can also search, read and change your saved articles from a terminal. Both the installer and the portable zip put it in the same folder as `Lattice.exe`.

Saved articles are web pages written by other people. An agent that reads them can follow instructions planted in the text. Before you connect an agent, read [CLI and MCP](docs/guide.md#cli-and-mcp) in the user guide. That section covers the commands, what each role allows and how to keep risky tools away from the agent.

## Development

To build, test or release Lattice, see the [developer guide](docs/development.md).

## License

MIT. See [LICENSE](LICENSE). Lattice includes code adapted from [Mazelingo](https://github.com/Yeq6X/mazelingo) and fonts under the SIL Open Font License; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
