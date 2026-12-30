# Bathla Intelligence

A small chat app that answers questions from a folder of your own files.

You put your files in `data/`, the app reads them, and a page in your browser lets anyone ask questions. Every answer shows the file and the row or section it came from. If the answer is not in your files, it says so instead of making something up.

It is deliberately small: one server file, one web page, no install step, no database, no login. The only outside service is Google Gemini, which has a free tier.

---

## Step 0: Get the files onto your computer

The code lives at [github.com/tannitadigpati7-bit/bathla-intelligence](https://github.com/tannitadigpati7-bit/bathla-intelligence).

- **Simplest:** open that page, click the green **Code** button, then **Download ZIP**. Unzip it wherever you keep projects. You get a folder called `bathla-intelligence-main`.
- **If you use git:** `git clone https://github.com/tannitadigpati7-bit/bathla-intelligence.git`

Everything below assumes your terminal is open inside that folder.

---

## What you need

1. **Node.js 18 or newer.** Free.
2. **A free Gemini API key.** Free tier is enough for a small team asking questions.
3. About 5 minutes.

---

## Step 1: Install Node (skip if you already have it)

Open a terminal and run:

```bash
node --version
```

If you see something like `v18.x`, `v20.x` or `v22.x`, you are done. If it says "command not found":

- **Windows:** go to [nodejs.org](https://nodejs.org), download the LTS installer, run it, and click Next through everything. Then close and reopen the terminal.
- **Mac:** go to [nodejs.org](https://nodejs.org), download the LTS installer, open the `.pkg`, click through. Or run `brew install node` if you use Homebrew.
- **Linux:** `sudo apt install nodejs npm`, or use [nodejs.org](https://nodejs.org).

Check again with `node --version` before moving on.

---

## Step 2: Get a free Gemini key

1. Open [aistudio.google.com/apikey](https://aistudio.google.com/apikey) and sign in with your Google account.
2. Click **Create API key**.
3. If it asks you to pick a project, let it create one. The free tier needs no card.
4. Copy the key. It looks like a long string of letters and numbers.

Treat the key like a password. Do not paste it into a chat, a document, or a public repository.

---

## Step 3: Put the key in the app

In the project folder there is a file called `.env.example`. Make a copy of it and name the copy `.env`:

```bash
cp .env.example .env
```

Open `.env` in any text editor (Notepad, TextEdit, VS Code) and paste your key after the `=`:

```
GEMINI_API_KEY=your_key_goes_here
```

Save the file. That is all the setup there is. `.env` is already excluded from git, so your key will not be committed by accident.

---

## Step 4: Start it

In the project folder:

```bash
node server.js
```

You should see:

```
  Bathla Intelligence is running
  Open http://localhost:3000 in your browser
  Data: 20 records from 3 file(s) in ./data
  Model: gemini-helium
  Key: set
```

Open **http://localhost:3000** in your browser. That page is the whole app.

To stop it, press `Ctrl + C` in the terminal.

---

## Step 5: Ask it something

Try, on the sample data:

- *What were Amazon's net sales in November 2026?*
- *Which products launched in 2026?*
- *What is the returns window?*
- *How many days does delivery to a metro take?*

Then try something the files do not contain:

- *Who is the CEO?*

The second one should come back with "The data in /data does not answer that." That is the app working correctly. It is not allowed to guess.

---

## Adding your own files

Put files in the `data/` folder. Subfolders work too. Then restart the app (`Ctrl + C`, then `node server.js`) so it re-reads them.

Supported types:

| Type | What it is used for | How a citation looks |
| --- | --- | --- |
| `.csv`, `.tsv` | Sales sheets, stock counts, any table | `sales-sample.csv row 4 (2026-11 Amazon)` |
| `.json` | Product lists, exported data | `products-sample.json item 2` |
| `.md` | Policies, notes, handbooks | `company-faq-sample.md section "Returns policy"` |
| `.txt` | Anything plain | `notes.txt part 1` |

A few practical notes:

- **CSV files need a header row.** The first row becomes the column names. Keep one row per record.
- **Markdown works best with headings.** Each `## Heading` becomes a section the app can cite by name.
- **Keep files tidy.** One topic per file, and clear column names, give better answers than one giant export.
- **Do not dump a 200,000-row sheet in and expect magic.** Retrieval picks the rows that match the question. A very large file still works, but a filtered export for the period you care about answers better.
- **Check what it loaded.** Open [http://localhost:3000/api/health](http://localhost:3000/api/health). It lists every file it read and how many records came from each. If a file is missing from that list, its extension is unsupported or it was empty.

The three files in `data/` now are samples with made-up numbers. Delete them once you add real ones.

---

## How it stays honest

Two separate guards, because an invented number in a company tool is worse than no answer:

1. **Search first, answer second.** The server finds the rows that actually match the question. If nothing matches well enough, it refuses without ever calling the model. You will see the refusal in the chat, and no sources listed.
2. **The model is only allowed to use those rows.** It is told to cite the file and row for every fact, to do no arithmetic unless every number is present, and to reply with a fixed refusal line when the rows do not answer the question. The sources it was given are listed under every answer, so you can check the claim yourself in one click.

If you ever see an answer with a number and no source under it, that is a bug. Report it rather than trusting the number.

---

## What is in this repo

```
server.js              the whole server: reads data, searches it, calls Gemini, serves the page
public/index.html      the chat page (one file, no build step)
data/                  your files go here; three samples included
.env.example           the shape of the .env file
.gitignore             keeps .env and node_modules out of git
package.json           name and the "npm start" shortcut
```

Endpoints, if you are curious:

- `GET /` the chat page
- `GET /api/health` what data got loaded, and whether a key is set
- `POST /api/chat` `{"message": "...", "history": [...]}` returns `{answer, refused, sources, matched, model}`

---

## Deploying to Cloudflare later

The app runs on your laptop with `node server.js`. To let other people open it from a link, put it on Cloudflare. Two honest options:

**Cloudflare Workers** is the better fit. A Worker runs the same JavaScript, but the shape changes:

- The `http.createServer` handler becomes a `fetch(request, env)` export.
- Static files come from Workers Static Assets (`public/`), configured in `wrangler.toml`.
- Your data files are bundled with the Worker (or put in R2 / KV if they grow) instead of being read from disk at startup.
- The key becomes a secret: `npx wrangler secret put GEMINI_API_KEY`. Never put it in `wrangler.toml`.
- Cloudflare Access can put a login in front of it, limited to your company's email domain, which is what you want for company data.

**Cloudflare Pages** can host the page, but it has no long-running Node server, so the chat endpoint still has to be a Pages Function or a Worker. Same rewrite as above.

Either way: the local version stays your dev copy, and the Cloudflare version is a port of `server.js`, not a copy-paste. Budget an afternoon for it, and check the current Cloudflare docs for Workers and Wrangler, since the exact config file changes from time to time.

What is not included on purpose: no login, no database, no file uploads, no memory between sessions beyond the current conversation, and no write access to any marketplace. It only reads the files you give it and answers questions.

---

## If something goes wrong

**"node: command not found"** — Node is not installed, or the terminal needs reopening after installing. Step 1.

**"EADDRINUSE" / port 3000 already in use** — something else is on that port. Start with a different one: `PORT=3001 node server.js` (on Windows PowerShell: `$env:PORT=3001; node server.js`).

**The page loads but answers say the key is missing** — `.env` is not next to `server.js`, or the line is `GEMINI_API_KEY =` with spaces, or you did not restart the server after editing it.

**"The model call failed: ... 400" or "API key not valid"** — the key is wrong or was deleted. Make a new one at [aistudio.google.com/apikey](https://aistudio.google.com/apikey).

**"The model call failed: ... 404"** — the model name does not exist for your key. Set `GEMINI_MODEL` in `.env` to another model, for example `gemini-3.5-flash-lite`, and restart.

**It refuses a question the files do answer** — the wording probably does not match the file's words. Use the words the file uses (a product name, a month, a column name). If it still refuses, the file may not have loaded: check `/api/health`.

**Answers are slow** — first token usually takes 2 to 5 seconds on the free tier. Free tier also has a per-minute limit; if you hit it, wait a minute.
