# Tend the site: a content audit tool

Rates every page on your site against seven quality checks, splits the work into a tab for each team, and gives each page a recommendation to **keep**, **update** or **remove**.

The robot does the counting. You make the calls.

## How it works

1. **Site map in.** The audit reads your *Live site map* tab: the page URL, last edited date and who's responsible for publishing, editing and tracking.
2. **Automatic checks.** A script visits every page and rates what a machine can judge (see below). It runs on GitHub, so nobody has to leave a laptop open.
3. **Team tabs.** Pages are grouped by the *Responsible for tracking* column. Each team gets its own tab, with a plant that grows from seed to bloom as its pages are reviewed.
4. **Human review.** Open a page, check the automatic ratings, change any you disagree with, and rate the ones only a person can (like *Relevant*). Issues and recommendations are pre-filled from the checks. Edit them freely.
5. **Score and verdict.** Seven ratings of 1 to 5 make a score out of 35, which becomes a recommendation. You can always override it.
6. **Back to the sheet.** Export a CSV (or copy and paste) with every rating, issue, recommendation, reviewer and review date.

## What's automatic and what's your call

| Quality check | How it's rated | What the script checks |
|---|---|---|
| Relevant | Your call | Suggests a rating from traffic and engagement, if you add analytics |
| Error-free | Automatic | Broken links, missing images, repeated words, common misspellings, possible typos, placeholder and cut-off text |
| Informative | Partly automatic | Months since last edited, thin content, old years mentioned. Accuracy needs a person |
| Structured | Automatic | One H1, heading order, words per section, long paragraphs, lists on long pages |
| Tone of voice | Partly automatic | Jargon (your list, in `config.json`), passive voice, talking to "you", capitals, exclamation marks |
| Accessible and inclusive | Automatic | Reading ease, long sentences, missing alt text, vague link text like "click here", page language |
| Actionable | Partly automatic | Links, buttons and forms that start with an action verb. You decide if it's the right next step |

Every automatic rating is a starting point. Your rating always wins, and is marked with a dot in the list.

## How the verdict is worked out

| Verdict | When |
|---|---|
| Remove | *Relevant* is rated 1, or the page scores under 40% |
| Keep | The page scores 80% or more and no quality check is rated 2 or less |
| Update | Everything else |

Pages that don't load (a 404, say) are flagged **Check** so you can fix the site map. Change any of these numbers in `config.json` under `verdict`.

## Set it up (about 15 minutes)

1. **Make the repo.** On GitHub, create a new repository and upload this folder (or push it with git).
2. **Add your site map.** Either:
   - In Google Sheets, choose *File > Download > CSV* on the *Live site map* tab and save it as `data/site-map.csv`, or
   - Choose *File > Share > Publish to web*, pick the *Live site map* tab and CSV, and paste the link into `config.json` as `siteMap.csvUrl`. The audit then reads the latest version every time.
3. **Add analytics (optional).** Save a CSV with *Page URL, Total users, Engagement rate* as `data/analytics.csv`. See `data/analytics.example.csv`.
4. **Turn on the website.** *Settings > Pages*, source *Deploy from a branch*, branch `main`, folder `/docs`.
5. **Run the audit.** It runs by itself whenever `data/site-map.xlsx` or `data/site-map.csv` changes, and on the 1st of every month. To run it by hand, go to *Actions > Run content audit > Run workflow*, where you can audit one team or just the first few pages.
6. **Open the site** at the address GitHub Pages gives you, and start reviewing.

To run it on your own computer instead: `python audit/audit.py`, then open `docs/` with any local web server (`python -m http.server -d docs`).

## Uploading a site map in the tool

Anyone can choose **Upload site map** in the tool and pick the site map as an Excel file (`.xlsx`) or a CSV. In Google Sheets, that's *File > Download > Microsoft Excel* or *Comma-separated values*. If the Excel file has several sheets, the tool uses the one called *Live site map*. Older `.xls` files need saving as `.xlsx` first. The tool:

- splits the pages into team tabs straight away, using the *Responsible for tracking* column
- keeps the automatic results for any page the last audit run already checked
- marks new pages "Not checked yet", rates *Informative* from the last edited date, and leaves the rest for you to rate by hand
- remembers the upload in that browser until you choose **More > Remove uploaded site map**

A web page can't load pages from another website, so the full automatic checks (broken links, reading ease, structure and so on) only run on GitHub. To get them for a new site map, upload the same file to the repo as `data/site-map.xlsx` or `data/site-map.csv` (*Add file > Upload files*). The audit then runs by itself, and the tool picks up the results next time it's opened.

A page needs at least four of its seven quality checks rated before it gets a keep, update or remove recommendation. Until then it shows "Not rated yet".

## Your tone of voice

On the **How it works** page, under *Your tone of voice*, download the template (`docs/assets/tone-of-voice-template.xlsx`), fill it in and upload it. It has two sheets:

- **Words to avoid:** words and phrases your content shouldn't use, and what to say instead. These replace the built-in jargon list, so every page is checked against your own words and the recommendations suggest your swaps.
- **Our principles:** your tone of voice principles and a question for each. These show up as prompts in the review panel when someone rates Tone of voice.

The tool can't judge whether a page *sounds* right, like whether it's warm or confident. That's what the principles are for: they remind the reviewer what to look for.

An upload is saved in that browser only. To use your words for everyone, and in the automatic checks, add the file to the repo as `data/tone-of-voice.xlsx` (or `.csv`). The audit runs again by itself when that file changes.

## Sharing reviews across a team

Ratings save in your browser as you go, so you can close the tab and come back. To share them:

- **Export > Save reviews** downloads `reviews.json`. Commit it to `docs/data/reviews.json` and everyone sees it next time they open the site. Newer edits win when reviews are merged.
- Or have each team export their tab as CSV and paste it into the audit sheet.

## Things to know

- **Big sites take a while.** The script waits half a second between pages to be polite to your server, and checks links on every page. Around 1,000 pages takes one to three hours. Turn off link checks for a quick first pass.
- **Typos are "possible" typos.** The spellchecker is US-based with a British-spelling filter, so names and specialist terms will come up. Add them to `data/allowed-words.txt`.
- **It reads the main content only.** It looks for `<main>` first and ignores navigation and footers. If your site uses a different wrapper, add it to `crawl.contentSelectors` in `config.json`.
- **Your audit sheet's headers are offset.** In the *2026 annual content audit* sheet, *Relevant* has no *Issues* column, so every heading after it sits one column to the left of its ratings. The export here has one clear column per rating, issue and recommendation, so it's easiest to paste it into a fresh tab.
- **GitHub Pages sites are public** unless you're on a paid GitHub plan with private Pages. The audit only holds public URLs and scores, but keep that in mind before committing review notes.

## Files

```
config.json                 quality checks, verdict rules, thresholds, jargon list
audit/audit.py              the automatic checks (Python, no dependencies needed)
data/                       your site map, analytics and allowed words
docs/                       the review website (GitHub Pages)
docs/data/audit.json        results from the last run (sample data until you run it)
.github/workflows/audit.yml runs the audit on GitHub
```
