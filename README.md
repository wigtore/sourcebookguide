# Sourcebook Study

A phone-friendly study site for the CA Peace Officer Legal Sourcebook. It's built from paraphrased study guides for Chapters 2–17, not CopWare's text.

- **Search** every chapter by keyword, statute number, or "exact phrase". You can filter by chapter, and results open at the matching section with the search terms highlighted.
- **Read** chapters with a contents menu, find-in-chapter, adjustable text size, dark mode, and the color-coded example boxes.
- **Save** sections with ★ so you can come back to them. The bookmark button on every chapter and policy saves your exact spot, and quiz questions can be bookmarked too. Everything is listed under **Saved**, and **syncs across your devices** (see below).
- **IPD Policy Manual (2026):** the 194 highlighted policies, each with a Key Points tab and a Detailed tab, grouped by manual chapter. You can filter by number or title, save policies with ★, and run a quiz on a single policy. Policies are included in search (use the "Policy Manual" filter to search only policies), and both Policy Manual PDFs (Key Points, plus Detailed with practice questions) are on the PDFs page.
- **Peace Officers' Bill of Rights (POBR):** Gov. Code 3300–3313 in plain language, with examples, memory hooks, scenario drills, a quiz and a PDF.
- **Quiz** with 892 questions: 290 from the Legal Sourcebook, 553 from the Policy Manual and 49 on POBR. Pick a source (Sourcebook, Policy Manual, POBR or all) and filter by chapter. You can also review the questions you missed.
- **Audio guides:** 16 Sergeant's Study Hour episodes (about 2 hr 50 min). The player keeps going while you browse and has 15-second back / 30-second forward buttons and 0.75×–2× speed. It remembers your place in each episode, can auto-play the next chapter, and works with lock-screen controls. All episodes, including the 16 Legal Sourcebook episodes, can also be watched: slides drawn from the study guides advance with the audio and highlight each point as it's discussed.
- **PDF guides:** the printable study guide for every chapter, which you can open or download.
- Each chapter page has **Listen** and **PDF** buttons at the top.
- The site remembers where you left off reading.

## Sync across devices

Saved sections, policies, reading spots, bookmarked quiz questions, missed questions, audio positions and where you left off all sync to every device you unlock with the password. The ☁ dot in the top bar shows the status: green means synced, yellow means syncing, and red means offline (changes are kept on the device and sync later).

- `netlify/functions/sync.mjs` keeps one record in **Netlify Blobs**, Netlify's built-in storage. There's nothing to set up.
- Your browser encrypts the record with your password's key **before** sending it, so Netlify only stores scrambled data. The record's ID is also derived from that key.
- When two devices change the same thing, the newest change wins.
- If you change `SITE_PASSWORD`, sync starts fresh. Open the site first on the device with the most saved items, and it uploads them.

## How the password works

`build.js` encrypts all the content with your password (AES-256-GCM, with the key derived using PBKDF2). The deployed site only contains `data.enc.json`, which can't be read without the password. The PDFs and MP3s are encrypted the same way, into `public/m/*.enc`. Your browser decrypts everything after you log in. "Remember on this device" keeps the derived key in that browser until you tap the lock icon (⏻).

**Keep the GitHub repo private.** The `content/` folder holds the plain-text study guides.

## Deploy (GitHub + Netlify)

1. Create a **private** GitHub repo and upload everything in this folder. The `public/` folder isn't needed.
2. In Netlify, go to **Add new site → Import an existing project** and pick the repo. The build settings come from `netlify.toml`: the build command is `node build.js` and the publish directory is `public`.
3. In Netlify, open **Site configuration → Environment variables** and add `SITE_PASSWORD` with your password (8 characters or more).
4. Deploy, then open the site URL on your phone and choose **Add to Home Screen**.

**Changing the password:** update `SITE_PASSWORD` in Netlify and redeploy. Every device will then ask for the new password.

## Run locally

```bash
SITE_PASSWORD="your password" node build.js
cd public && python3 -m http.server 8000
# open http://localhost:8000
```

## Uploading to GitHub

The `media/` folder is about 87 MB: 16 MP3s, each under 9 MB, and 16 PDFs. That's well within GitHub's limits, so you don't need Git LFS. The GitHub website lets you upload up to 100 files at a time by drag-and-drop, so it's easiest to upload in two batches (everything except `media/`, then `media/`). GitHub Desktop or `git push` also work.

## Unencrypted build (optional)

`node build.js --plain <folder>` writes an unencrypted copy of the site (`data.json`, `pdf/` and `audio/`) for hosts that already restrict who can open it. The page needs `window.SB_PLAIN = true` set before `app.js` loads.

## Editing content

- **Chapters:** `content/chapters/chNN.html`. Use `<h2>` and `<h3>` for sections; they become the contents menu, the search sections and the bookmarks. For example boxes, use `<div class="ex ok">` (upheld), `<div class="ex bad">` (unlawful), and `<div class="ex">` (illustration), each with `<b class="t">Label</b>` inside. Use `<div class="key">` and `<div class="tip">` for callouts.
- **Quiz:** `content/quiz_*.json`. Each question looks like this, where `c` is the index of the correct answer in `a` (starting from 0):
  `{ "ch": 12, "q": "Question", "a": ["A","B","C","D"], "c": 1, "why": "Explanation" }`

- **Audio & PDFs:** `media/audio/chNN.mp3` and `media/pdf/chNN.pdf`, listed in `content/media.json` with the duration in seconds and the page count.
- **Other guides:** list them in `content/guides.json`, with the text in `content/guides/<slug>.html` and the PDF in `media/pdf/`.

Commit your changes and Netlify rebuilds the site automatically.

---
Personal study aid. The content is paraphrased and condensed, with citations omitted. Check the full CopWare Sourcebook and your agency/DA guidance before relying on it in the field or in court.
