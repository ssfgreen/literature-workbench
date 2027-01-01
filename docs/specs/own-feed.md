# The owner's feed: how it chooses

The Feed view of a project opens on the owner's own highlights and notes. This says what is in it, how a
day's set is chosen, and which numbers are guesses. The code is `apps/web/src/utils/feedRank.ts` (the
choice), `ownFeed.ts` (the items and their layouts), `ownFeedStore.ts` and `api/_routes/own-feed.js` (the
record), and `components/projects/OwnFeed.tsx`.

## What it is for

To bring what the owner marked back to them until it is known, in a small amount each day that ends. It
draws on spaced review (Nielsen, "Augmenting Long-term Memory"; Matuschak and Nielsen, "How can we develop
transformative tools for thought?"), on Matuschak's notes on spaced repetition used for prompts that are not
questions, and on putting passages from different works together. None of these tested bringing highlights
back, so the shape is borrowed and the numbers are not evidence.

## What is in it

- Every highlight of the owner, from an abstract, a full text or Zotero, with its comment.
- Each section of a note the owner wrote on a work of the list. A list that shares another's notes
  (`notes_from`) uses the same ids, so a section seen in one is seen in both.
- The same passage marked in two places comes once: the one with a comment, else the newest.
- Highlights on papers outside the list come too, with a low priority, unless a section is open.
- Nothing an agent wrote. The notes on the reading list (`reading_list.note`) are left out, because most of
  them were written by agents and the table does not say which.

## The score

`score = 0.35 importance + 0.30 timing + 0.20 novelty + 0.05 taste + 0.10 chance`, each from 0 to 1, over the sum of the weights. The
owner can move the five weights in the page; they are kept in that browser.

- **Importance**: 0.5 for the work's priority in the list (key 1, full 0.75, skim 0.45, cite 0.3, aside 0.15,
  off the list 0.05), 0.2 for the type (Use 1, Claim and Doubt 0.8, Framing, Link and Question 0.7,
  Concept 0.6, grey 0.5; Doubt on a work argued against 1), 0.15 for a comment, and 0.15 for words in common
  with the list's brief and its reason for having the work, full at 6 words.
- **Timing**: a new item starts at 1 and falls by half every 7 days towards 0.4. One that is due back starts at
  0.6 and rises to 1 as it gets overdue.
- **Novelty**: 1 less its likeness (shared words over all words, and 0.15 for the same paper) to what was shown
  in the last 14 days or picked already today.
- **Taste**: 0.5, and a quarter up or down for each More or Less on the same theme or keyword.
- **Chance**: fixed for an item on a day.

## When an item comes back

Seen once it comes back after about 7 days, then 21, 60 and 180, each up to 15% earlier or later. More and
opening the passage keep the wait as it is, Less skips a step, Had forgotten goes a step back, and a Memory
prompt written from it sends it to the longest wait. Hidden items stay away. An item counts as seen when half of
it has been in view for 1.2 seconds.

Only earlier days count, so today's set does not change under the reader. Hiding is the exception. A reload can still
give another set when there is something new to choose from: a highlight or note made today, or a prompt reviewed.

## The day's set

20 items, then 10 more each time they are asked for. They are picked one at a time by score, with at most 3 from
a paper, at most 4 sections of notes and 1 per paper, at least 6 new, 6 returning and 2 from less important works,
where there are that many. Nearly the same passage of one paper comes once. Up to two pairs of different papers on
one thing are put side by side. Neighbours differ in paper and in layout where they can.

From the third showing on, a highlight with a comment hides the comment (every other time, the quotation) behind a
tap, so that there is something to recall. A switch in the page turns this off.

## Memory

Write a prompt from a card opens the Memory composer as it is anywhere else. The feed reads two things of a prompt:
that a highlight has an active one, and the day it is due. The highlight stays away from 3 days before that
day until the prompt has been reviewed, since seeing the passage just before would turn recall into recognition, and once shown it otherwise waits the
longest interval. How a review went is never read, and nothing is written to Memory (docs/specs/memory.md, section 3,
rule 4). It is on to begin with, and a switch in the page turns it off.

## What is a guess

Nearly all of it: the weights, the waits, 20 a day, the limits, the fortnight, and the likeness that is counted in
words and not in meaning. The limit on notes was added after a first run on a real library, where 12 of 20 items were
notes. All of these are in `FEED_DEFAULTS`. The record keeps what happened and not the scores, so a new way of choosing
can be tried on the same history.
