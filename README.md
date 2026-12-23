# GenAI Browser Tool

[![CI](https://github.com/aaron-seq/GenAI-Browser-Tool/actions/workflows/ci.yml/badge.svg)](https://github.com/aaron-seq/GenAI-Browser-Tool/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**Ask a long page a question, then check the answer against excerpts from the page itself.**

A Chrome extension for people who read long articles and documents. It summarizes
the page you are on, answers questions about it, and turns it into a study guide
or a quiz. You bring your own Anthropic (Claude), OpenAI or Google (Gemini) API
key. Page text goes straight to the provider you choose, and only when you ask for
something. There is no server in between and no telemetry.

[Install](#install) · [First summary](#first-summary) · [What it does](#what-it-does) · [Your data and key](#your-data-and-key) · [Known problems](#known-problems) · [Troubleshooting](#troubleshooting) · [Contribute](#contribute)

![The reading workspace with an answer in the chat and the matching passage from the document open underneath](docs/product/images/learning-workspace.png)

_The reading workspace. The reply in this picture is a test response, so it shows
the interface and not the quality of a real AI answer._

## Install

You need:

- **Chrome 140+** on a computer.
- **An API key** from one provider: [Anthropic](https://platform.claude.com/docs/en/get-api-key),
  [OpenAI](https://help.openai.com/en/articles/4936850-where-do-i-find-my-openai-api-key)
  or [Google](https://ai.google.dev/gemini-api/docs/api-key). The provider may
  charge you for what you use.

There is no Chrome Web Store listing and no packaged release yet
([#59](https://github.com/aaron-seq/GenAI-Browser-Tool/issues/59)), so you load
the folder yourself. There is nothing to build.

1. [Download the ZIP](https://github.com/aaron-seq/GenAI-Browser-Tool/archive/refs/heads/main.zip)
   and unzip it somewhere permanent. Chrome runs the extension from that folder.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Choose **Load unpacked** and pick the folder that contains `manifest.json`.
   The extension's Settings page opens by itself.

To update later, replace the files in that same folder, then press the reload
button on the extension's card at `chrome://extensions`.

## First summary

1. In Settings, choose your provider, paste its key, and click outside the box.
   "Settings saved" appears. **Test connection** checks the key with one small
   request, which may use a little credit.
2. Open an article. If its tab was already open when you installed the extension,
   reload the tab first.
3. Click the puzzle piece in Chrome's toolbar, then **GenAI Browser Tool**. You
   should see the article's title and word count.
4. Choose **Generate summary**.
5. Open **Chat** and ask a question. Under the answer is a line such as
   "3 of 42 passages used". Open it and compare the excerpts with the answer.

The gear button opens Settings again. **Open workspace** gives you the same tools
in a full tab, where you can also import a file.

## What it does

- **Summary:** key points, TL;DR, executive or technical, in three lengths.
- **Chat:** answers from up to six passages of the document, with an excerpt of
  each one under the answer. **Study guide** and **Quiz me** are one click.
- **Import:** `.txt` and `.md` files of up to 2,000,000 characters, in the workspace.
- **Translate and analyze:** ten languages, plus key insights, names and places,
  topic tags and sentiment.
- **Memory:** your latest summary and up to 30 chat exchanges come back when you
  reopen the same page, as long as its text hasn't changed.
- **Quick actions:** right-click a page or a selection, or press `Ctrl+Shift+S`
  (`Command+Shift+S` on a Mac) for a short page summary. Read
  [Known problems](#known-problems) first.
- **Without a key:** word count, reading time, readability, page links, and a JSON
  export of your settings and history.

Each provider has a default model, and Settings lets you type a different one.
See [how the defaults were chosen](docs/product/RESEARCH.md#provider-selection).

<details>
<summary><strong>Limits on long documents</strong></summary>

- **Summaries** cover the first eight sections of up to 24,000 characters each.
  That can take nine AI requests, before any retries. The result tells you when
  text was left out.
- **Chat** searches the whole document, but by matching words. It can miss
  synonyms, struggle in some languages, and fall short on questions that need
  every chapter.
- **Translation, the AI analyses, right-click actions and the shortcut** use the
  first 24,000 characters
  ([#17](https://github.com/aaron-seq/GenAI-Browser-Tool/issues/17)).
- **PDF, EPUB and scanned pages** aren't supported yet
  ([#26](https://github.com/aaron-seq/GenAI-Browser-Tool/issues/26)).

</details>

<details>
<summary><strong>How it compares with three similar extensions</strong></summary>

|                         | GenAI Browser Tool                                                         | [Page Assist](https://github.com/n4ze3m/page-assist) | [ChatGPTBox](https://github.com/ChatGPTBox-dev/chatGPTBox) | [Nanobrowser](https://github.com/nanobrowser/nanobrowser) |
| ----------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------- |
| Made for                | Checking answers about one long text                                       | A sidebar and web UI for local AI models             | AI chat and text tools on any page                         | Doing tasks for you across tabs                           |
| Excerpts with an answer | Yes                                                                        | Not mentioned                                        | Not mentioned                                              | Not mentioned                                             |
| Local models            | Not yet ([#63](https://github.com/aaron-seq/GenAI-Browser-Tool/issues/63)) | Yes                                                  | Yes                                                        | Yes                                                       |
| Install from a store    | Not yet                                                                    | Chrome, Edge, Firefox                                | Chrome, Edge, Firefox                                      | Chrome                                                    |
| License                 | MIT                                                                        | MIT                                                  | MIT                                                        | Apache 2.0                                                |

_From each project's README on 23 December 2026. "Not mentioned" means the README
doesn't say, not that the feature is missing._

</details>

### What happens when you ask a question

```mermaid
sequenceDiagram
    actor You
    participant Ext as Extension
    participant Page as Open page
    participant AI as Your AI provider

    You->>Ext: Open it on an article
    Ext->>Page: Read the text
    Page-->>Ext: Title, headings and text
    Note over You,Page: Nothing has left your browser yet
    You->>Ext: Ask a question
    Ext->>Ext: Find up to 6 matching passages
    Ext->>AI: Question, recent chat and those passages
    AI-->>Ext: Answer
    Ext-->>You: Answer with an excerpt of each passage
```

Each excerpt is part of a passage the AI was given. It doesn't prove that the
answer is right, so read it before you rely on the answer.

## Your data and key

> [!WARNING]
> Your API key is kept in Chrome's sync storage, which is not encrypted. If
> Chrome Sync is on, the key is copied to your other signed-in browsers. Use a
> key with a spending limit, and revoke it if someone else gets into your browser.

- **What is sent:** chat sends your question, the last few messages and the
  passages it found. The other AI tools send the text they work on. Every request
  to a provider is made in one file,
  [`providers/ai-client.js`](providers/ai-client.js), so you can check.
- **What is saved:** up to 1,000 summaries and 500 chat exchanges stay in this
  browser, with short page excerpts, and are cleared after 90 days. To stop
  saving, turn off **Save summaries and chats locally** under **Features** in
  Settings. That doesn't delete what is already saved. **Clear this chat** deletes
  the current document's chat.
- **What an export holds:** your settings and saved text, without your API keys.
- **Page access:** Chrome lists this extension as able to read every website,
  because its page reader loads on every page. The reader only answers the
  extension, and it never changes a page.
  [#56](https://github.com/aaron-seq/GenAI-Browser-Tool/issues/56) plans to load
  it only when you ask.

More detail is in [security and data handling](docs/SECURITY.md).

## Known problems

- **The icon files are damaged.** The toolbar may show a plain letter instead of an
  icon. Results from right-click actions and the shortcut may never appear, because
  they arrive as a desktop notification that needs the icon. The AI request is
  still made, and the provider may charge for it. Use the popup or the workspace
  instead.
- **Long replies can be cut off without a warning.** When the AI reaches its length
  limit, the extension shows what arrived as if it were complete. If a summary
  stops mid-sentence, choose a longer length. If a translation does, import a
  shorter part of the text.

## Troubleshooting

| What you see                       | What to do                                                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| "No API key", 401 or 403           | In Settings, check the chosen provider, its key and the model name, then use **Test connection**.                              |
| 429, or the provider is busy       | Check your quota with the provider. The extension has already tried up to three times.                                         |
| "Cannot read this page"            | Reload the tab. Chrome's own pages, the Chrome Web Store and PDF files can't be read.                                          |
| A right-click action shows nothing | See [Known problems](#known-problems). Also check that notifications are on, both in Settings and for Chrome on your computer. |
| Your earlier chat is gone          | The page's text or address changed, so it counts as a new document.                                                            |
| Settings can't load                | Reload the Settings page. Your saved choices haven't been changed.                                                             |
| An update doesn't show             | Reload the extension at `chrome://extensions`, then reload the page you're reading.                                            |

Still stuck? [Open an issue](https://github.com/aaron-seq/GenAI-Browser-Tool/issues),
and leave out your API key and any private page text.

## Contribute

You need Git, npm 10 or newer, and Node.js 22 or 24. Node.js 20.19 is the minimum.

```bash
git clone https://github.com/aaron-seq/GenAI-Browser-Tool.git
cd GenAI-Browser-Tool
npm ci
npm run verify
```

`npm run verify` runs the linter, the format check, the type check and the unit
tests. The browser tests load the real extension with made-up AI replies, so they
need no API key:

```bash
npx playwright install chromium
npm run test:e2e
```

On Linux, use `npx playwright install --with-deps chromium` if system packages are
missing.

- **Where to start:** [good first issues](https://github.com/aaron-seq/GenAI-Browser-Tool/labels/good%20first%20issue)
  and the [contributing guide](CONTRIBUTING.md).
- **How it fits together:** the [development guide](docs/DEVELOPMENT.md) has the
  architecture and a map of the source files.
- **Security problems:** please [report them privately](docs/SECURITY.md#reporting-a-vulnerability)
  and not in an issue.

[MIT license](LICENSE) © Aaron Sequeira
