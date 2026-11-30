import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SUBTITLES_DIR = path.join(ROOT_DIR, 'subtitles');
const MAPPING_PATH = path.join(SUBTITLES_DIR, 'subtitle_mapping.json');
const OUTPUT_PATH = path.join(SUBTITLES_DIR, 'chunks.json');

const CHUNK_LINES = Number.parseInt(process.env.CHUNK_LINES || '250', 10);
const CHUNK_OVERLAP = Number.parseInt(process.env.CHUNK_OVERLAP || '0', 10);

const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID || '';
const CF_API_TOKEN = process.env.CF_API_TOKEN || '';
const VECTORIZE_INDEX = process.env.VECTORIZE_INDEX || 'primitive-subtitles';
const EMBED_MODEL = '@cf/baai/bge-m3';
const EMBED_BATCH = 50;
const UPSERT_BATCH = 1000;

function timeToSeconds(ts) {
  const m = ts.match(/(\d+):(\d+):(\d+)(?:[.,](\d+))?/);
  if (!m) return 0;
  return Number.parseInt(m[1]) * 3600 + Number.parseInt(m[2]) * 60 + Number.parseInt(m[3]) + (m[4] ? Number.parseInt(m[4].padEnd(3, '0')) / 1000 : 0);
}

function secondsToTimeStr(totalSec) {
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = Math.floor(totalSec % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function parseSrtPlainText(filePath) {
  const content = fs.readFileSync(filePath, 'utf-8');
  const lines = content.split(/\r?\n/);
  const entries = [];
  let currentTime = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed === 'WEBVTT' || trimmed.startsWith('Kind:') || trimmed.startsWith('Language:')) continue;

    const timeMatch = trimmed.match(/([\d:.,]+)\s*-->\s*([\d:.,]+)/);
    if (timeMatch) {
      currentTime = { start: timeToSeconds(timeMatch[1]), end: timeToSeconds(timeMatch[2]) };
      continue;
    }

    if (currentTime && !trimmed.includes('<c>')) {
      const cleanText = trimmed.replace(/<[^>]+>/g, '').trim();
      if (cleanText) {
        entries.push({ time: { ...currentTime }, text: cleanText });
      }
      currentTime = null;
    }
  }

  return entries;
}

function groupIntoChunks(entries, linesPerChunk, overlap) {
  const chunks = [];
  let i = 0;

  while (i < entries.length) {
    const slice = entries.slice(i, i + linesPerChunk);
    if (slice.length === 0) break;

    let lastText = '';
    const uniqueTexts = [];
    for (const e of slice) {
      const t = e.text.trim();
      if (t && t !== lastText) {
        uniqueTexts.push(t);
        lastText = t;
      }
    }

    const text = uniqueTexts.join(' ');
    if (text.length < 20) {
      i += linesPerChunk;
      continue;
    }

    chunks.push({
      start: slice[0].time.start,
      end: slice[slice.length - 1].time.end,
      text
    });

    i += linesPerChunk - overlap;
  }

  return chunks;
}

async function cfFetch(pathname, options = {}) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}${pathname}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      'Authorization': `Bearer ${CF_API_TOKEN}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(`CF API ${pathname} failed: ${res.status} ${JSON.stringify(json.errors || json)}`);
  }
  return json;
}

async function embedAndUpsert(chunks, videos) {
  console.log(`Embedding ${chunks.length} chunks via ${EMBED_MODEL}...`);
  const vectors = [];
  for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
    const batch = chunks.slice(i, i + EMBED_BATCH);
    const texts = batch.map(c => 'passage: ' + c.x);
    const json = await cfFetch(`/ai/run/${EMBED_MODEL}`, {
      method: 'POST',
      body: JSON.stringify({ text: texts })
    });
    const data = json.result?.data || json.result || json.data || [];
    for (let j = 0; j < batch.length; j++) {
      const item = Array.isArray(data) ? data[j] : null;
      const emb = Array.isArray(item) ? item : (item?.embedding || item?.values || null);
      if (!emb) throw new Error(`No embedding for chunk ${i + j}`);
      const c = batch[j];
      const v = videos[c.i] || {};
      vectors.push({
        id: String(i + j),
        values: emb,
        metadata: {
          idx: i + j,
          x: c.x,
          vid: v.v || '',
          t: v.t || '',
          u: v.u || '',
          s: c.s,
          ts: (() => {
            const h = Math.floor(c.s / 3600);
            const m = Math.floor((c.s % 3600) / 60);
            const sec = Math.floor(c.s % 60);
            return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
          })()
        }
      });
    }
    if (i % (EMBED_BATCH * 4) === 0) {
      console.log(`  embedded ${Math.min(i + EMBED_BATCH, chunks.length)}/${chunks.length}`);
    }
  }
  console.log(`Upserting ${vectors.length} vectors to Vectorize index ${VECTORIZE_INDEX}...`);
  for (let i = 0; i < vectors.length; i += UPSERT_BATCH) {
    const batch = vectors.slice(i, i + UPSERT_BATCH);
    await cfFetch(`/vectorize/v2/indexes/${VECTORIZE_INDEX}/upsert`, {
      method: 'POST',
      body: JSON.stringify({ vectors: batch })
    });
    console.log(`  upserted ${Math.min(i + UPSERT_BATCH, vectors.length)}/${vectors.length}`);
  }
  console.log('Vectorize upsert complete.');
}

async function main() {
  console.log('Loading subtitle mapping...');
  const mapping = JSON.parse(fs.readFileSync(MAPPING_PATH, 'utf-8'));

  const videoMap = new Map();
  for (const v of mapping.videos) {
    for (const sub of v.subtitles) {
      videoMap.set(sub.filename, {
        videoId: v.id,
        title: v.title,
        url: `https://www.youtube.com/watch?v=${v.id}`
      });
    }
  }

  const chunkResults = [];

  for (const [filename, videoInfo] of videoMap) {
    const filePath = path.join(SUBTITLES_DIR, filename);
    if (!fs.existsSync(filePath)) continue;

    const entries = parseSrtPlainText(filePath);
    if (entries.length === 0) continue;

    const chunks = groupIntoChunks(entries, CHUNK_LINES, CHUNK_OVERLAP);

    for (let ci = 0; ci < chunks.length; ci++) {
      const c = chunks[ci];
      chunkResults.push({
        id: `${filename.replace('.srt', '')}_${ci}`,
        v: videoInfo.videoId,
        t: videoInfo.title,
        u: videoInfo.url,
        s: c.start,
        e: c.end,
        ts: secondsToTimeStr(c.start),
        te: secondsToTimeStr(c.end),
        x: c.text.slice(0, 400)
      });
    }

    if (chunkResults.length % 500 === 0) {
      console.log(`Processed ${chunkResults.length} chunks...`);
    }
  }

  // Dedup repeated video titles: store videos once, chunk only refs video index
  const videoMapArr = [...videoMap].map(([filename, info]) => ({
    v: info.videoId, t: info.title, u: info.url
  }));
  const videoIndex = new Map(videoMapArr.map((v, i) => [v.v, i]));

  const compactChunks = chunkResults.map(c => ({
    i: videoIndex.get(c.v),
    s: c.s,
    x: c.x.slice(0, 600)
  }));

  // Optional: compute embeddings and upsert to Cloudflare Vectorize
  if (CF_ACCOUNT_ID && CF_API_TOKEN) {
    await embedAndUpsert(compactChunks, videoMapArr);
  } else {
    console.log('Skipping Vectorize upsert: CF_ACCOUNT_ID / CF_API_TOKEN not set.');
  }

  const outputData = {
    version: 3,
    totalChunks: compactChunks.length,
    createdAt: new Date().toISOString(),
    videos: videoMapArr,
    chunks: compactChunks
  };

  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(outputData));
  console.log(`Done: ${compactChunks.length} chunks written to ${OUTPUT_PATH}`);
  console.log(`File size: ${(fs.statSync(OUTPUT_PATH).size / 1024 / 1024).toFixed(1)} MB`);
}

main().catch(err => { console.error(err); process.exit(1); });
