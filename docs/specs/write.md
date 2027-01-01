# Write

A tab for drafts of your own, with an assistant beside them, in which you can always see who wrote what, what was changed or taken out, and whether you asked for it.

The problem it answers: when a model edits a text, people check what they asked for and miss what changed elsewhere, and removed text leaves no trace at all. So every change is a recorded step by someone, marked beside the text, with the request it came from, and each can be put back on its own.

## What you see

| Part | What it does |
| --- | --- |
| Draft | An editor with headings, lists, quotations, bold, italics and underline. Your typing is yours, also in the middle of a sentence the assistant wrote. Text of twelve words or more pasted from outside counts as brought in (grey), since the page cannot know who wrote it |
| Who wrote what: Off, Margin, Highlights | Margin is the default. A purple bar: written by AI. A striped bar: a line you share. A red triangle: text was removed here. Highlights colours every word. A "?" marks a change that was not asked for |
| An opened marker | Opens in place, as many at once as you like: the old and the new text, your request in your own words, the assistant's reason, the second reader's note, and buttons to put it back or keep it |
| Donut | The share of letters by AI, by you and brought in. It does not count what was removed, and says so |
| Assistant | Ask for a change or a question; select text first to ask about those words only. "May remove passages" can be switched off. The padlock in the toolbar keeps the passage the cursor is in from being changed by the assistant |
| Cards under an answer | At most three things the second reader thinks deserve a look: View, Put it back, Let it stand. They say what happened, never that it was wrong |
| History | One column for each step: words added above the line, removed below. Choose one to read the draft as it was then, and go on from it if you like (Ctrl+Z undoes that too) |

## Two ways to get help

1. **In the page**, with `ANTHROPIC_API_KEY` on the site (`/api/write-assist`). The model works on a copy of the draft, block by block, with tools to replace, insert, remove and search your library. The draft changes once it has finished. What you typed in the meantime stays: where you both changed one passage, yours stands and the page says so.
2. **Claude in your project**, with `lit write` (skill: `skills/lit-write`). It makes the same kind of edit, and the open page shows it within about 15 seconds.

Library search runs in the browser over the papers the viewer has loaded, with your highlights and comments on them. Screening candidates are left out. The assistant is told to cite only what the search returned or the draft already cites.

### The second reader

After each set of changes a second request, with a prompt of its own, gets your request and the changes, and not what the first assistant said about them. It says for each change whether the request asked for it. That is a model's reading and can be wrong, in both directions: a change with no mark is not a change that was approved.

## How it is kept

Tables `write_docs` and `write_steps`, made on first use. The shared code is `packages/core/src/write.ts`.

- A draft is a flat list of blocks (a heading, a paragraph, a list item, a quotation), each with an id and runs of text with an author: `you`, `ai` or `src` (brought in).
- A step is what one party did at one time: the order of the blocks before it, and each changed block before and after. Undoing steps from the end gives any earlier version, so versions are not stored. Your own typing is one step until a pause of ten minutes.
- When the assistant rewrites a sentence, only the words that differ become its own. Formatting alone changes nobody's authorship.
- A save names the revision it was made from. If the draft was saved elsewhere since, the save is refused, and the page makes its steps again on top of what is there. What the database has not confirmed is also kept in the browser.
- A removed draft is marked, not deleted. With no database, drafts stay in the browser.

Nothing here touches screening decisions, read depth, notes or Zotero.

## Cost and privacy

- Each request sends the draft, up to six earlier requests and replies, and what the library search found to the Anthropic API. Nothing is sent until you ask. Each request that changes something costs one more call, for the check.
- The default model is `claude-opus-5-6` (`WRITE_MODEL` changes it) at effort `low` (`WRITE_EFFORT`). That model needs an organisation with 30-day data retention; under zero data retention set `WRITE_MODEL=claude-opus-5-5`.
- Drafts can be read by whoever can open the site, like everything else in the viewer, so keep `VIEWER_PASSWORD` set. `SYNC_PASSCODE`, when set, guards saving and asking.

## Limits

- The share is by letters in the text as it stands. It says nothing about whose ideas they are.
- An assistant's turn must fit in the 60 seconds the site's functions may run, so it works in short turns. Ask for a long draft to be changed a section at a time.
- Citations are plain text, not linked to library records.
