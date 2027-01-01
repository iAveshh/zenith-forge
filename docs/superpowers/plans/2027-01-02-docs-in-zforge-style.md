# Docs in zforge's own style: plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** the docs describe what zforge does today, in zforge's own look, and gain three things: a technical overview, best practices and a detailed architecture picture.

**Asked for by the owner on 2027-01-02:** redo the docs; a technical doc on features and technical depth; best practices; a detailed architecture diagram; zforge's logo and colors; then an independent check by Opus 5.6 on high effort. Merging needs their own yes.

**How it is built:** Sonnet agents write and draw, an Opus agent plans and reviews, and at the end a separate Opus agent that wrote none of it checks every page against the code.

## Rules for every page

- The code on `main` is the truth. Check every command, label, file, default, number and message against `src/`, `core/` or a run of the CLI. Where a page and the code differ, the code wins.
- Measured results come only from the files in `acceptance/`, with the limits that stand there. Nothing is called proven on real GitHub that `docs/status.md` does not list so.
- Short, simple English. Sentences under about 20 words. Say "you". One page answers one question and starts with the answer. No long dashes, no slogans, no "simply" or "just", no sales words. Explain a word the first time it is used.
- zenith-forge is the product, repository and package; `zforge` is every part (`test/old-name.test.ts`).
- No history on user pages: no dates, pull request numbers or row ids. What is proven lives in `docs/status.md`.
- The repository is public: no client, employer, e-mail address, Jira site or private plan.
- No fact that a user needs gets lost, and no safety limit gets softer.
- Every link resolves, anchors too. **Old addresses stay good:** printed messages of released versions link to `docs/<page>.md#<heading>` on `main`. When a section moves, its old heading stays with one or two sentences and a link.

## Look

- Colors, from the logo: navy `#16283F`, ember `#E8743B`, cream `#F4F1EA`, plus white and tints of navy. Nothing else.
- Navy is zforge's own code, ember is a person's decision, cream and white are the agents' work.
- Ember text on white is too weak to read: letters are navy, ember is for lines, rings and marks.
- Pictures have a white background, are drawn by `scripts/draw-architecture.mjs`, and use IBM Plex (SIL Open Font License) and Lucide icons.
- Each page for readers starts with the same small header: the logo and links to the main pages.

## Page map

| Page | What changes |
|---|---|
| `README.md` | banner, new picture, shorter |
| `docs/README.md` | new: the front page of the docs, by reader and question |
| `docs/technical-overview.md` | new: features, architecture, trust model, records, tests, limits |
| `docs/best-practices.md` | new: how to get good results and stay safe |
| `docs/how-it-works.md` | new picture, today's features |
| `docs/daily-use.md` | shorter: the day's work only |
| `docs/guides/small-tickets.md`, `merge-line.md`, `numbered-files.md`, `security-scan.md` | new, moved out of `daily-use.md` |
| `docs/security.md`, `docs/get-started.md`, `docs/troubleshooting.md`, the other guides | checked against the code, header |
| `docs/maintainers.md`, `docs/handoff.md`, `docs/status.md`, `docs/third-party.md`, master plan | pointers, font licence |

## Tasks

- [x] **1. Pictures.** `architecture-light.svg` (overview), `architecture-detail.svg`, `banner.svg`.
- [x] **2. Split `daily-use.md`** into the four guides.
- [x] **3. Best practices.**
- [x] **4. Technical overview.**
- [x] **5. README, docs front page, how it works, headers, the other pages.**
- [x] **6. Maintainer pages.**
- [ ] **7. Independent check** by Opus 5.6 on high effort; repairs; second look at the repairs.
- [ ] **8. Full tests**; pull request.
