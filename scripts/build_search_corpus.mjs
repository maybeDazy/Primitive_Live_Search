import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SUBTITLES_DIR = path.join(ROOT_DIR, 'subtitles');
const MAPPING_PATH = path.join(SUBTITLES_DIR, 'subtitle_mapping.json');
const OUTPUT_PATH = path.join(SUBTITLES_DIR, 'search_corpus.txt');

function convertTimeToSeconds(ts) {
  const m = String(ts || '').trim().replace(',', '.').match(/(\d+):(\d+):(\d+)(?:\.(\d+))?/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + (m[4] ? Number(`0.${m[4]}`) : 0);
}

function compactTextForComparison(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^0-9a-zA-Z가-힣]+/g, '');
}

function getComparableTokens(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map((raw) => ({
      raw,
      normalized: raw.toLowerCase().replace(/[^0-9a-zA-Z가-힣]+/g, '')
    }))
    .filter((token) => token.normalized);
}

function mergeSubtitleTexts(baseText, nextText) {
  const compactBase = compactTextForComparison(baseText);
  const compactNext = compactTextForComparison(nextText);

  if (!compactBase) return String(nextText || '').trim();
  if (!compactNext) return String(baseText || '').trim();
  if (compactBase === compactNext) return baseText.length >= nextText.length ? baseText : nextText;
  if (compactBase.includes(compactNext)) return baseText;
  if (compactNext.includes(compactBase)) return nextText;

  const baseTokens = getComparableTokens(baseText);
  const nextTokens = getComparableTokens(nextText);
  const maxOverlap = Math.min(baseTokens.length, nextTokens.length);

  for (let size = maxOverlap; size >= 2; size--) {
    const baseSuffix = baseTokens.slice(-size).map((token) => token.normalized).join(' ');
    const nextPrefixNormalized = nextTokens.slice(0, size).map((token) => token.normalized).join(' ');
    if (baseSuffix === nextPrefixNormalized) {
      const remainder = nextTokens.slice(size).map((token) => token.raw).join(' ');
      return remainder ? `${baseText} ${remainder}`.replace(/\s+/g, ' ').trim() : baseText;
    }
  }

  return null;
}

// Mirrors the legacy client-side SRT parser so rolling captions are merged the same way.
function parseSRT(content) {
  const isVTT = content.trim().startsWith('WEBVTT');
  const lines = content.split(/\r?\n/);
  const subtitles = [];

  let index = '';
  let time = '';
  let text = [];

  const commitSubtitle = () => {
    if (!time || text.length === 0) return;

    const cleanedLines = text
      .map((line) => line.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const cleanedText = cleanedLines.join(' ').replace(/\s+/g, ' ').trim();
    if (!cleanedText) return;

    const timeParts = time.split(' ');
    const startTime = timeParts[0];
    const endTime = timeParts[2] || timeParts[0];
    const nextSubtitle = {
      index: index || (subtitles.length + 1).toString(),
      time: `${startTime} --> ${endTime}`,
      text: cleanedText
    };

    const lastSubtitle = subtitles[subtitles.length - 1];
    if (isVTT) {
      const durationMs = Math.round((convertTimeToSeconds(endTime) - convertTimeToSeconds(startTime)) * 1000);
      if (durationMs <= 50) return;
      if (lastSubtitle && compactTextForComparison(lastSubtitle.text) === compactTextForComparison(nextSubtitle.text)) return;
      subtitles.push(nextSubtitle);
      return;
    }

    if (lastSubtitle) {
      const mergedText = mergeSubtitleTexts(lastSubtitle.text, nextSubtitle.text);
      if (mergedText) {
        lastSubtitle.text = mergedText;
        lastSubtitle.time = `${lastSubtitle.time.split(' --> ')[0]} --> ${endTime}`;
        return;
      }
    }
    subtitles.push(nextSubtitle);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (isVTT && (line.startsWith('WEBVTT') || line.startsWith('Kind:') || line.startsWith('Language:'))) continue;

    if (line === '') {
      commitSubtitle();
      index = '';
      time = '';
      text = [];
    } else if (!time && line.includes('-->')) {
      time = line.replace(/\./g, ',');
    } else if (!time && /^\d+$/.test(line)) {
      index = line;
    } else if (time) {
      text.push(line);
    }
  }
  commitSubtitle();
  return subtitles;
}

function cleanField(value) {
  return String(value || '').replace(/[\t\r\n]+/g, ' ').trim();
}

const mapping = JSON.parse(fs.readFileSync(MAPPING_PATH, 'utf-8'));
const lines = [];
const videoIds = new Set();
let cueCount = 0;
let matchedVideos = 0;

for (const video of mapping.videos || []) {
  const videoId = cleanField(video.id);
  if (!videoId) continue;
  const title = cleanField(video.title);
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  let headerWritten = false;

  for (const sub of video.subtitles || []) {
    const filename = cleanField(sub.filename);
    if (!filename || !/^[0-9A-Za-z._-]+\.(srt|vtt)$/i.test(filename)) continue;
    const filePath = path.join(SUBTITLES_DIR, filename);
    if (!fs.existsSync(filePath)) continue;

    const subtitles = parseSRT(fs.readFileSync(filePath, 'utf-8'));
    for (const cue of subtitles) {
      const text = cleanField(cue.text);
      if (!text) continue;
      const startSeconds = convertTimeToSeconds(String(cue.time).split(' --> ')[0]);
      if (!headerWritten) {
        lines.push(`V\t${videoId}\t${title}\t${url}`);
        headerWritten = true;
        videoIds.add(videoId);
      }
      lines.push(`${startSeconds.toFixed(2)}\t${text}`);
      cueCount++;
    }
  }
  if (headerWritten) matchedVideos++;
}

fs.writeFileSync(OUTPUT_PATH, `${lines.join('\n')}\n`, 'utf-8');
console.log(`Wrote ${cueCount} cues from ${matchedVideos} videos (${videoIds.size} unique ids) to ${OUTPUT_PATH}`);
console.log(`File size: ${(fs.statSync(OUTPUT_PATH).size / 1024 / 1024).toFixed(2)} MB`);
