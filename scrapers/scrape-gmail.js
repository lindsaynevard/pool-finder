// Gmail scraper for pool closure notices
// Reads poolfinderalerts@gmail.com inbox via Gmail API and writes
// closureNotice strings to matching Firestore schedule documents.
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { dateStr } from './utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let client_id, client_secret;
try {
  const creds = JSON.parse(readFileSync(path.join(__dirname, 'gmail-credentials.json')));
  client_id = creds.installed?.client_id;
  client_secret = creds.installed?.client_secret;
} catch {
  // credentials file missing or invalid — scrapeGmail() will skip gracefully
}

// Refresh the access token manually using Node's built-in fetch
async function getAccessToken() {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id,
      client_secret,
      refresh_token: process.env.GMAIL_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }).toString(),
  });
  if (!res.ok) throw new Error(`Token refresh failed: ${res.status} ${await res.text()}`);
  const { access_token } = await res.json();
  return access_token;
}

// Call the Gmail REST API directly with the access token
async function gmailGet(path, accessToken) {
  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`Gmail API ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

// Map sender domains/addresses to pool IDs
const POOL_SENDERS = [
  { match: 'emeryville',          poolIds: ['emeryville'] },
  { match: 'berkeleyca.gov',      poolIds: ['west-campus', 'king'] },
  { match: 'ausdk12.org',         poolIds: ['albany-indoor', 'albany-outdoor'] },
  { match: 'piedmont',            poolIds: ['piedmont-lap', 'piedmont-activity'] },
  { match: 'elcerrito',           poolIds: ['el-cerrito-splash', 'el-cerrito-pool'] },
  // Richmond: two possible sender domains (CivicPlus may use either).
  // Once a real email arrives, confirm which domain they actually use.
  { match: 'ci.richmond.ca.us',   poolIds: ['richmond', 'richmond-swim-center'] },
  { match: 'richmondca.gov',      poolIds: ['richmond', 'richmond-swim-center'] },
  { match: 'northeastern.edu',    poolIds: ['mills'] },
];

const CLOSURE_KEYWORDS = [
  'closed',
  'closure',
  'cancelled',
  'canceled',
  'no lap swim',
  'pool will be closed',
  'not available',
];

// Decode a base64url-encoded Gmail message part body
function decodeBody(encoded) {
  if (!encoded) return '';
  const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(base64, 'base64').toString('utf-8');
}

// Recursively extract text body from a MIME message part
function extractText(part) {
  if (!part) return '';
  if (part.mimeType === 'text/plain' && part.body?.data) {
    return decodeBody(part.body.data);
  }
  if (part.parts) {
    for (const child of part.parts) {
      const text = extractText(child);
      if (text) return text;
    }
  }
  return '';
}

// Extract a notice for a specific date from a closure line.
// For lines like "7/3: closed (observed) 7/4: closed (Independence Day)",
// finds where the date appears and slices to the next date entry so each
// date gets only its own notice text.
//
// Only generates a notice if the date appears IN the line (numeric or word form)
// AND is close to a closure keyword. This prevents false positives where a
// send date (e.g. "June 29, 2026") appears on the same line as unrelated closure
// text and produces a wrong notice for today's date.
const MONTH_NAMES = ['january','february','march','april','may','june','july','august','september','october','november','december'];

function noticeForDate(line, d) {
  const month = d.getMonth() + 1;
  const day = d.getDate();

  // Try numeric date match (e.g. "7/3")
  const numRe = new RegExp(`\\b${month}\\/${day}\\b`);
  const m = numRe.exec(line);

  if (m) {
    // Require a closure keyword within 20 chars before OR after the date.
    const before = line.slice(Math.max(0, m.index - 20), m.index).toLowerCase();
    const after = line.slice(m.index, m.index + 20).toLowerCase();
    if (!CLOSURE_KEYWORDS.some(kw => (before + after).includes(kw.toLowerCase()))) return null;

    // Slice to the next "M/D" occurrence so we don't bleed into other entries
    const nextRe = /\b\d{1,2}\/\d{1,2}\b/g;
    nextRe.lastIndex = m.index + m[0].length;
    const next = nextRe.exec(line);
    const end = next ? next.index : Math.min(line.length, m.index + 100);
    return line.slice(m.index, end).trim().slice(0, 100) || null;
  }

  // Try word-based date match (e.g. "July 4th", "July 4")
  const wordRe = new RegExp(`\\b${MONTH_NAMES[d.getMonth()]}\\s+${day}(?:st|nd|rd|th)?\\b`, 'i');
  const wm = wordRe.exec(line);

  if (wm) {
    // Require a closure keyword within 30 chars before OR after the word date.
    // "will be closed from December 24" has the keyword before the date.
    const before = line.slice(Math.max(0, wm.index - 30), wm.index).toLowerCase();
    const after = line.slice(wm.index, wm.index + 30).toLowerCase();
    if (!CLOSURE_KEYWORDS.some(kw => (before + after).includes(kw.toLowerCase()))) return null;
    return line.slice(wm.index, Math.min(line.length, wm.index + 100)).trim().slice(0, 100) || null;
  }

  // Date not found explicitly in this line — but extractDates may have included it
  // from a range (e.g. "closed from December 24 through January 1" implies Dec 29).
  // If the line has a closure keyword, return the whole line as the notice.
  if (CLOSURE_KEYWORDS.some(kw => line.toLowerCase().includes(kw.toLowerCase()))) {
    return line.trim().slice(0, 100) || null;
  }

  return null;
}

// Month name -> 0-based month number
const MONTH_MAP = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
  july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
  jan: 0, feb: 1, mar: 2, apr: 3, jun: 5, jul: 6, aug: 7,
  sep: 8, oct: 9, nov: 10, dec: 11,
};

// Try to extract specific dates mentioned in the email body.
// Only returns dates within the next 14 days (the schedule window).
// Returns an empty array if no in-window dates are found — caller should skip.
function extractDates(body) {
  const found = [];
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const year = now.getFullYear();
  const windowEnd = new Date(now);
  windowEnd.setDate(now.getDate() + 14);

  // "June 25", "July 4th", "June 25, 2026"
  const wordDateRe = /\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/gi;
  let m;
  while ((m = wordDateRe.exec(body)) !== null) {
    const month = MONTH_MAP[m[1].toLowerCase()];
    const day = parseInt(m[2]);
    const yr = m[3] ? parseInt(m[3]) : year;
    if (month !== undefined && day >= 1 && day <= 31) {
      found.push(new Date(yr, month, day));
    }
  }

  // "6/25" or "6/25/2026"
  const numericDateRe = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g;
  while ((m = numericDateRe.exec(body)) !== null) {
    const month = parseInt(m[1]) - 1;
    const day = parseInt(m[2]);
    let yr = m[3] ? parseInt(m[3]) : year;
    if (yr < 100) yr += 2000;
    if (month >= 0 && month <= 11 && day >= 1 && day <= 31) {
      found.push(new Date(yr, month, day));
    }
  }

  // "tomorrow"
  if (/\btomorrow\b/i.test(body)) {
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    found.push(tomorrow);
  }

  // Expand date ranges: "December 24 through January 1", "12/24 – 1/1", "Dec 24-Jan 1"
  // Look for two consecutive dates joined by through/to/–/—/-
  const rangeRe = /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*\d{4})?\s+(?:through|thru|to|–|—|-)\s+(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*\d{4})?/gi;
  let rm;
  while ((rm = rangeRe.exec(body)) !== null) {
    const rangeText = rm[0];
    // Split on the connector to get the two date strings
    const connectorRe = /\s+(?:through|thru|to|–|—|-)\s+/i;
    const parts = rangeText.split(connectorRe);
    if (parts.length !== 2) continue;

    const parseWordDate = (s) => {
      const dm = /\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/i.exec(s.trim());
      if (!dm) return null;
      const mo = MONTH_MAP[dm[1].toLowerCase()];
      const dy = parseInt(dm[2]);
      const yr = dm[3] ? parseInt(dm[3]) : year;
      return (mo !== undefined && dy >= 1 && dy <= 31) ? new Date(yr, mo, dy) : null;
    };

    const start = parseWordDate(parts[0]);
    let end = parseWordDate(parts[1]);
    if (!start || !end) continue;

    // Handle year wrap: "December 24 through January 1" — if end month < start month, end is next year
    if (end.getMonth() < start.getMonth()) end = new Date(end.getFullYear() + 1, end.getMonth(), end.getDate());

    // Fill in every date between start and end (inclusive), capped at 60 days to avoid runaway
    const cur = new Date(start);
    for (let i = 0; i <= 60 && cur <= end; i++, cur.setDate(cur.getDate() + 1)) {
      found.push(new Date(cur));
    }
  }

  // Expand numeric date ranges: "12/24 – 1/1", "12/24-1/1", "12/24 through 1/1"
  const numericRangeRe = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s*(?:through|thru|to|–|—|-)\s*(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g;
  while ((rm = numericRangeRe.exec(body)) !== null) {
    const m1 = parseInt(rm[1]) - 1, d1 = parseInt(rm[2]);
    let y1 = rm[3] ? parseInt(rm[3]) : year;
    if (y1 < 100) y1 += 2000;
    const m2 = parseInt(rm[4]) - 1, d2 = parseInt(rm[5]);
    let y2 = rm[6] ? parseInt(rm[6]) : year;
    if (y2 < 100) y2 += 2000;

    if (m1 < 0 || m1 > 11 || d1 < 1 || d1 > 31) continue;
    if (m2 < 0 || m2 > 11 || d2 < 1 || d2 > 31) continue;

    const start = new Date(y1, m1, d1);
    let end = new Date(y2, m2, d2);
    // Handle year wrap: if end month < start month and no explicit year, end is next year
    if (!rm[6] && end.getMonth() < start.getMonth()) {
      end = new Date(y2 + 1, m2, d2);
    }

    const cur = new Date(start);
    for (let i = 0; i <= 60 && cur <= end; i++, cur.setDate(cur.getDate() + 1)) {
      found.push(new Date(cur));
    }
  }

  // Only keep dates within the 14-day schedule window
  const inWindow = found.filter(d => d >= now && d <= windowEnd);

  // Deduplicate by YYYY-MM-DD string
  const seen = new Set();
  return inWindow.filter(d => {
    const s = dateStr(d);
    if (seen.has(s)) return false;
    seen.add(s);
    return true;
  });
}

// Match a sender string (From header) to pool IDs
function matchSender(from) {
  const lower = from.toLowerCase();
  for (const entry of POOL_SENDERS) {
    if (lower.includes(entry.match)) return entry.poolIds;
  }
  return null;
}

export async function scrapeGmail() {
  if (!process.env.GMAIL_REFRESH_TOKEN) {
    console.warn('  GMAIL_REFRESH_TOKEN not set — skipping Gmail scraper.');
    return {};
  }
  if (!client_id || !client_secret) {
    console.warn('  Gmail credentials missing or invalid — skipping Gmail scraper.');
    return {};
  }

  const results = {};

  // Get a fresh access token
  let accessToken;
  try {
    accessToken = await getAccessToken();
  } catch (err) {
    throw new Error(`Gmail auth error: ${err.message}`);
  }

  // Fetch message IDs from the last 7 days
  let messageIds = [];
  try {
    const listRes = await gmailGet('messages?q=newer_than%3A7d&maxResults=100', accessToken);
    messageIds = listRes.messages ?? [];
  } catch (err) {
    throw new Error(`Gmail list error: ${err.message}`);
  }

  if (messageIds.length === 0) {
    console.log('  No messages found in the last 7 days.');
    return {};
  }

  for (const { id } of messageIds) {
    let msg;
    try {
      msg = await gmailGet(`messages/${id}?format=full`, accessToken);
    } catch (err) {
      console.warn(`  Could not fetch message ${id}: ${err.message}`);
      continue;
    }

    // Get the From header
    const headers = msg.payload?.headers ?? [];
    const fromHeader = headers.find(h => h.name.toLowerCase() === 'from');
    const from = fromHeader?.value ?? '';

    const poolIds = matchSender(from);
    if (!poolIds) continue;

    // Decode message body
    const body = extractText(msg.payload);
    if (!body) continue;

    // Process each closure line separately so each date gets its own notice.
    // Only look at lines with closure keywords — ignores dates in other sections
    // (e.g. swim lesson schedules) that would create spurious closure notices.
    const closureLines = body.split('\n')
      .filter(l => CLOSURE_KEYWORDS.some(kw => l.toLowerCase().includes(kw.toLowerCase())));
    if (closureLines.length === 0) continue;

    for (const line of closureLines) {
      const lineDates = extractDates(line);
      for (const d of lineDates) {
        const notice = noticeForDate(line, d);
        if (!notice) continue;
        // Sanity check: notice must contain a closure keyword
        if (!CLOSURE_KEYWORDS.some(kw => notice.toLowerCase().includes(kw.toLowerCase()))) continue;

        const ds = dateStr(d);
        for (const poolId of poolIds) {
          const key = `${poolId}_${ds}`;
          if (!results[key]) results[key] = { closureNotice: notice };
        }
      }
    }
  }

  return results;
}
