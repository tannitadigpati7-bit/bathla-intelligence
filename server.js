'use strict';

/*
 * Bathla Intelligence
 * A small chat agent that answers questions from the files in ./data,
 * using Google Gemini. No dependencies: Node 18 or newer is enough.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const PUBLIC_DIR = path.join(ROOT, 'public');

const TOP_K = 6;
const MIN_SCORE = 1.2;          // below this the app refuses instead of guessing
const MAX_MESSAGE_CHARS = 2000;
const MAX_BODY_BYTES = 64 * 1024;

// Gemini's current free-tier models, newest first. If one is retired the next one is tried.
const DEFAULT_MODELS = ['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'gemini-3.8-flash'];

const SUPPORTED_EXTENSIONS = new Set(['.csv', '.tsv', '.json', '.md', '.markdown', '.txt']);

const STOPWORDS = new Set((
  'a an and are as at be been but by can could did do does for from had has have how i if in into is it its ' +
  'me my of on or our over so than that the their them then there these they this to us was we were what when ' +
  'where which who why will with you your about any much many give show tell please'
).split(/\s+/).filter(Boolean));

const REFUSAL_LINE = 'The data in /data does not answer that.';

const SYSTEM_PROMPT = [
  'You are Bathla Intelligence, an internal assistant for a company that sells on online marketplaces.',
  'You answer only from the DATA EXCERPTS in the user message. Those excerpts are your only facts.',
  '',
  'Rules, in order of importance:',
  '1. Use only the data excerpts. Never use outside knowledge, and never fill a gap with a plausible guess.',
  '2. Cite the source of every fact you state: the file name and the row or section label the excerpt gives you,',
  '   in square brackets, exactly as the excerpt labels it. Example: [sales-sample.csv row 3] or',
  '   [company-faq-sample.md section "Returns policy"].',
  '3. Never invent a number, product, date, policy or name. You may only calculate something new (a total, a',
  '   difference, a percentage) when every number you need is in the excerpts, and then you must show the',
  '   numbers with their citations.',
  '4. If the excerpts do not contain the answer, reply with exactly this line first: "' + REFUSAL_LINE + '"',
  '   then one short sentence naming what is missing. Do not answer from memory instead.',
  '5. If the question is not about the company or its data, use the same refusal line, then say you only answer',
  '   from the files in the data folder.',
  '5b. If the question asks for something the excerpts only partly cover, answer the part you can and say plainly',
  '   which part is missing. Never estimate, never give a range you invented, and never soften a refusal into a',
  '   guess: a refusal is always better than a number nobody can check.',
  '6. Keep it short and plain. No preamble, no "based on the provided data". One short paragraph or a few bullets.'
].join('\n');

// ---------------------------------------------------------------- environment

function loadEnvFile() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    console.warn('Could not read .env:', err.message);
    return;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnvFile();

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';

function log(...args) {
  console.log(new Date().toISOString().slice(11, 19), ...args);
}

// ------------------------------------------------------------------- parsing

function parseDelimited(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
    } else if (char === delimiter) {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (char === '\r') {
      // ignore, handles CRLF
    } else {
      field += char;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => String(cell).trim() !== ''));
}

function recordsFromDelimited(file, text, delimiter) {
  const rows = parseDelimited(text, delimiter);
  if (rows.length === 0) return [];
  const header = rows[0].map((cell) => cell.trim());
  const records = [];

  for (let r = 1; r < rows.length; r += 1) {
    const cells = rows[r];
    const pairs = [];
    const values = [];
    for (let c = 0; c < header.length; c += 1) {
      const value = (cells[c] === undefined ? '' : String(cells[c])).trim();
      if (value === '') continue;
      pairs.push(`${header[c] || `column ${c + 1}`}: ${value}`);
      values.push(value);
    }
    if (pairs.length === 0) continue;

    const label = (cells[0] || '').trim();
    const second = (cells[1] || '').trim();
    const hint = [label, second].filter(Boolean).join(' ');
    records.push({
      file,
      locator: hint ? `row ${r} (${hint})` : `row ${r}`,
      rowNumber: r,
      text: pairs.join(' | '),
      contentText: values.join(' '),
      labelText: header.join(' '),
      cells,
      header
    });
  }
  return records;
}

function describeValue(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => (item && typeof item === 'object' ? JSON.stringify(item) : String(item)))
      .join(', ');
  }
  if (value && typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function flattenEntry(entry) {
  const pairs = [];
  const values = [];
  const labels = [];
  for (const [key, value] of Object.entries(entry)) {
    if (value === null || value === undefined) continue;
    // arrays of objects get their own records, so they are not repeated here
    if (Array.isArray(value) && value.some((item) => item && typeof item === 'object')) continue;
    const described = describeValue(value);
    pairs.push(`${key}: ${described}`);
    values.push(described);
    labels.push(key);
  }
  return { pairs, values, labels };
}

function recordsFromJson(file, text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return [{ file, locator: 'whole file', text: text.slice(0, 4000) }];
  }

  const records = [];
  const addEntry = (entry, locator) => {
    const flat = flattenEntry(entry);
    if (!flat.pairs.length) return;
    records.push({
      file,
      locator,
      text: flat.pairs.join(' | '),
      contentText: flat.values.join(' '),
      labelText: flat.labels.join(' ')
    });
  };
  const addChildObjects = (entry, locator) => {
    for (const [key, value] of Object.entries(entry)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) addEntry(value, `${locator}.${key}`);
    }
  };
  const walkObject = (node, trail) => {
    addEntry(node, trail || 'root');
    for (const [key, value] of Object.entries(node)) {
      const where = trail ? `${trail}.${key}` : key;
      if (Array.isArray(value)) {
        value.forEach((item, index) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return;
          const itemLocator = `${where}[${index}]`;
          addEntry(item, itemLocator);
          addChildObjects(item, itemLocator);
        });
      } else if (value && typeof value === 'object') {
        walkObject(value, where);
      }
    }
  };

  if (Array.isArray(parsed)) {
    parsed.forEach((item, index) => {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const locator = `item ${index + 1}`;
        addEntry(item, locator);
        addChildObjects(item, locator);
      } else if (item !== null && item !== undefined && typeof item !== 'object') {
        records.push({ file, locator: `item ${index + 1}`, text: String(item) });
      }
    });
  } else if (parsed && typeof parsed === 'object') {
    walkObject(parsed, '');
  }

  return records;
}

function splitLongText(text, maxChars) {
  const paragraphs = text.split(/\n\s*\n/);
  const chunks = [];
  let current = '';
  for (const paragraph of paragraphs) {
    const piece = paragraph.trim();
    if (!piece) continue;
    if (current && current.length + piece.length + 2 > maxChars) {
      chunks.push(current);
      current = piece;
    } else {
      current = current ? `${current}\n\n${piece}` : piece;
    }
  }
  if (current) chunks.push(current);
  return chunks.length ? chunks : [text];
}

function recordsFromText(file, text) {
  const sections = text.split(/\n(?=#{1,6}\s)/);
  const records = [];
  let counter = 0;

  for (const section of sections) {
    const trimmed = section.trim();
    if (!trimmed) continue;
    const lines = trimmed.split('\n');
    const headingMatch = lines[0].match(/^#{1,6}\s+(.+)/);
    const heading = headingMatch ? headingMatch[1].trim() : '';
    const bodyText = headingMatch ? lines.slice(1).join('\n') : trimmed;
    for (const chunk of splitLongText(trimmed, 1200)) {
      counter += 1;
      records.push({
        file,
        locator: heading ? `section "${heading}"` : `part ${counter}`,
        text: chunk,
        contentText: bodyText,
        labelText: heading
      });
    }
  }
  return records;
}

function loadRecordsForFile(absolutePath, relativePath) {
  const extension = path.extname(absolutePath).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(extension)) return [];
  const text = fs.readFileSync(absolutePath, 'utf8');
  if (!text.trim()) return [];

  switch (extension) {
    case '.csv':
      return recordsFromDelimited(relativePath, text, ',');
    case '.tsv':
      return recordsFromDelimited(relativePath, text, '\t');
    case '.json':
      return recordsFromJson(relativePath, text);
    default:
      return recordsFromText(relativePath, text);
  }
}

function listDataFiles(directory) {
  const found = [];
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(full);
    }
  };
  walk(directory);
  return found;
}

// --------------------------------------------------------------------- index

const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

// "November" and "2026-11" should find each other, and so should "net_sales" and "net sales".
const TOKEN_ALIASES = new Map();
MONTH_NAMES.forEach((name, index) => {
  TOKEN_ALIASES.set(name, String(index + 1));
  TOKEN_ALIASES.set(String(index + 1), name);
});

function normalizeForSearch(text) {
  return String(text).toLowerCase().replace(/[_\\.]+/g, ' ').replace(/-/g, ' ');
}

// Tiny stemmer: enough to match "products" with "product" and "launched" with "launch".
function stem(token) {
  if (token.length <= 4) return token;
  for (const suffix of ['ing', 'ed', 'es', 's']) {
    if (token.endsWith(suffix) && token.length - suffix.length >= 4) {
      return token.slice(0, -suffix.length);
    }
  }
  return token;
}

function tokenize(text) {
  const matches = normalizeForSearch(text).match(/[a-z0-9][a-z0-9%]*/g);
  if (!matches) return [];
  const tokens = [];
  for (const match of matches) {
    if (match.length < 2 || STOPWORDS.has(match)) continue;
    tokens.push(stem(match));
    const alias = TOKEN_ALIASES.get(match);
    if (alias) tokens.push(stem(alias));
  }
  return tokens;
}

function buildIndex(records) {
  const df = new Map();
  let totalLength = 0;

  for (const record of records) {
    const contentTokens = tokenize(record.contentText === undefined ? record.text : record.contentText);
    const labelTokens = tokenize(record.labelText || '');

    record.contentSet = new Set(contentTokens);
    record.labelSet = new Set(labelTokens);

    const tf = new Map();
    for (const token of contentTokens) tf.set(token, (tf.get(token) || 0) + 1);
    for (const token of labelTokens) tf.set(token, (tf.get(token) || 0) + 1);
    record.tf = tf;
    record.tokens = contentTokens.length ? contentTokens : labelTokens;

    // Only what a file actually says counts towards a word's rarity. Column names and
    // headings repeat on every row, and would otherwise make real prose look common.
    for (const token of record.contentSet) df.set(token, (df.get(token) || 0) + 1);
    totalLength += record.tokens.length;
  }

  return {
    df,
    total: records.length,
    averageLength: records.length ? totalLength / records.length : 0
  };
}

function scoreRecord(record, terms, index) {
  const k1 = 1.5;
  const b = 0.75;
  const length = record.tokens.length || 1;
  const average = index.averageLength || 1;
  let score = 0;

  for (const term of terms) {
    const frequency = record.tf.get(term);
    if (!frequency) continue;
    const documentFrequency = index.df.get(term) || 1;
    const idf = Math.log(1 + (index.total - documentFrequency + 0.5) / (documentFrequency + 0.5));
    const weight = record.contentSet.has(term) ? 1 : 0.35;
    score += weight * idf * ((frequency * (k1 + 1)) / (frequency + k1 * (1 - b + b * (length / average))));
  }
  return score;
}

function retrieve(question, records, index) {
  const terms = [...new Set(tokenize(question))];
  if (terms.length === 0 || records.length === 0) {
    return { terms, hits: [], best: 0 };
  }

  const scored = records
    .map((record) => ({ record, score: scoreRecord(record, terms, index) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  const best = scored.length ? scored[0].score : 0;
  if (process.env.DEBUG_SCORES) {
    log('scores', question, scored.slice(0, 5).map((item) => `${item.record.file}#${item.record.locator}=${item.score.toFixed(2)}`));
  }
  const cutoff = Math.max(MIN_SCORE, best * 0.35);
  const hits = scored.filter((item) => item.score >= cutoff).slice(0, TOP_K);

  return { terms, hits, best };
}

function buildPrompt(question, hits, history) {
  const blocks = hits.map((hit, index) => {
    const record = hit.record;
    return `[${index + 1}] file: ${record.file} | ${record.locator}\n${record.text}`;
  });

  const historyLines = [];
  for (const turn of history.slice(-4)) {
    if (!turn || !turn.text) continue;
    const who = turn.role === 'user' ? 'User' : 'You';
    historyLines.push(`${who}: ${String(turn.text).slice(0, 400)}`);
  }

  const parts = [];
  if (historyLines.length) {
    parts.push('EARLIER IN THIS CONVERSATION (context only, not a source of facts):');
    parts.push(historyLines.join('\n'));
    parts.push('');
  }
  parts.push('DATA EXCERPTS');
  parts.push(blocks.join('\n\n'));
  parts.push('');
  parts.push('QUESTION');
  parts.push(question);

  return parts.join('\n');
}

// -------------------------------------------------------------------- Gemini

function shorten(text, limit) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

async function callGemini(prompt) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const error = new Error('GEMINI_API_KEY is not set');
    error.code = 'NO_KEY';
    throw error;
  }

  const base = (process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  const endpoint = `${base}/v1beta/interactions`;
  const candidates = [...new Set([process.env.GEMINI_MODEL, ...DEFAULT_MODELS].filter(Boolean))];

  let lastError = null;

  for (const model of candidates) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify({
          model,
          system_instruction: SYSTEM_PROMPT,
          input: prompt,
          generation_config: { max_output_tokens: 900, thinking_level: 'low' }
        }),
        signal: AbortSignal.timeout(60000)
      });

      const raw = await response.text();

      if (!response.ok) {
        let apiMessage = shorten(raw, 300);
        try {
          const parsedError = JSON.parse(raw);
          if (parsedError && parsedError.error && parsedError.error.message) apiMessage = parsedError.error.message;
        } catch (err) {
          // not JSON, keep the raw text
        }
        const error = new Error(`Gemini (${model}) replied ${response.status}: ${apiMessage}`);
        error.status = response.status;
        error.code = 'MODEL_ERROR';
        lastError = error;

        // a rejected key is not a model problem: stop instead of trying the other models
        if (/api key|API_KEY_INVALID|unauthenticated|permission/i.test(apiMessage)) throw error;
        // a retired model name should not stop the app: try the next one
        if (response.status === 404 || response.status === 400) continue;
        throw error;
      }

      let data;
      try {
        data = JSON.parse(raw);
      } catch (err) {
        lastError = Object.assign(new Error('Gemini sent something that was not JSON'), { code: 'MODEL_ERROR' });
        continue;
      }

      if (data.status === 'failed') {
        lastError = Object.assign(
          new Error(`Gemini (${model}) failed: ${shorten(JSON.stringify(data.error || data), 300)}`),
          { code: 'MODEL_ERROR' }
        );
        continue;
      }

      // The Interactions API answers with steps; the text lives in the model_output steps.
      const answer = (Array.isArray(data.steps) ? data.steps : [])
        .filter((step) => step && (step.type === 'model_output' || step.type === undefined))
        .reduce((parts, step) => parts.concat(Array.isArray(step.content) ? step.content : []), [])
        .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('')
        .trim();

      if (!answer) {
        lastError = Object.assign(new Error('Gemini returned an empty answer'), { code: 'MODEL_ERROR' });
        continue;
      }

      return { answer, model };
    } catch (err) {
      lastError = err;
      if (err && err.code === 'NO_KEY') throw err;
    }
  }

  throw lastError || Object.assign(new Error('No Gemini model could be reached'), { code: 'MODEL_ERROR' });
}

// --------------------------------------------------------------------- state

let records = [];
let index = { df: new Map(), total: 0, averageLength: 0 };
let fileSummary = [];

function reloadData() {
  const files = listDataFiles(DATA_DIR);
  const collected = [];
  fileSummary = [];

  for (const absolutePath of files) {
    const relativePath = path.relative(DATA_DIR, absolutePath).split(path.sep).join('/');
    const extension = path.extname(absolutePath).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.has(extension)) {
      log(`skipping ${relativePath} (unsupported type)`);
      continue;
    }
    let loaded = [];
    try {
      loaded = loadRecordsForFile(absolutePath, relativePath);
    } catch (err) {
      console.warn(`Could not read ${relativePath}:`, err.message);
      continue;
    }
    if (!loaded.length) continue;
    collected.push(...loaded);
    fileSummary.push({ file: relativePath, type: extension.slice(1), records: loaded.length });
  }

  records = collected;
  index = buildIndex(records);
  log(`loaded ${records.length} records from ${fileSummary.length} file(s) in data/`);
  return { records: records.length, files: fileSummary };
}

// --------------------------------------------------------------------- HTTP

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  });
  response.end(body);
}

function sendText(response, status, body, contentType) {
  response.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  });
  response.end(body);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function health() {
  return {
    ok: true,
    records: records.length,
    files: fileSummary,
    model: process.env.GEMINI_MODEL || DEFAULT_MODELS[0],
    keyConfigured: Boolean(process.env.GEMINI_API_KEY)
  };
}

async function handleChat(request, response) {
  let payload;
  try {
    payload = JSON.parse(await readBody(request));
  } catch (err) {
    sendJson(response, err.status || 400, { error: 'Could not read the request.' });
    return;
  }

  const message = typeof payload.message === 'string' ? payload.message.trim() : '';
  const history = Array.isArray(payload.history) ? payload.history.slice(-8) : [];

  if (!message) {
    sendJson(response, 400, { error: 'Ask a question first.' });
    return;
  }
  if (message.length > MAX_MESSAGE_CHARS) {
    sendJson(response, 400, { error: `That question is too long (limit ${MAX_MESSAGE_CHARS} characters).` });
    return;
  }

  const { terms, hits, best } = retrieve(message, records, index);

  if (hits.length === 0 || best < MIN_SCORE) {
    const looked = terms.slice(0, 4).join(', ');
    sendJson(response, 200, {
      answer:
        `${REFUSAL_LINE}\n\n` +
        `Nothing in the ${records.length} indexed records matches ${looked || 'that question'}. ` +
        'Add a file with that information to the data folder, restart the app, and ask again.',
      refused: true,
      sources: [],
      matched: 0,
      model: null
    });
    return;
  }

  const sources = hits.map((hit) => ({
    file: hit.record.file,
    locator: hit.record.locator,
    preview: shorten(hit.record.text, 240),
    score: Math.round(hit.score * 100) / 100
  }));

  if (!process.env.GEMINI_API_KEY) {
    sendJson(response, 200, {
      answer:
        'I found relevant rows, but no Gemini API key is set, so I cannot write an answer yet.\n\n' +
        'Put your key in the .env file next to server.js (GEMINI_API_KEY=...), restart the app and ask again. ' +
        'A free key comes from https://aistudio.google.com/apikey.',
      refused: false,
      needsKey: true,
      sources,
      matched: sources.length,
      model: null
    });
    return;
  }

  try {
    const result = await callGemini(buildPrompt(message, hits, history));
    const refused = result.answer.trim().startsWith(REFUSAL_LINE);
    sendJson(response, 200, {
      answer: result.answer,
      refused,
      sources: refused ? sources : sources,
      matched: sources.length,
      model: result.model
    });
  } catch (err) {
    log('Gemini call failed:', err.message);
    let friendly;
    if (err.code === 'NO_KEY') {
      friendly = 'No Gemini API key is set. Put it in .env and restart.';
    } else if (/api key|API_KEY_INVALID|unauthenticated/i.test(err.message || '')) {
      friendly = 'Gemini rejected the API key. Check GEMINI_API_KEY in .env, or make a new key at https://aistudio.google.com/apikey, then restart the app.';
    } else {
      friendly = `The model call failed: ${shorten(err.message, 300)}`;
    }
    sendJson(response, 502, {
      error: friendly,
      answer:
        `${friendly}\n\nI did find ${sources.length} matching source(s) in the data, listed below, ` +
        'so the search side is working.',
      sources,
      matched: sources.length
    });
  }
}

const server = http.createServer(async (request, response) => {
  const started = Date.now();
  let parsedUrl;
  try {
    parsedUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  } catch (err) {
    sendJson(response, 400, { error: 'Bad request URL' });
    return;
  }

  try {
    if (request.method === 'GET' && (parsedUrl.pathname === '/' || parsedUrl.pathname === '/index.html')) {
      const file = path.join(PUBLIC_DIR, 'index.html');
      if (!fs.existsSync(file)) {
        sendText(response, 500, 'public/index.html is missing.', 'text/plain; charset=utf-8');
        return;
      }
      sendText(response, 200, fs.readFileSync(file, 'utf8'), 'text/html; charset=utf-8');
      return;
    }

    if (request.method === 'GET' && parsedUrl.pathname === '/api/health') {
      sendJson(response, 200, health());
      return;
    }

    if (request.method === 'POST' && parsedUrl.pathname === '/api/chat') {
      await handleChat(request, response);
      return;
    }

    if (request.method === 'GET' && parsedUrl.pathname === '/favicon.ico') {
      response.writeHead(204);
      response.end();
      return;
    }

    sendJson(response, 404, { error: 'Not found' });
  } catch (err) {
    log('Request failed:', err.message);
    if (!response.headersSent) sendJson(response, 500, { error: 'Something went wrong on the server.' });
    else response.end();
  } finally {
    log(`${request.method} ${parsedUrl.pathname} ${response.statusCode} ${Date.now() - started}ms`);
  }
});

reloadData();

server.listen(PORT, HOST, () => {
  const shownHost = HOST === '0.0.0.0' ? 'localhost' : HOST;
  console.log('');
  console.log('  Bathla Intelligence is running');
  console.log(`  Open http://${shownHost}:${PORT} in your browser`);
  console.log(`  Data: ${records.length} records from ${fileSummary.length} file(s) in ./data`);
  console.log(`  Model: ${process.env.GEMINI_MODEL || DEFAULT_MODELS[0]}`);
  console.log(`  Key: ${process.env.GEMINI_API_KEY ? 'set' : 'NOT SET - put GEMINI_API_KEY in .env'}`);
  console.log('');
});

process.on('SIGINT', () => {
  console.log('\nStopping.');
  server.close(() => process.exit(0));
});
