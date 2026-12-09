importScripts('account.js');

// Open settings in a Side Panel when the toolbar icon is clicked, instead of the popup
chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch((err) => console.warn('[sidePanel]', err.message));

const DEFAULTS = { targetLang: 'vi' };

async function getSettings() {
  return { ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) };
}

// ---------- Right-click menu ----------
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'translate-image',
      title: 'AI Image Translate: dịch ảnh này',
      contexts: ['image'],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'translate-image' && tab?.id) {
    // Let the page handle it like clicking the icon on an image (the icon that rotates on the image). If the page does not respond (no <img> tag,
    // content script not loaded...), fall back to the old method: translate and show a panel in the bottom-right corner
    chrome.tabs.sendMessage(tab.id, { type: 'MENU_TRANSLATE', srcUrl: info.srcUrl })
      .then((r) => { if (!r?.handled) runImageViewer(tab.id, info.srcUrl); })
      .catch(() => runImageViewer(tab.id, info.srcUrl));
  }
});


// ---------- Gemini: read and translate with a vision model ----------
// ---------- Chapter context: the contexts (scenes) of the whole chapter and which images belong to each, made once per chapter ----------
// Used only to understand the story (names, relationships, tone, forms of address); it is never translated.
// url -> context text of this run. The first request analyses ALL pages of the chapter, finds the contexts (scenes) in it
// and says which images belong to which context; every translation request then gets the context of the images it contains.
let pageContexts = new Map();
const CONTEXT_SCALE = 0.4;                      // pages are shrunk to this fraction of their size for the context request
const CONTEXT_MAX_BYTES = 14 * 1024 * 1024;     // total size of the context request; pages are shrunk further if above
const CONTEXT_VERSION = 8;                      // stored contexts of another version are made again

// Every image / piece sent for translation is first shrunk to SEND_SCALE of its width and height (JPEG, base64).
// Boxes come back normalized 0-1000, so the full-resolution blob kept locally is still used for drawing.
const SEND_SCALE = 0.7;
async function scaledBlob(blob, scale, quality = 0.92) {
  const bmp = await createImageBitmap(blob);
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; // JPEG has no transparency
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return await c.convertToBlob({ type: 'image/jpeg', quality });
}
async function scaledForSend(blob) {
  const out = await scaledBlob(blob, SEND_SCALE, 0.92);
  return { mime: 'image/jpeg', data: bytesToBase64(new Uint8Array(await out.arrayBuffer())) };
}

// Pages of one chapter are in the same folder on the server; that folder is the key
function chapterKey(srcUrl) {
  try {
    const u = new URL(srcUrl);
    return u.origin + u.pathname.replace(/[^/]*$/, '');
  } catch (e) {
    return srcUrl;
  }
}

// Prefix for a prompt: the context(s) of exactly the images in this request. entries = [{ label, srcUrl }]
function contextBlockFor(entries) {
  const groups = new Map(); // context text -> labels
  for (const e of entries || []) {
    const text = pageContexts.get(e.srcUrl);
    if (!text) continue;
    if (!groups.has(text)) groups.set(text, []);
    groups.get(text).push(e.label);
  }
  if (!groups.size) return '';
  const rule = 'only to understand the characters, relationships, setting and tone. Do not translate it, and do not copy its wording';
  if (groups.size === 1 && [...groups.values()][0].length === entries.length) {
    return `Context of ${entries.length > 1 ? 'these images' : 'this image'}, ${rule}:\n${[...groups.keys()][0]}\n\n`;
  }
  const lines = [...groups].map(([text, labels]) => `- Images ${labels.join(', ')}: ${text}`).join('\n');
  return `Contexts (scenes) of the images in this request, ${rule}. Each context applies ONLY to the images named before it:\n${lines}\n\n`;
}

// Loads the stored contexts of this chapter into pageContexts when they cover every url of the list. Returns true if it did.
async function loadStoredContexts(list) {
  if (!list.length) return false;
  const { chapterCtx = {} } = await chrome.storage.local.get('chapterCtx');
  const e = chapterCtx[chapterKey(list[0])];
  if (!e || e.v !== CONTEXT_VERSION || !e.map || !Array.isArray(e.contexts)) return false;
  if (!list.every((u) => e.contexts[e.map[u]])) return false;
  for (const u of list) pageContexts.set(u, e.contexts[e.map[u]]);
  return true;
}

// First request of a run: sends ALL pages of the chapter (shrunk to CONTEXT_SCALE), asks how many contexts there are and which
// images belong to each. Made once per chapter, then stored. Failure: translate without context.
async function prepareChapterContext(tabId, list, apiKey, target) {
  pageContexts = new Map();
  if (!list.length) return;
  try {
    if (await loadStoredContexts(list)) {
      console.log('[Context] dùng bối cảnh đã lưu của chương');
      return;
    }
    let pages = []; // { srcUrl, blob } with blob already shrunk
    for (const srcUrl of list) {
      if (cancelCheck()) return;
      try {
        const blob = await loadImageBlob(tabId, srcUrl);
        pages.push({ srcUrl, blob: await scaledBlob(blob, CONTEXT_SCALE, 0.7) });
      } catch (err) {
        console.warn('[Context] bỏ qua ảnh', srcUrl, err.message);
      }
    }
    if (!pages.length) return;
    // Keep the whole request under the size limit: shrink all pages again if needed
    for (let tries = 0; tries < 3 && pages.reduce((n, p) => n + p.blob.size, 0) * 1.37 > CONTEXT_MAX_BYTES; tries++) {
      pages = await Promise.all(pages.map(async (p) => ({ srcUrl: p.srcUrl, blob: await scaledBlob(p.blob, 0.7, 0.6) })));
    }
    const n = pages.length;
    const parts = [{ text: `These are ALL ${n} pages of one comic/manga chapter, in reading order. Each page is labeled "Image N", N from 0 to ${n - 1}. A very tall page is one image.
Find the distinct CONTEXTS in the chapter. A context is one continuous scene or situation: the same place and time with the same group of characters. Start a new context only when the scene, place, time or the group of characters really changes; do not make one context per page. Contexts follow the reading order.
Every image belongs to exactly one context, and every context lists the images that belong to it.
For each context write a short briefing for a translator into ${target}, plain text, at most 120 words, no markdown, in this form:
Characters: name and role of each character in this context.
Setting: where and when.
Tone: the mood and the way people speak.
Relationships: how the characters are related or close (family, colleagues, lovers, teacher and student, and so on). Do not give pronouns or forms of address.
Return ONLY JSON in this form: {"contexts":[{"images":[0,1,2],"text":"Characters: ... Setting: ... Tone: ... Relationships: ..."}]}` }];
    for (let i = 0; i < n; i++) {
      parts.push({ text: `Image ${i}:` });
      parts.push({ inline_data: { mime_type: 'image/jpeg', data: bytesToBase64(new Uint8Array(await pages[i].blob.arrayBuffer())) } });
    }
    const body = JSON.stringify({
      contents: [{ parts }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0 },
    });
    const result = await geminiRotate(apiKey, body, (t, model) => {
      const o = parseJsonText(t, model);
      if (!o || !Array.isArray(o.contexts) || !o.contexts.length) throw new Error(`${model}: không có bối cảnh trong kết quả`);
      return o;
    });
    // image index -> context index (first claim wins); images nobody claimed join the context of the image before them
    const contexts = result.contexts.map((c) => String(c && c.text || '').trim());
    const owner = new Array(n).fill(-1);
    result.contexts.forEach((c, ci) => {
      for (const v of (c && Array.isArray(c.images) ? c.images : [])) {
        const i = Number(v);
        if (Number.isInteger(i) && i >= 0 && i < n && owner[i] === -1) owner[i] = ci;
      }
    });
    let last = owner.find((o) => o !== -1);
    if (last === undefined) last = 0;
    for (let i = 0; i < n; i++) {
      if (owner[i] === -1) owner[i] = last;
      else last = owner[i];
    }
    const map = {};
    pages.forEach((pg, i) => {
      map[pg.srcUrl] = owner[i];
      if (contexts[owner[i]]) pageContexts.set(pg.srcUrl, contexts[owner[i]]);
    });
    console.log(`[Context] ${contexts.length} bối cảnh cho ${n} ảnh`, result.contexts.map((c, ci) => ({
      context: ci + 1,
      images: owner.map((o, i) => (o === ci ? i : -1)).filter((i) => i >= 0),
      text: contexts[ci],
    })));
    const { chapterCtx = {} } = await chrome.storage.local.get('chapterCtx');
    chapterCtx[chapterKey(list[0])] = { v: CONTEXT_VERSION, at: Date.now(), contexts, map };
    await chrome.storage.local.set({ chapterCtx });
  } catch (err) {
    console.warn('[Context] không tạo được bối cảnh chương, dịch không có bối cảnh', err);
  }
}

// How every block is translated: faithful in meaning, natural and in the voice of the comic
function translationStyle(target) {
  return `a faithful translation into ${target}. Keep the exact meaning: do not add, omit or soften content. Write fluent, natural ${target} that fits the comic, not word-for-word: match the speaker's tone and mood (casual, angry, shy, formal, teasing), keep the relationship and pronouns implied by the scene, and render slang, idioms and jokes by their meaning. Let sentence endings and interjections carry the emotion (surprise, doubt, anger, affection). Keep names, honorifics and terms consistent across all blocks.`;
}
const TARGET_NAMES = {
  'vi': 'Vietnamese',
  'en': 'English',
  'zh-CN': 'Simplified Chinese',
  'zh-TW': 'Traditional Chinese',
  'ja': 'Japanese',
  'ko': 'Korean',
  'th': 'Thai',
  'id': 'Indonesian',
  'ms': 'Malay',
  'fil': 'Filipino',
  'km': 'Khmer',
  'lo': 'Lao',
  'my': 'Burmese',
  'mn': 'Mongolian',
  'hi': 'Hindi',
  'bn': 'Bengali',
  'ur': 'Urdu',
  'ta': 'Tamil',
  'te': 'Telugu',
  'mr': 'Marathi',
  'gu': 'Gujarati',
  'pa': 'Punjabi',
  'kn': 'Kannada',
  'ml': 'Malayalam',
  'ne': 'Nepali',
  'si': 'Sinhala',
  'ar': 'Arabic',
  'fa': 'Persian',
  'he': 'Hebrew',
  'tr': 'Turkish',
  'kk': 'Kazakh',
  'uz': 'Uzbek',
  'az': 'Azerbaijani',
  'ka': 'Georgian',
  'hy': 'Armenian',
  'ru': 'Russian',
  'uk': 'Ukrainian',
  'be': 'Belarusian',
  'fr': 'French',
  'de': 'German',
  'es': 'Spanish',
  'pt': 'Portuguese',
  'it': 'Italian',
  'nl': 'Dutch',
  'sv': 'Swedish',
  'no': 'Norwegian',
  'da': 'Danish',
  'fi': 'Finnish',
  'is': 'Icelandic',
  'pl': 'Polish',
  'cs': 'Czech',
  'sk': 'Slovak',
  'hu': 'Hungarian',
  'ro': 'Romanian',
  'bg': 'Bulgarian',
  'sr': 'Serbian',
  'hr': 'Croatian',
  'sl': 'Slovenian',
  'et': 'Estonian',
  'lv': 'Latvian',
  'lt': 'Lithuanian',
  'el': 'Greek',
  'sq': 'Albanian',
  'mk': 'Macedonian',
  'bs': 'Bosnian',
  'ca': 'Catalan',
  'eu': 'Basque',
  'gl': 'Galician',
  'ga': 'Irish',
  'cy': 'Welsh',
  'sw': 'Swahili',
  'am': 'Amharic',
  'af': 'Afrikaans',
  'ha': 'Hausa',
  'yo': 'Yoruba',
  'ig': 'Igbo',
  'zu': 'Zulu',
  'eo': 'Esperanto',
  'la': 'Latin',
};

// Gemini key comes from the account (issued by the server). Account.require() already refreshed the info before translating.
async function getGeminiKey() {
  const key = await Account.geminiKey();
  if (!key) throw new Error('Chưa có khóa từ máy chủ. Hãy đăng nhập trong side panel.');
  return key;
}

function bytesToBase64(bytes) {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

// Model list, tried in order. The model that worked last time is remembered and called first next time.
const GEMINI_MODELS = [
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
];
const CYCLE_WAIT_MS = 5000; // after a full pass through all models, wait 5s then try again
const MAX_CYCLES = 2;

async function getSavedModelIndex() {
  const { geminiModelIndex } = await chrome.storage.local.get({ geminiModelIndex: 0 });
  return geminiModelIndex < GEMINI_MODELS.length ? geminiModelIndex : 0;
}

// Call one model once; errors are thrown so the caller can switch to another model
// Each request has a 60-second limit; on timeout, give up and switch to the next model (geminiRotate)
const GEMINI_TIMEOUT_MS = 60000;
async function requestGemini(apiKey, model, body) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
    });
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new Error(`${model}: quá ${GEMINI_TIMEOUT_MS / 1000} giây, chuyển mô hình khác`);
    }
    throw err;
  }
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 150);
    throw new Error(`${model}: HTTP ${res.status} ${detail}`);
  }
  const data = await res.json();
  logGeminiUsage(model, data);
  return (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
}

// Token usage of the whole run: Gemini returns it in usageMetadata of every response
let geminiTokens = { requests: 0, prompt: 0, output: 0, thoughts: 0, total: 0 };
function logGeminiUsage(model, data) {
  const u = data && data.usageMetadata;
  if (!u) return;
  const prompt = u.promptTokenCount || 0;
  const output = u.candidatesTokenCount || 0;
  const thoughts = u.thoughtsTokenCount || 0;
  const total = u.totalTokenCount || prompt + output + thoughts;
  geminiTokens.requests++;
  geminiTokens.prompt += prompt;
  geminiTokens.output += output;
  geminiTokens.thoughts += thoughts;
  geminiTokens.total += total;
  const finish = data?.candidates?.[0]?.finishReason;
  console.log(`[Token] ${model}: gửi ${prompt} | trả về ${output}${thoughts ? ' | suy nghĩ ' + thoughts : ''} | tổng ${total}`
    + (finish && finish !== 'STOP' ? ` | finishReason ${finish}` : '')
    + ` || cả lượt: ${geminiTokens.requests} request, tổng ${geminiTokens.total} token (gửi ${geminiTokens.prompt}, trả về ${geminiTokens.output}${geminiTokens.thoughts ? ', suy nghĩ ' + geminiTokens.thoughts : ''})`);
}

// Try the models in order; parse(text) reads the result, and errors here also switch to the next model
async function geminiRotate(apiKey, body, parse) {
  const start = await getSavedModelIndex();
  const errors = [];
  // Errors never end the loop: after a full pass through all models, wait CYCLE_WAIT_MS and start another pass,
  // until a model succeeds. It only stops when the user cancels, or the API key itself is rejected (retrying cannot help).
  const isKeyError = (m) => /HTTP (401|403)|API key not valid|API_KEY_INVALID/i.test(m);
  for (let cycle = 1; ; cycle++) {
    for (let k = 0; k < GEMINI_MODELS.length; k++) {
      if (cancelCheck()) throw new Error('Đã hủy');
      const idx = (start + k) % GEMINI_MODELS.length;
      const model = GEMINI_MODELS[idx];
      try {
        const text = await requestGemini(apiKey, model, body);
        const value = parse(text, model);
        await chrome.storage.local.set({ geminiModelIndex: idx });
        return value;
      } catch (err) {
        errors.push(err.message);
        if (errors.length > 20) errors.shift();
        console.warn('[Gemini]', err.message);
        if (isKeyError(err.message)) throw new Error('API key bị từ chối: ' + err.message);
      }
    }
    console.warn(`[Gemini] hết vòng ${cycle}, nghỉ ${CYCLE_WAIT_MS / 1000}s rồi thử lại từ đầu`);
    await new Promise((r) => setTimeout(r, CYCLE_WAIT_MS));
  }
}

function parseJsonText(text, model) {
  try {
    return JSON.parse(text.replace(/```json|```/g, '').trim());
  } catch (_) {
    throw new Error(`${model}: trả về không phải JSON`);
  }
}

// Call for one image
async function callGemini(apiKey, base64, mime, targetLang, srcUrl = null) {
  const target = TARGET_NAMES[targetLang] || targetLang;
  const prompt = `${contextBlockFor(srcUrl ? [{ label: '0', srcUrl }] : [])}This image is a comic/manga page or a screenshot containing speech bubbles or caption text.
Find every block of readable text.
1. MERGE: Adjacent or closely positioned dialogue lines/segments that share the SAME font size MUST be merged into ONE single object with a combined bounding box (never split consecutive lines of the same font size that sit close together).
2. SPLIT: Adjacent lines or segments that have DIFFERENT font sizes MUST be split into separate independent objects - never merge different font sizes even if they are right next to each other.
For each block return:
- "original": the exact text as written, in its original language, word for word and character for character, with the same punctuation and capitalization. Where the text is printed on separate lines, put a \\n (backslash and n, the JSON newline) at each line break so the line structure is kept; do not join the lines with spaces.
- "translated": ${translationStyle(target)}
- "addBackgroundColor": the exact hex colour of the background directly behind the text: the fill of the bubble or box, or the artwork colour under the text when there is no bubble (e.g. "#ffffff"). Read it from the background, not from the letters.
- "fillColor": the exact hex colour of the letters themselves (e.g. "#000000").
- "bubble_box": [ymin, xmin, ymax, xmax], integers normalized to 0-1000 relative to the image size. Its meaning depends on how the text is presented:
  * speech bubble (round, oval, cloud, spiky): the outer edge of the bubble outline, touching its leftmost, rightmost, topmost and bottommost points.
  * rectangular dialogue or caption box (square or rounded rectangle, narration box): the ENTIRE box including its border.
  * text with NO bubble or box (lettering placed directly on the artwork): only a tight box around the text characters, including their outline/stroke/glow, and nothing else.
  Never include the bubble tail/pointer, other bubbles, or surrounding artwork. For a rectangular box or caption, the vertical edges must hug the text: ymin just above the top of the first line, ymax just below the bottom of the last line, and do not extend further down over the artwork. Check the height against the number of lines: a box with one or two lines of text is not as tall as a box with four.
- "text_box": [ymin, xmin, ymax, xmax] of the printed text lines, same 0-1000 normalization. It must cover ALL the text completely: ymin at the top of the first line, ymax at the bottom of the last line, xmin at the leftmost letter of the widest line, and xmax at the rightmost letter or punctuation of the widest line. Measure the widest line to its last character and never cut off a letter at either side.
- "shape": "ellipse" only if the bubble is round, oval, cloud-like or spiky; "rect" for rectangular/square boxes and for text with no bubble.
- "fontSize": the height of one line of text (from the top of the tallest letter to the bottom of the lowest letter of one line) as a plain number on the SAME 0-1000 scale as the boxes, where 1000 = the full height of the image. Only the number, no unit, no font name. Example: letters 50px tall in a 2000px-tall image -> 25.
- "wordGap": the horizontal space between two neighbouring words on the same line of this block, as a plain number on the same 0-1000 scale as the boxes. Use the widest space between words in the block. Use 0 when the block has only one word.
- "lineSpacing": the distance from the top of one line of text to the top of the next line, as a plain number on the same 0-1000 scale. Use 0 when the block has only one line.
- "angle": Skew/tilt angle of the text block in degrees, default 0.
- "rotation": Rotation angle of the text block in degrees, default 0.
- "lines": the number of printed text lines in this block, as an integer (1 for a single line, 2 for two lines, and so on). Count the lines of the text exactly as printed.
Only translate dialogue, narration and caption text. Do not return a block for text that has no meaning on its own: punctuation or dots only (..., !, ?), or filler interjections such as Ah, Uh, Um, Oh, Hmm, Huh, Ha, Haha when they are not part of a real sentence. SKIP all sound effects and onomatopoeia (stylized or hand-lettered words for noises, ambient sounds, heartbeats, whispering, footsteps, impacts, laughter or crying sounds, etc., e.g. "ドキドキ", "ざわざわ", "BAM", "thump", "bisbis"), as well as isolated interjections or mimetic words that only describe the scene rather than being spoken or narrated. Do not return a block for them at all.
You MUST ALWAYS return the JSON, even when the image is blank or has no text at all: in that case return {"blocks":[]}. Never answer with an empty reply or plain text.
Return ONLY JSON in this form: {"blocks":[{"original":"...","translated":"...","addBackgroundColor":"#ffffff","fillColor":"#000000","bubble_box":[0,0,0,0],"text_box":[0,0,0,0],"shape":"ellipse","fontSize":25,"wordGap":0,"lineSpacing":0,"angle":0,"rotation":0,"lines":1}]}`;

  const body = JSON.stringify({
    contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mime, data: base64 } }] }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0 },
  });
  const parsed = await geminiRotate(apiKey, body, parseJsonText);
  return Array.isArray(parsed.blocks) ? parsed.blocks : [];
}

// Gemini may return a box as [ymin, xmin, ymax, xmax] or a list of several boxes;
// with several boxes, merge them into one box that encloses all of them
function normalizeBox(raw) {
  if (!Array.isArray(raw) || !raw.length) return null;
  const boxes = Array.isArray(raw[0]) ? raw : [raw];
  let ymin = Infinity, xmin = Infinity, ymax = -Infinity, xmax = -Infinity;
  for (const bx of boxes) {
    if (!Array.isArray(bx)) continue;
    // The model often adds non-numeric items (e.g. "rect" after the coordinates): keep only the 4 coordinate numbers
    const nums = bx.filter((v) => typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))));
    if (nums.length !== 4) continue;
    const [a, b2, c, d] = nums.map((v) => Number(v));
    ymin = Math.min(ymin, a);
    xmin = Math.min(xmin, b2);
    ymax = Math.max(ymax, c);
    xmax = Math.max(xmax, d);
  }
  if (ymin === Infinity) return null;
  return [ymin, xmin, ymax, xmax];
}

// Normalization scale: always use 1000 for both axes
function boxDenominators(blocks) {
  return { dx: 1000, dy: 1000 };
}

// Convert the box list from Gemini into items to overlay on the page
// Match Gemini results to each image in the batch. Use the index first; if the index is missing or wrong, fall back to order.
function mapImageResults(result, count) {
  const list = Array.isArray(result.images) ? result.images : [];
  const byIndex = new Map();
  for (const e of list) {
    const idx = Number(e && e.index);
    if (Number.isInteger(idx) && idx >= 0 && idx < count) {
      let blocks = e.blocks || [];
      console.log(`[BLANK] ảnh ${idx}: blank=${e.blank} | màu "${e.color}" | ${e.summary || ''}`);
      if (e.blank === true && blocks.length) {
        console.warn(`[BLANK] ảnh ${idx} được báo là ảnh trống nhưng có ${blocks.length} khối, bỏ các khối này (vòng kiểm tra lại sẽ hỏi lại)`);
        blocks = [];
      }
      byIndex.set(idx, blocks);
    }
  }
  // Don't guess by position: an image whose index Gemini did not return correctly gets null so it is re-sent alone
  const noIndexes = list.length === count && list.every((e) => e && e.index === undefined);
  return Array.from({ length: count }, (_, i) => {
    if (byIndex.has(i)) return byIndex.get(i);
    if (noIndexes) return list[i].blocks || [];
    return null;
  });
}

// Size of one line of the original text (source-image px) = edge along the line direction / number of lines.
// Horizontal text: divide box height by the number of lines; vertical text: divide box width by the number of columns.
function linePitch(b, raw) {
  const n = Math.round(Number(b.lines));
  if (!Number.isFinite(n) || n < 1 || n > 30) return null;
  const span = b.vertical ? raw.x1 - raw.x0 : raw.y1 - raw.y0;
  const pitch = span / n;
  return pitch >= 6 ? Math.round(pitch) : null;
}

// Tight box around the real text strokes: enclose the pixels inside the Gemini box that differ clearly from the background color.
// The Gemini box is usually wider than the text, so measuring directly on the image gives a more accurate original text size.
function inkBounds(data, W, raw, bg) {
  const x0 = Math.max(0, Math.floor(raw.x0)), x1 = Math.ceil(raw.x1);
  const y0 = Math.max(0, Math.floor(raw.y0)), y1 = Math.ceil(raw.y1);
  const w = x1 - x0, h = y1 - y0;
  if (w < 4 || h < 4) return null;
  const rows = new Uint16Array(h);
  const cols = new Uint16Array(w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = ((y0 + y) * W + (x0 + x)) * 4;
      const d = Math.abs(data[o] - bg.r) + Math.abs(data[o + 1] - bg.g) + Math.abs(data[o + 2] - bg.b);
      if (d > 200) { rows[y]++; cols[x]++; }
    }
  }
  const first = (arr) => { for (let i = 0; i < arr.length; i++) if (arr[i] >= 2) return i; return -1; };
  const last = (arr) => { for (let i = arr.length - 1; i >= 0; i--) if (arr[i] >= 2) return i; return -1; };
  const ty0 = first(rows), ty1 = last(rows), tx0 = first(cols), tx1 = last(cols);
  if (ty0 < 0 || tx0 < 0 || ty1 - ty0 < 3 || tx1 - tx0 < 3) return null;
  let count = 0;
  for (let i = 0; i < h; i++) count += rows[i];
  return { x0: x0 + tx0, x1: x0 + tx1 + 1, y0: y0 + ty0, y1: y0 + ty1 + 1, count, area: w * h };
}

// Joins the texts of two blocks that are being merged WITHOUT repeating what one of them already says:
// - one text contains the other (ignoring case, spaces and punctuation): keep the longer one only
// - the end of the first text is the start of the second (2 or more words): write the shared part once
// - otherwise the two texts are joined with a space
function joinNoDup(first, second) {
  const a = String(first || '').trim(), b = String(second || '').trim();
  if (!a) return b;
  if (!b) return a;
  const norm = (t) => t.toLowerCase().normalize('NFC').replace(/[\s\p{P}\p{S}]+/gu, '');
  const na = norm(a), nb = norm(b);
  if (!nb || na.includes(nb)) return a;
  if (!na || nb.includes(na)) return b;
  const wa = a.split(/\s+/), wb = b.split(/\s+/);
  const nwa = wa.map(norm), nwb = wb.map(norm);
  for (let k = Math.min(wa.length, wb.length) - 1; k >= 2; k--) {
    let same = true;
    for (let i = 0; i < k; i++) if (!nwa[wa.length - k + i] || nwa[wa.length - k + i] !== nwb[i]) { same = false; break; }
    if (same) return wa.concat(wb.slice(k)).join(' ');
  }
  return `${a} ${b}`;
}

// Two blocks stacked right against each other (the same bubble cut in two by the piece boundary, or a bubble the model split in
// two): their left and right edges are about the same, and the top of the lower one is at most MERGE_Y_GAP px below the bottom
// of the upper one. They are merged into ONE block: boxes joined, texts joined top to bottom.
const MERGE_Y_GAP = 5;     // largest vertical gap (px) between the two boxes to merge them
const MERGE_X_TOL = 0.1;   // left and right edges may differ by up to 10% of the wider box (at least 8px)
function mergeTwoItems(top, bot) {
  const area = (b) => (b.x1 - b.x0) * (b.y1 - b.y0);
  const main = area(top.box) >= area(bot.box) ? top : bot; // colours, shape, rotation come from the larger block
  const union = (p, q) => (p && q ? { x0: Math.min(p.x0, q.x0), y0: Math.min(p.y0, q.y0), x1: Math.max(p.x1, q.x1), y1: Math.max(p.y1, q.y1) } : (p || q || null));
  const avg = (p, q) => (Number.isFinite(p) && Number.isFinite(q) ? (p + q) / 2 : (Number.isFinite(p) ? p : q));
  return {
    ...main,
    box: union(top.box, bot.box),
    original: joinNoDup(top.original, bot.original),
    translated: joinNoDup(top.translated, bot.translated),
    raw: union(top.raw, bot.raw),
    fromBubble: !!(top.fromBubble || bot.fromBubble),
    shape: top.shape === 'ellipse' || bot.shape === 'ellipse' ? 'ellipse' : 'rect',
    linePx: avg(top.linePx, bot.linePx),
    lines: (top.lines || 0) + (bot.lines || 0) || null,
    fontPx: avg(top.fontPx, bot.fontPx),
    inkBox: union(top.inkBox, bot.inkBox),
    bubbleRect: union(top.bubbleRect, bot.bubbleRect),
  };
}
function canMergeItems(a, b) {
  const [top, bot] = a.box.y0 <= b.box.y0 ? [a, b] : [b, a];
  const wide = Math.max(top.box.x1 - top.box.x0, bot.box.x1 - bot.box.x0);
  const tol = Math.max(8, MERGE_X_TOL * wide);
  if (Math.abs(top.box.x0 - bot.box.x0) > tol || Math.abs(top.box.x1 - bot.box.x1) > tol) return false;
  return Math.abs(bot.box.y0 - top.box.y1) <= MERGE_Y_GAP;
}
function mergeAdjacentItems(items) {
  const out = items.slice();
  let again = true;
  while (again) {
    again = false;
    for (let i = 0; i < out.length && !again; i++) {
      for (let j = i + 1; j < out.length; j++) {
        if (!canMergeItems(out[i], out[j])) continue;
        const [top, bot] = out[i].box.y0 <= out[j].box.y0 ? [out[i], out[j]] : [out[j], out[i]];
        console.log('[MERGE] gộp 2 khối liền kề', { trên: top.translated, dưới: bot.translated });
        out[i] = mergeTwoItems(top, bot);
        out.splice(j, 1);
        again = true;
        break;
      }
    }
  }
  return out;
}

// Two expanded boxes may overlap (two speech bubbles touching): cut at the midpoint
// of the gap between the two original text boxes, never cutting into the original text of the box itself
function avoidOverlap(items) {
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i], b = items[j];
      if (!a.raw || !b.raw) continue;
      if (a.fromBubble && b.fromBubble) continue; // bubble box is accurate, no cut needed
      const A = a.box, B = b.box;
      if (A.x1 <= B.x0 || B.x1 <= A.x0 || A.y1 <= B.y0 || B.y1 <= A.y0) continue;
      const ra = a.raw, rb = b.raw;
      const gapY = Math.max(rb.y0 - ra.y1, ra.y0 - rb.y1);
      const gapX = Math.max(rb.x0 - ra.x1, ra.x0 - rb.x1);
      if (gapY <= 0 && gapX <= 0) continue; // original text already overlaps: not processed
      if (gapY >= gapX) {
        const [up, down, rUp, rDown] = ra.y1 <= rb.y0 ? [a, b, ra, rb] : [b, a, rb, ra];
        const mid = (rUp.y1 + rDown.y0) / 2;
        if (!up.tight) up.box.y1 = Math.min(up.box.y1, Math.max(rUp.y1, mid)); // tight boxes (letter scan) are never cut
        if (!down.tight) down.box.y0 = Math.max(down.box.y0, Math.min(rDown.y0, mid));
      } else {
        const [left, right, rLeft, rRight] = ra.x1 <= rb.x0 ? [a, b, ra, rb] : [b, a, rb, ra];
        const mid = (rLeft.x1 + rRight.x0) / 2;
        if (!left.tight) left.box.x1 = Math.min(left.box.x1, Math.max(rLeft.x1, mid));
        if (!right.tight) right.box.x0 = Math.max(right.box.x0, Math.min(rRight.x0, mid));
      }
    }
  }
}

// When two blocks overlap (bubble with text, bubble with bubble, sub with sub): shrink both toward the center by SHRINK_SCALE.
// Do not move the blocks, do not cut bubbles.
// Shrink ratio when two blocks overlap (default 90% of original size; adjust here for testing)
const SHRINK_SCALE = 0.9;
// Small overlap (below OVERLAP_TOL of the smaller box's area) is accepted, no shrinking
const OVERLAP_TOL = 0.15;
// Overlap above this level (bubble-bubble or sub-sub) merges the two blocks into one
const MERGE_TOL = 0.7;
// false: overlapping blocks are NOT merged into one (each block keeps its own box)
const MERGE_OVERLAPPING = false;
function mergeItems(a, c) {
  const u = (p, q) => ({ x0: Math.min(p.x0, q.x0), y0: Math.min(p.y0, q.y0), x1: Math.max(p.x1, q.x1), y1: Math.max(p.y1, q.y1) });
  a.original = joinNoDup(a.original, c.original);
  a.translated = joinNoDup(a.translated, c.translated);
  a.box = u(a.box, c.box);
  if (a.raw && c.raw) a.raw = u(a.raw, c.raw);
  if (a.bubbleRect && c.bubbleRect) a.bubbleRect = u(a.bubbleRect, c.bubbleRect);
  else a.bubbleRect = a.bubbleRect || c.bubbleRect || null;
  if (a.inkBox && c.inkBox) a.inkBox = u(a.inkBox, c.inkBox);
  if (a.fontPx != null && c.fontPx != null) a.fontPx = Math.min(a.fontPx, c.fontPx);
  a.merged = true;
  // Shrink state is recomputed from the new boxes
  a._s = 1;
  a._x0 = { ...a.box };
  a._b0 = a.bubbleRect ? { ...a.bubbleRect } : null;
  delete a._origBubble;
  delete a._shrunk;
}
const area = (r) => (r.x1 - r.x0) * (r.y1 - r.y0);
function nudgeOverlaps(items, W, H) {
  const hits = (A, B) =>
    Math.min(A.x1, B.x1) - Math.max(A.x0, B.x0) > 0 && Math.min(A.y1, B.y1) - Math.max(A.y0, B.y0) > 0;
  const bub = (it) => it.bubbleRect || it.box;
  const txt = (it) => it.raw || it.box;
  // Overlap area / area of the smaller box
  const overlapRatio = (A, B) => {
    const w = Math.min(A.x1, B.x1) - Math.max(A.x0, B.x0);
    const h = Math.min(A.y1, B.y1) - Math.max(A.y0, B.y0);
    if (w <= 0 || h <= 0) return 0;
    return (w * h) / Math.max(1e-6, Math.min(area(A), area(B)));
  };
  const sig = (A, B) => overlapRatio(A, B) > OVERLAP_TOL;
  const conflicts = (x, y) =>
    sig(bub(x), txt(y)) || sig(bub(y), txt(x)) || sig(bub(x), bub(y)) || sig(x.box, y.box);
  const center = (r) => ({ x: (r.x0 + r.x1) / 2, y: (r.y0 + r.y1) / 2 });
  const scaleRect = (r, f) => {
    const c = center(r);
    return { x0: c.x - (c.x - r.x0) * f, x1: c.x + (r.x1 - c.x) * f, y0: c.y - (c.y - r.y0) * f, y1: c.y + (r.y1 - c.y) * f };
  };
  for (const it of items) {
    if (it._s == null) it._s = 1;
    if (it.bubbleRect && !it._b0) it._b0 = { ...it.bubbleRect };
    if (it.box && !it._x0) it._x0 = { ...it.box };
  }
  const setScale = (it, f) => {
    if (it._b0 && it.bubbleRect) it.bubbleRect = scaleRect(it._b0, f);
    // the text box found by the letter scan (tight) must not shrink: it already hugs the letters, shrinking it leaves the outer letters uncovered
    if (it._x0 && it.box && !it.tight) it.box = scaleRect(it._x0, f);
    it._s = f;
  };
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i], c = items[j];
        if (!a.box || !c.box) continue;
        if (MERGE_OVERLAPPING && Math.max(overlapRatio(bub(a), bub(c)), overlapRatio(a.box, c.box)) > MERGE_TOL) {
          mergeItems(a, c);
          items.splice(j, 1);
          j--;
          changed = true;
          continue;
        }
        if (!conflicts(a, c)) continue;
        for (const it of [a, c]) {
          // Each block shrinks only once to SHRINK_SCALE relative to the original, no repeated shrinking over several passes
          if (it._s > SHRINK_SCALE) { setScale(it, SHRINK_SCALE); changed = true; }
        }
      }
    }
    if (!changed) break;
  }
  // Log the overlapping pairs after shrinking: overlap % per type and the shrink ratio of each block
  const rows = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i], c = items[j];
      if (!a.box || !c.box) continue;
      const bt = Math.max(overlapRatio(bub(a), txt(c)), overlapRatio(bub(c), txt(a)));
      const bb = overlapRatio(bub(a), bub(c));
      const ss = overlapRatio(a.box, c.box);
      const m = Math.max(bt, bb, ss);
      if (m <= 0) continue;
      rows.push({
        A: String(a.original || '').slice(0, 18),
        B: String(c.original || '').slice(0, 18),
        'bubble↔chữ gốc %': Math.round(bt * 100),
        'bubble↔bubble %': Math.round(bb * 100),
        'sub↔sub %': Math.round(ss * 100),
        'co A': a._s.toFixed(2),
        'co B': c._s.toFixed(2),
      });
    }
  }
  if (rows.length) {
    console.log(`[ĐÈ] ${rows.length} cặp đang đè nhau`);
    console.table(rows);
  }
}

// Build one item from a Gemini block. raw = text box; bubble = bubble box (outer edge) if present.
// If a bubble box exists, use it directly without guessing; if it is missing or unreasonable, fall back to the old method (expand by background color).
// Hex colour from Gemini -> {r,g,b,dark}; null if it is not a valid #rrggbb
// Text colour check: if the letters are too close to the background colour (low contrast), use black or white instead
const MIN_TEXT_CONTRAST = 3; // WCAG contrast ratio; below this the colours are treated as "the same"
function relLuminance(r, g, b) {
  const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrastRatio(a, b) {
  const l1 = relLuminance(a.r, a.g, a.b), l2 = relLuminance(b.r, b.g, b.b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
// Colour used to draw the translated text: the letter colour from Gemini (fillColor), unless a colour measured on the image is close to it
// (within 60 in RGB distance), then that measured colour is used. Without fillColor, the most common measured colour is used.
function drawTextHex(b, meas) {
  const fill = hexRgb(b.fillColor);
  const measured = meas && meas.colors ? meas.colors : [];
  if (!fill) return measured.length ? measured[0].hex : '#000000';
  let best = null;
  for (const c of measured) {
    const m = hexRgb(c.hex);
    if (!m) continue;
    const d = Math.hypot(m.r - fill.r, m.g - fill.g, m.b - fill.b);
    if (best === null || d < best.d) best = { hex: c.hex, d };
  }
  return best && best.d <= 60 ? best.hex : b.fillColor;
}

function readableTextHex(textHex, bg, original) {
  const t = hexRgb(textHex);
  if (!t || !bg) return textHex;
  if (contrastRatio(t, bg) >= MIN_TEXT_CONTRAST) return textHex;
  const black = { r: 0, g: 0, b: 0 }, white = { r: 255, g: 255, b: 255 };
  const fixed = contrastRatio(black, bg) >= contrastRatio(white, bg) ? '#000000' : '#ffffff';
  console.warn(`[OCR] màu chữ ${textHex} gần giống màu nền rgb(${bg.r},${bg.g},${bg.b}), đổi thành ${fixed}`, original || '');
  return fixed;
}

function hexRgb(h) {
  if (!/^#[0-9a-f]{6}$/i.test(h || '')) return null;
  const n = parseInt(h.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return { r, g, b, dark: 0.299 * r + 0.587 * g + 0.114 * b < 128 };
}

// ---- Text region by grouping (ported from findColor_1.js) ----
// Parameters: --text-tol 150, --gap 1, --min-cluster 10, --min-similar 15, --min-block-h 10, --min-block-w 10, --h-px 10, --small-px 10,
// --gap2 = half the font size in px, never below 15 (set in buildItem). --small-px 10 (the small-block size, set in the code below). --min-group-h is not set, so the default of findColor_1.js (20) is used.
const FC_TOL = 150;
const FC_GAP = 1;
const FC_MIN_CLUSTER = 10;
const FC_MIN_SIMILAR = 15;
const FC_MIN_BLOCK_H = 10;
const FC_MIN_BLOCK_W = 10;
const FC_H_PX = 10;
const FC_SMALL_PX = 10;
const FC_MIN_GROUP_H = 20;
const FC_MAX_EXPAND = 5;
const FC_EXTRA_EXPAND = 2;

// Pixels of the frame {x0,y0,x1,y1} whose colour is within FC_TOL of target (Euclid in RGB)
function fcPoints(data, W, H, frame, target) {
  const left = Math.max(0, Math.floor(frame.x0)), top = Math.max(0, Math.floor(frame.y0));
  const right = Math.min(W, Math.ceil(frame.x1)), bottom = Math.min(H, Math.ceil(frame.y1));
  const tolSq = FC_TOL * FC_TOL;
  const points = [];
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const o = (y * W + x) * 4;
      if (data[o + 3] === 0) continue;
      const dr = data[o] - target.r, dg = data[o + 1] - target.g, db = data[o + 2] - target.b;
      if (dr * dr + dg * dg + db * db <= tolSq) points.push({ x, y });
    }
  }
  return points;
}

// Clusters: points at most eps px apart are joined (BFS on a grid). Clusters smaller than minSize are dropped.
function fcCluster(points, eps, minSize) {
  const eps2 = eps * eps;
  const grid = new Map();
  const keyOf = (cx, cy) => `${cx},${cy}`;
  points.forEach((p, i) => {
    const k = keyOf(Math.floor(p.x / eps), Math.floor(p.y / eps));
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(i);
  });
  const visited = new Uint8Array(points.length);
  const clusters = [];
  for (let i = 0; i < points.length; i++) {
    if (visited[i]) continue;
    visited[i] = 1;
    const queue = [i];
    const members = [];
    while (queue.length > 0) {
      const cur = queue.pop();
      const p = points[cur];
      members.push(p);
      const cx = Math.floor(p.x / eps), cy = Math.floor(p.y / eps);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const list = grid.get(keyOf(cx + dx, cy + dy));
          if (!list) continue;
          for (const j of list) {
            if (visited[j]) continue;
            const q = points[j];
            const ddx = q.x - p.x, ddy = q.y - p.y;
            if (ddx * ddx + ddy * ddy <= eps2) { visited[j] = 1; queue.push(j); }
          }
        }
      }
    }
    if (members.length >= minSize) clusters.push(members);
  }
  clusters.sort((a, b) => b.length - a.length);
  return clusters;
}

function fcBounds(points) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

const fcHeight = (b) => b.maxY - b.minY + 1;
const fcWidth = (b) => b.maxX - b.minX + 1;
const fcSmall = (blk) => fcWidth(blk.bounds) <= FC_SMALL_PX && fcHeight(blk.bounds) <= FC_SMALL_PX;
const fcHeightSimilar = (a, b) => Math.abs(fcHeight(a) - fcHeight(b)) <= FC_H_PX;

// Distance between two bounding boxes along the slower axis (0 when they touch or overlap)
function fcBoxGap(a, b) {
  const dx = Math.max(0, Math.max(a.minX, b.minX) - Math.min(a.maxX, b.maxX));
  const dy = Math.max(0, Math.max(a.minY, b.minY) - Math.min(a.maxY, b.maxY));
  return Math.max(dx, dy);
}

function fcUnionFind(n) {
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  return { find, union: (a, b) => { parent[find(a)] = find(b); } };
}

// Connected sets of blocks that are tall enough, close (fcBoxGap <= gap2) and of similar height; sets with at least FC_MIN_SIMILAR blocks
function fcValidComponents(indices, blocks, gap2) {
  const valid = indices.filter((i) => fcHeight(blocks[i].bounds) >= FC_MIN_BLOCK_H && fcWidth(blocks[i].bounds) >= FC_MIN_BLOCK_W);
  const n = valid.length;
  if (n < FC_MIN_SIMILAR) return [];
  const uf = fcUnionFind(n);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = blocks[valid[i]].bounds, b = blocks[valid[j]].bounds;
      if (fcHeightSimilar(a, b) && fcBoxGap(a, b) <= gap2) uf.union(i, j);
    }
  }
  const comps = new Map();
  for (let i = 0; i < n; i++) {
    const root = uf.find(i);
    if (!comps.has(root)) comps.set(root, []);
    comps.get(root).push(valid[i]);
  }
  return [...comps.values()].filter((c) => c.length >= FC_MIN_SIMILAR);
}

// Groups of blocks (findColor_1.js mergeBlocks): link close blocks that are similar in height or one of them is small;
// inside each link, take the core (similar-height blocks), attach the small blocks next to it, and keep groups tall enough.
function fcMerge(blocks, gap2, minGroupH) {
  const n = blocks.length;
  const small = blocks.map(fcSmall);
  const uf = fcUnionFind(n);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = blocks[i].bounds, b = blocks[j].bounds;
      if (fcBoxGap(a, b) > gap2) continue;
      if (small[i] || small[j] || fcHeightSimilar(a, b)) uf.union(i, j);
    }
  }
  const compMap = new Map();
  for (let i = 0; i < n; i++) {
    const root = uf.find(i);
    if (!compMap.has(root)) compMap.set(root, []);
    compMap.get(root).push(i);
  }
  const claimed = new Set();
  const groups = [];
  for (const indices of compMap.values()) {
    if (indices.length < 2) continue;
    const nonSmall = indices.filter((i) => !small[i]);
    for (const core of fcValidComponents(nonSmall, blocks, gap2)) {
      if (core.some((i) => claimed.has(i))) continue;
      const attached = [];
      for (let k = 0; k < n; k++) {
        if (!small[k] || claimed.has(k)) continue;
        if (core.some((c) => fcBoxGap(blocks[k].bounds, blocks[c].bounds) <= gap2)) attached.push(k);
      }
      const members = [...core, ...attached];
      const bounds = {
        minX: Math.min(...members.map((i) => blocks[i].bounds.minX)),
        minY: Math.min(...members.map((i) => blocks[i].bounds.minY)),
        maxX: Math.max(...members.map((i) => blocks[i].bounds.maxX)),
        maxY: Math.max(...members.map((i) => blocks[i].bounds.maxY)),
      };
      if (fcHeight(bounds) < minGroupH) continue;
      members.forEach((i) => claimed.add(i));
      groups.push({ bounds });
    }
  }
  return fcMergeAdjacent(groups, gap2);
}

// Step 5 (findColor_4baac1.js mergeAdjacentGroups): groups that are adjacent (fcBoxGap <= gap2) and of similar height are merged,
// chaining through union-find
function fcMergeAdjacent(groups, gap2) {
  const m = groups.length;
  const uf = fcUnionFind(m);
  for (let i = 0; i < m; i++) {
    for (let j = i + 1; j < m; j++) {
      const a = groups[i].bounds, b = groups[j].bounds;
      if (fcBoxGap(a, b) <= gap2 && fcHeightSimilar(a, b)) uf.union(i, j);
    }
  }
  const map = new Map();
  for (let i = 0; i < m; i++) {
    const root = uf.find(i);
    if (!map.has(root)) map.set(root, []);
    map.get(root).push(i);
  }
  return [...map.values()].map((list) => ({
    bounds: {
      minX: Math.min(...list.map((i) => groups[i].bounds.minX)),
      minY: Math.min(...list.map((i) => groups[i].bounds.minY)),
      maxX: Math.max(...list.map((i) => groups[i].bounds.maxX)),
      maxY: Math.max(...list.map((i) => groups[i].bounds.maxY)),
    },
  }));
}

// Text bounds from findColor_1.js: scan the frame, double it while no block is found (at most FC_MAX_EXPAND times),
// then always double FC_EXTRA_EXPAND more times, and merge the blocks. The group nearest to the centre of the Gemini box is the text.
function findTextGroup(data, W, H, frame, target, gap2) {
  const scan = (f) => {
    const clusters = fcCluster(fcPoints(data, W, H, f, target), FC_GAP, FC_MIN_CLUSTER);
    return clusters.map((members) => ({ bounds: fcBounds(members) }));
  };
  const doubleF = (f) => {
    const cx = (f.x0 + f.x1) / 2, cy = (f.y0 + f.y1) / 2;
    const w = (f.x1 - f.x0) * 2, h = (f.y1 - f.y0) * 2;
    return { x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 };
  };
  const coversImage = (f) => Math.floor(f.x0) <= 0 && Math.floor(f.y0) <= 0 && Math.ceil(f.x1) >= W && Math.ceil(f.y1) >= H;

  let cur = { ...frame };
  let blocks = scan(cur);
  for (let i = 0; i < FC_MAX_EXPAND && blocks.length === 0 && !coversImage(cur); i++) {
    cur = doubleF(cur);
    blocks = scan(cur);
  }
  for (let i = 0; i < FC_EXTRA_EXPAND && !coversImage(cur); i++) {
    cur = doubleF(cur);
    blocks = scan(cur);
  }

  const groups = fcMerge(blocks, gap2, FC_MIN_GROUP_H);
  if (groups.length === 0) return null;

  const cx = (frame.x0 + frame.x1) / 2, cy = (frame.y0 + frame.y1) / 2;
  const dist = (g) => {
    const b = g.bounds;
    const dx = Math.max(b.minX - cx, 0, cx - b.maxX);
    const dy = Math.max(b.minY - cy, 0, cy - b.maxY);
    return dx * dx + dy * dy;
  };
  groups.sort((a, b) => dist(a) - dist(b));
  return groups[0].bounds;
}

// ---- Letter-bounds scan (ported from scan_white.js) ----
// Fixed parameters: --stop 30 --white 1 --text-tol 80 --white-mode channel --gap 15
// 1) From the centre of Gemini's text box scan UP -> minY and DOWN -> maxY (rows: letter colour = reset, white = whiteRun++, other = badRun++;
//    stop after SCAN_STOP rows in a row that are white or "other").
// 2) The vertical line through the centre (x = cx, minY..maxY) is moved LEFT / RIGHT one column at a time; a column counts while it still has a letter-colour pixel
//    on [minY, maxY]. Stop after SCAN_GAP columns in a row without letters -> minX / maxX.
const SCAN_STOP = 30;      // --stop (fallback when Gemini gave no usable font size; otherwise stop = half the font size in px)
const SCAN_GAP = 15;       // --gap (fallback when Gemini gave no usable font size; otherwise gap = half the font size in px)
const SCAN_WHITE_TOL = 1;  // --white
const SCAN_TEXT_TOL = 80;  // --text-tol
const SCAN_WHITE = [255, 255, 255];
const SCAN_SPAN = 0.2;     // width of the centre strip used when scanning up/down (20% of the box width)

// 'channel' mode: every channel differs by <= tol. data is RGBA (4 bytes per pixel).
function scanIsNear(data, o, c, tol) {
  return Math.abs(data[o] - c[0]) <= tol && Math.abs(data[o + 1] - c[1]) <= tol && Math.abs(data[o + 2] - c[2]) <= tol;
}

function scanVertical(data, W, H, box, dir, textColor, stop = SCAN_STOP) {
  const isW = (o) => scanIsNear(data, o, SCAN_WHITE, SCAN_WHITE_TOL);
  const isT = (o) => scanIsNear(data, o, textColor, SCAN_TEXT_TOL);
  const x0 = Math.max(0, Math.floor(box.x0)), x1 = Math.min(W - 1, Math.ceil(box.x1));
  const y0 = Math.max(0, Math.floor(box.y0)), y1 = Math.min(H - 1, Math.ceil(box.y1));
  const cx = Math.round((x0 + x1) / 2), cy = Math.round((y0 + y1) / 2);
  const hx = Math.max(2, Math.round((x1 - x0) * SCAN_SPAN / 2));
  const xa = Math.max(x0, cx - hx), xb = Math.min(x1, cx + hx);
  const classify = (y) => {
    let w = false;
    for (let x = xa; x <= xb; x++) {
      const o = (y * W + x) * 4;
      if (isT(o)) return 2;
      if (!w && isW(o)) w = true;
    }
    return w ? 1 : 0;
  };
  const to = dir === 'up' ? 0 : H - 1, step = dir === 'up' ? -1 : 1; // not limited by Gemini's box: only the image edge
  // White rows: only remember the FIRST white row of each run of white rows (whiteStart);
  // once the white run reaches `stop` rows, whiteStart becomes `last`.
  let last = null, whiteRun = 0, badRun = 0, whiteStart = null, done = false;
  for (let y = cy; step < 0 ? y >= to : y <= to; y += step) {
    const c = classify(y);
    if (c === 2) { last = y; whiteRun = 0; badRun = 0; whiteStart = null; }
    else if (c === 1) {
      if (whiteRun === 0) whiteStart = y;
      badRun = 0;
      if (++whiteRun >= stop) { last = whiteStart; done = true; break; }
    } else { whiteRun = 0; whiteStart = null; if (++badRun >= stop) break; }
  }
  if (!done && whiteStart !== null) last = whiteStart; // image ended while inside a white run
  return last;
}

function scanHorizontal(data, W, H, box, minY, maxY, dir, textColor, gap = SCAN_GAP) {
  const x0 = Math.max(0, Math.floor(box.x0)), x1 = Math.min(W - 1, Math.ceil(box.x1));
  const cx = Math.round((x0 + x1) / 2);
  const ya = Math.max(0, Math.floor(minY)), yb = Math.min(H - 1, Math.ceil(maxY));
  const colHasInk = (x) => {
    for (let y = ya; y <= yb; y++) if (scanIsNear(data, (y * W + x) * 4, textColor, SCAN_TEXT_TOL)) return true;
    return false;
  };
  const to = dir === 'left' ? 0 : W - 1, step = dir === 'left' ? -1 : 1; // not limited by Gemini's box: only the image edge
  let last = null, run = 0;
  for (let x = cx; step < 0 ? x >= to : x <= to; x += step) {
    if (colHasInk(x)) { last = x; run = 0; }
    else if (++run >= gap) break;
  }
  return last;
}

// Returns {minX, maxX, minY, maxY} (inclusive pixels, any of them null when not found) or null when Gemini gave no valid letter colour.
function checkBoxEdges(data, W, H, raw, hex, fontPx, wordGapPx = null) {
  const half = Number.isFinite(fontPx) && fontPx > 0 ? Math.max(5, Math.round(fontPx / 2)) : null; // half the font size
  const stop = half !== null ? half : SCAN_STOP; // stop = half the font size
  const gap = wordGapPx != null ? Math.max(15, Math.round(wordGapPx)) : SCAN_GAP;   // gap = the word gap in px, never below 15
  if (!/^#[0-9a-f]{6}$/i.test(hex || '')) return null;
  const textColor = [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
  const minY = scanVertical(data, W, H, raw, 'up', textColor, stop);
  const maxY = scanVertical(data, W, H, raw, 'down', textColor, stop);
  if (minY === null || maxY === null) return { minX: null, maxX: null, minY, maxY, stop, gap };
  const minX = scanHorizontal(data, W, H, raw, minY, maxY, 'left', textColor, gap);
  const maxX = scanHorizontal(data, W, H, raw, minY, maxY, 'right', textColor, gap);
  return { minX, maxX, minY, maxY, stop, gap };
}

// Exact text_box on the original image, in pixels: [x0, y0, x1, y1] (dy = offset of the piece in the original image)
function pxArr(r, dy = 0) {
  return [Math.round(r.x0), Math.round(r.y0 + dy), Math.round(r.x1), Math.round(r.y1 + dy)];
}

// Blocks with no meaning on their own: punctuation only, or filler interjections (Ah, Uh, Um, ...)
const FILLER_WORDS = new Set(['ah', 'ahh', 'uh', 'uhm', 'um', 'umm', 'oh', 'ooh', 'eh', 'hm', 'hmm', 'mm', 'mmm', 'huh', 'ha', 'haha', 'hehe', 'hah', 'heh', 'ugh']);
function isMeaningless(b) {
  const words = String(b.original || '').toLowerCase().normalize('NFC')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return true; // punctuation only, or empty
  return words.every((w) => FILLER_WORDS.has(w));
}

function buildItem(b, raw, bubble, data, W, H, clipY, strict) {
  if (isMeaningless(b)) {
    console.log('[FILTER] bỏ khối không có nghĩa:', b.original);
    return null;
  }
  const y0lim = clipY ? clipY.y0 : 0;
  const y1lim = clipY ? clipY.y1 : H;
  const area = (r) => Math.max(1, (r.x1 - r.x0) * (r.y1 - r.y0));
  let box, bg, fromBubble = false;
  if (bubble && area(bubble) <= area(raw) * 40) {
    if (shapeOf(b) === 'ellipse') {
      // round/oval bubble: the box is the bubble united with the text box
      box = {
        x0: Math.max(0, Math.min(bubble.x0, raw.x0)),
        x1: Math.min(W, Math.max(bubble.x1, raw.x1)),
        y0: Math.max(y0lim, Math.min(bubble.y0, raw.y0)),
        y1: Math.min(y1lim, Math.max(bubble.y1, raw.y1)),
      };
    } else {
      // rectangular box: the drawn box is Gemini's bubble_box; the text is fitted inside it
      box = {
        x0: Math.max(0, bubble.x0),
        x1: Math.min(W, bubble.x1),
        y0: Math.max(y0lim, bubble.y0),
        y1: Math.min(y1lim, bubble.y1),
      };
    }
    bg = dominantColor(data, W, Math.floor(box.x0), Math.floor(box.y0), Math.ceil(box.x1), Math.ceil(box.y1)); // inside the drawn frame (the area that gets covered)
    fromBubble = true;
  } else {
    const r = analyzeBox(data, W, H, raw);
    bg = r.bg;
    box = { x0: r.box.x0, x1: r.box.x1, y0: Math.max(y0lim, r.box.y0), y1: Math.min(y1lim, r.box.y1) };
  }
  // Colours come from Gemini: addBackgroundColor = box background, fillColor = letters (white/black if missing)
  const gemBg = hexRgb(b.addBackgroundColor);
  if (gemBg) bg = gemBg;
  // Text area is almost empty (no text strokes): the block was wrongly assigned to this image -> discard
  let ink = inkBounds(data, W, raw, bg);
  // Text box has no strokes but the bubble does: Gemini placed the text box off target, so use the whole bubble
  if (!ink && bubble) {
    const bb = { x0: Math.max(0, Math.floor(bubble.x0)), y0: Math.max(0, Math.floor(bubble.y0)), x1: Math.min(W, Math.ceil(bubble.x1)), y1: Math.min(H, Math.ceil(bubble.y1)) };
    const ink2 = inkBounds(data, W, bb, dominantColor(data, W, bb.x0, bb.y0, bb.x1, bb.y1));
    if (ink2) {
      console.warn('[OCR] text_box không có nét chữ, dùng bong bóng thay thế', { original: b.original, raw, bubble: bb });
      raw = bb;
      bg = dominantColor(data, W, bb.x0, bb.y0, bb.x1, bb.y1);
      box = { x0: bb.x0, x1: bb.x1, y0: Math.max(y0lim, bb.y0), y1: Math.min(y1lim, bb.y1) };
      ink = ink2;
    }
  }
  // Strict mode (only for blocks in the last round, where the model is more likely to hallucinate): the real text area must have a fairly uniform background color
  // and a reasonable amount of text strokes; drawing/noise areas are dropped instead of drawing a sub over the artwork.
  // (Automatic discard of blocks without text strokes was removed: every block Gemini returns is kept.)
  const ellipse = fromBubble && shapeOf(b) === 'ellipse';
  const finalBg = gemBg || { r: 255, g: 255, b: 255, dark: false };
  const geminiText = /^#[0-9a-f]{6}$/i.test(b.fillColor || '') ? b.fillColor : '#000000';
  // Text is searched inside the bubble (shrunk by 10% so its outline is not counted), because the bubble interior is clean.
  // The box found by inkBounds can run out onto the artwork, so it is only used when there is no bubble.
  let searchBox = ink || raw;
  if (bubble && area(bubble) <= area(raw) * 40) {
    const bw = bubble.x1 - bubble.x0, bh = bubble.y1 - bubble.y0;
    searchBox = { x0: bubble.x0 + bw * 0.1, x1: bubble.x1 - bw * 0.1, y0: bubble.y0 + bh * 0.1, y1: bubble.y1 - bh * 0.1 };
  }
  const meas = measureTextAround(data, W, H, searchBox, bg, fromBubble && shapeOf(b) === 'ellipse'); // font size and text colours measured on the image
  const fontPx0 = fontPxFrom(b, clipY ? clipY.y1 - clipY.y0 : H); // font size from Gemini
  // Text region by grouping (findColor_1.js); the old edge scan is kept as the fallback when no group is found
  const letterRgb = hexRgb(geminiText); // no fillColor: search with black
  const gap2 = fontPx0 != null ? Math.max(15, Math.round(fontPx0 / 2)) : SCAN_GAP; // gap2 = half the font size, never below 15
  const groupBounds = letterRgb
    ? findTextGroup(data, W, H, { x0: raw.x0, y0: raw.y0, x1: raw.x1, y1: raw.y1 }, letterRgb, gap2)
    : null;
  if (groupBounds) {
    const r = { x0: groupBounds.minX, y0: groupBounds.minY, x1: groupBounds.maxX + 1, y1: groupBounds.maxY + 1 };
    if (r.x1 - r.x0 >= 4 && r.y1 - r.y0 >= 4) raw = r;
    console.log('[GROUP] ' + b.original, 'gap2', gap2, '-> khung', raw);
  } else {
    const edgeCheck = checkBoxEdges(data, W, H, raw, geminiText, fontPx0, wordGapPxFrom(b, clipY ? clipY.y1 - clipY.y0 : H));
    if (edgeCheck) {
      // snap the box onto the letters found by the scan (inclusive pixels -> +1 for the far edges)
      const r = { x0: raw.x0, y0: raw.y0, x1: raw.x1, y1: raw.y1 };
      if (edgeCheck.minY !== null) r.y0 = edgeCheck.minY;
      if (edgeCheck.maxY !== null) r.y1 = edgeCheck.maxY + 1;
      if (edgeCheck.minX !== null) r.x0 = edgeCheck.minX;
      if (edgeCheck.maxX !== null) r.x1 = edgeCheck.maxX + 1;
      r.x0 = Math.max(0, r.x0); r.y0 = Math.max(0, r.y0); r.x1 = Math.min(W, r.x1); r.y1 = Math.min(H, r.y1);
      if (r.x1 - r.x0 >= 4 && r.y1 - r.y0 >= 4) raw = r;
      console.log('[CHECK] khung Gemini', b.original, { fontPx: fontPx0, stop: edgeCheck.stop, gap: edgeCheck.gap }, edgeCheck, '-> khung đã chỉnh', raw);
    }
  }
  const spacingPx = lineSpacingPx(b, clipY ? clipY.y1 - clipY.y0 : H);
  const lineHeight = spacingPx != null ? Math.round(spacingPx) : (meas ? Math.round(meas.span / meas.lines) : linePitch(b, ink || box));
  b.fontPx = fontPx0 != null ? Math.round(fontPx0 * 10) / 10 : null;
  b.lineHeight = lineHeight;
  b.textColors = meas ? meas.colors : [];
  b.measuredLines = meas ? meas.lines : null;
  b.measuredFrom = meas ? meas.from : null;
  return {
    // the drawn box is the text box from Gemini (no bubble box), with no gap around the text
    box: { x0: raw.x0, y0: raw.y0, x1: raw.x1, y1: raw.y1 }, conf: 100, original: b.original || '', translated: b.translated, raw,
    tight: true,
    fromBubble, shape: 'rect', // only square boxes
    bg: finalBg, // Gemini's background colour
    textHex: readableTextHex(drawTextHex(b, meas), finalBg, b.original),
    textColors: meas ? meas.colors : [], // every text colour found, with its share of the ink // Gemini's letter colour, switched to black/white if it blends into the background
    // rotation: turn of the text block (degrees); angle: skew/tilt (degrees). Both default to 0.
    rotation: Number.isFinite(Number(b.rotation)) ? Number(b.rotation) : 0,
    angle: Number.isFinite(Number(b.angle)) ? Number(b.angle) : 0,
    lines: Number.isFinite(Number(b.lines)) && Number(b.lines) >= 1 ? Math.round(Number(b.lines)) : null,
    linePx: lineHeight,
    // Gemini's font_size is relative to the height of the image piece being sent (for a tall image, the piece, not the whole image)
    fontPx: fontPx0,
    inkBox: ink ? { x0: ink.x0, y0: ink.y0, x1: ink.x1, y1: ink.y1 } : null,
    bubbleRect: bubble ? { x0: bubble.x0, y0: bubble.y0, x1: bubble.x1, y1: bubble.y1 } : null,
  };
}

// Font size from Gemini: fontSize is a number on the 0-1000 scale of the image (piece) height -> px = fontSize / 1000 * H
function fontPxFrom(b, H) {
  const f = Number(b.fontSize);
  if (!Number.isFinite(f) || f <= 0 || f > 400) return null;
  // The image sent to Gemini is H * SEND_SCALE tall. When that is at most 1000, the returned font size is used as px directly
  if (Math.round(H * SEND_SCALE) <= 1000) return f >= 5 ? f : null;
  const px = (f / 1000) * H;
  return px >= 5 && px <= H ? px : null;
}
// Word gap from Gemini in px, same rule as fontPxFrom: wordGap is on the 0-1000 scale of the image height
function wordGapPxFrom(b, H) {
  const f = Number(b.wordGap);
  if (!Number.isFinite(f) || f <= 0 || f > 400) return null;
  if (Math.round(H * SEND_SCALE) <= 1000) return f;
  return (f / 1000) * H;
}
// Line spacing from Gemini: lineSpacing on the same 0-1000 scale -> px between the tops of two lines
function lineSpacingPx(b, H) {
  const f = Number(b.lineSpacing);
  if (!Number.isFinite(f) || f <= 0 || f > 400) return null;
  const px = (f / 1000) * H;
  return px >= 6 && px <= H ? px : null;
}

// ---------- Measure the text itself: font size from the cap height, and the text colours ----------
// The text is found as the ink (pixels clearly different from the background) inside the box, and the lines are the runs of rows
// that contain ink. The colours and the line height come from here; the font size comes from Gemini.
const CAP_RATIO = 0.7;  // cap height / font size. The font is unknown, so this is an estimate for comic lettering
const INK_DIFF = 200;   // same threshold as inkBounds: a pixel is ink when it differs from the background by more than this
function rgbToHex(c) {
  return '#' + [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
}
function measureText(data, W, H, box, bg, ellipse = false) {
  // ellipse: only pixels inside the ellipse inscribed in the box are used (a round bubble's outline lies outside it)
  const ecx = (box.x0 + box.x1) / 2, ecy = (box.y0 + box.y1) / 2;
  const erx = (box.x1 - box.x0) / 2, ery = (box.y1 - box.y0) / 2;
  const x0 = Math.max(0, Math.floor(box.x0)), x1 = Math.min(W, Math.ceil(box.x1));
  const y0 = Math.max(0, Math.floor(box.y0)), y1 = Math.min(H, Math.ceil(box.y1));
  const w = x1 - x0, h = y1 - y0;
  if (w < 4 || h < 4 || !bg) return null;
  const isInk = new Uint8Array(w * h);
  const rowCount = new Uint16Array(h);
  let total = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (ellipse) {
        const ex = (x0 + x + 0.5 - ecx) / erx, ey = (y0 + y + 0.5 - ecy) / ery;
        if (ex * ex + ey * ey > 1) continue;
      }
      const o = ((y0 + y) * W + (x0 + x)) * 4;
      if (Math.abs(data[o] - bg.r) + Math.abs(data[o + 1] - bg.g) + Math.abs(data[o + 2] - bg.b) > INK_DIFF) {
        isInk[y * w + x] = 1;
        rowCount[y]++;
        total++;
      }
    }
  }
  if (!total) return null;
  // Text lines = runs of rows that contain ink (at least 2 pixels, run at least 3 rows high, so single specks are ignored)
  const runs = [];
  let start = -1;
  for (let y = 0; y <= h; y++) {
    const on = y < h && rowCount[y] >= 2;
    if (on && start < 0) start = y;
    if (!on && start >= 0) {
      if (y - start >= 3) runs.push([start, y - 1]);
      start = -1;
    }
  }
  if (!runs.length) return null;
  const heights = runs.map(([a, b]) => b - a + 1).sort((p, q) => p - q);
  const capPx = heights[Math.floor(heights.length / 2)]; // median line height = cap height
  // Colours of the ink pixels: quantize, then merge close colours; keep groups with at least 5% of the ink
  const bins = new Map();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!isInk[y * w + x]) continue;
      const o = ((y0 + y) * W + (x0 + x)) * 4;
      const key = ((data[o] >> 4) << 8) | ((data[o + 1] >> 4) << 4) | (data[o + 2] >> 4);
      const e = bins.get(key);
      if (e) { e.n++; e.r += data[o]; e.g += data[o + 1]; e.b += data[o + 2]; }
      else bins.set(key, { n: 1, r: data[o], g: data[o + 1], b: data[o + 2] });
    }
  }
  const groups = [];
  for (const e of [...bins.values()].sort((p, q) => q.n - p.n)) {
    const c = { r: e.r / e.n, g: e.g / e.n, b: e.b / e.n, n: e.n };
    const g = groups.find((gr) => Math.abs(gr.r - c.r) + Math.abs(gr.g - c.g) + Math.abs(gr.b - c.b) < 60);
    if (!g) { groups.push(c); continue; }
    const t = g.n + c.n;
    g.r = (g.r * g.n + c.r * c.n) / t;
    g.g = (g.g * g.n + c.g * c.n) / t;
    g.b = (g.b * g.n + c.b * c.n) / t;
    g.n = t;
  }
  const colors = groups
    .filter((g) => g.n / total >= 0.05)
    .slice(0, 4)
    .map((g) => ({ hex: rgbToHex(g), share: Math.round((g.n / total) * 100) }));
  const span = runs[runs.length - 1][1] - runs[0][0] + 1;
  return { capPx, fontPx: capPx / CAP_RATIO, lines: runs.length, span, colors };
}

// Same as measureText, but when the box has no text under it, the box is doubled (same centre, twice the width and height) and measured again
function measureTextAround(data, W, H, box, bg, ellipse = false) {
  const m = measureText(data, W, H, box, bg, ellipse);
  if (m) return { ...m, from: 'khung' };
  const cx = (box.x0 + box.x1) / 2, cy = (box.y0 + box.y1) / 2;
  const hw = box.x1 - box.x0, hh = box.y1 - box.y0;
  const m2 = measureText(data, W, H, { x0: cx - hw, x1: cx + hw, y0: cy - hh, y1: cy + hh }, bg, ellipse);
  return m2 ? { ...m2, from: 'khung x2' } : null;
}
// Shape: prefer the shape field. If it is missing or invalid, take the
// 'ellipse'/'rect' value the model accidentally put in the coordinate array. If neither exists, return '' (process as normal).
function shapeOf(b) {
  const s = String(b.shape || '').trim().toLowerCase();
  if (s === 'ellipse' || s === 'rect') return s;
  for (const arr of [b.bubble_box, b.text_box, b.box]) {
    if (!Array.isArray(arr)) continue;
    const tag = arr.find((v) => typeof v === 'string' && /^\s*(ellipse|rect)\s*$/i.test(v));
    if (tag) return tag.trim().toLowerCase();
  }
  return '';
}

// Read the text box and bubble box of one block (normalized 0-1000)
// List of boxes [ymin, xmin, ymax, xmax] in one box field (non-numeric items dropped)
function rectsOf(raw) {
  if (!Array.isArray(raw) || !raw.length) return [];
  const boxes = Array.isArray(raw[0]) ? raw : [raw];
  const out = [];
  for (const bx of boxes) {
    if (!Array.isArray(bx)) continue;
    const isNum = (v) => typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)));
    let nums = bx.filter(isNum);
    // The model sometimes appends the other fields into the array, e.g. [755,555,955,755,'ellipse',4,false,35]:
    // when the first 4 items are numbers, take them as the box and ignore the rest
    if (nums.length !== 4 && bx.length > 4 && bx.slice(0, 4).every(isNum)) nums = bx.slice(0, 4);
    if (nums.length !== 4) continue;
    out.push(nums.map(Number));
  }
  return out;
}

// Take only the first box of each field (bubble_box, text_box). When the model returns several boxes in one block
// the later ones are ignored, not merged.
// ---- Piece previews in the console (so you can see exactly what was sent to Gemini) ----
const LOG_PIECE_THUMBS = true;
async function thumbDataUrl(blob, maxW = 160, maxH = 400) {
  const bmp = await createImageBitmap(blob);
  const srcW = bmp.width, srcH = bmp.height; // read before close(), which resets the size
  const scale = Math.min(1, maxW / srcW, maxH / srcH);
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  const c = new OffscreenCanvas(w, h);
  c.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const out = await c.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
  return { url: `data:image/jpeg;base64,${bytesToBase64(new Uint8Array(await out.arrayBuffer()))}`, w, h, srcW, srcH };
}

// Print one piece as an image in a collapsed console group: label, size, and the thumbnail
async function logPieceThumb(label, blob) {
  if (!LOG_PIECE_THUMBS) return;
  try {
    const t = await thumbDataUrl(blob);
    console.groupCollapsed(`[PIECE] ${label} — ${t.srcW}×${t.srcH}px`);
    console.log(`%c `, `background: url("${t.url}") no-repeat center / contain; padding: ${Math.floor(t.h / 2)}px ${Math.floor(t.w / 2)}px; border: 1px solid #555;`);
    console.groupEnd();
  } catch (err) {
    console.warn(`[PIECE] không tạo được ảnh xem trước cho ${label}`, err);
  }
}

// A box that is very thin and sits on the top or bottom edge of the image (or piece) is almost always a wrong box from the model.
function isEdgeSliver(r, H) {
  return (r.y1 - r.y0) < H * 0.04 && (r.y0 < H * 0.03 || r.y1 > H * 0.97);
}

// Drop a bubble box that is an edge sliver; the caller then falls back to the text box or skips the block
function sanitizeBubble(r, H, b) {
  if (r && isEdgeSliver(r, H)) {
    console.warn('[OCR] bong bóng sát mép và quá mỏng, bỏ qua bong bóng', { original: b.original, rect: r });
    return null;
  }
  return r;
}

function blockBoxes(b) {
  const bubbleNb = rectsOf(b.bubble_box)[0] || rectsOf(b.box)[0] || null;
  const textNb = rectsOf(b.text_box)[0] || bubbleNb;
  return { textNb, bubbleNb };
}

function itemsFromBlocks(blocks, bitmap, strict) {
  const W = bitmap.width;
  const H = bitmap.height;
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  const data = ctx.getImageData(0, 0, W, H).data;
  const items = [];
  const { dx, dy } = boxDenominators(blocks);
  const toRect = (nb) => ({ x0: (nb[1] / dx) * W, y0: (nb[0] / dy) * H, x1: (nb[3] / dx) * W, y1: (nb[2] / dy) * H });
  for (const b of blocks) {
    if (!b || !b.translated) continue;
    const { textNb, bubbleNb } = blockBoxes(b);
    if (!textNb) {
      console.warn('[OCR] bỏ khối: thiếu/không đọc được text_box', b);
      continue;
    }
    let raw = toRect(textNb);
    const bubbleR = sanitizeBubble(bubbleNb ? toRect(bubbleNb) : null, H, b);
    if (isEdgeSliver(raw, H)) {
      if (!bubbleR) { console.warn('[OCR] text_box sát mép, giữ nguyên khung', { original: b.original, raw }); }
      if (bubbleR) {
        console.warn('[OCR] text_box sát mép, dùng bong bóng', { original: b.original, raw, bubble: bubbleR });
        raw = bubbleR;
      }
    }
    if (raw.x1 - raw.x0 < 4 || raw.y1 - raw.y0 < 4) {
      // keep the block: a tiny box is padded to 4px around its centre
      const cx = (raw.x0 + raw.x1) / 2, cy = (raw.y0 + raw.y1) / 2;
      raw = { x0: cx - 2, x1: cx + 2, y0: cy - 2, y1: cy + 2 };
    }
    const gemPx = { x0: raw.x0, y0: raw.y0, x1: raw.x1, y1: raw.y1 };
    const it = buildItem(b, raw, bubbleR, data, W, H, null, strict);
    if (it) {
      items.push(it);
      b.text_box_px = pxArr(gemPx);       // Gemini's text_box in image pixels
      b.text_box_px_scan = pxArr(it.raw); // after the letter scan (what is actually used)
    }
  }
  const merged = mergeAdjacentItems(items);
  avoidOverlap(merged);
  nudgeOverlaps(merged, W, H);
  return merged;
}

// ---- Relocate a text_box that has no letter colour around its centre ----
// If no pixel of the letter colour (fillColor) lies within 2 x the font size of the centre of text_box, the box is doubled
// around its centre and cut out. The crops are sent to Gemini in ONE request, which returns the text box inside each crop; the new box replaces text_box.
const RELOCATE_TOL = 60;  // per-channel tolerance for "letter colour"

async function relocateBlocks(apiKey, blocks, blob) {
  if (!blocks || !blocks.length) return;
  try {
    const bmp = await createImageBitmap(blob);
    const W = bmp.width, H = bmp.height;
    const canvas = new OffscreenCanvas(W, H);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    const data = ctx.getImageData(0, 0, W, H).data;

    const todo = [];
    for (const b of blocks) {
      if (!b || !b.translated || !Array.isArray(b.text_box) || b.text_box.length !== 4) continue;
      const c = hexRgb(/^#[0-9a-f]{6}$/i.test(b.fillColor || '') ? b.fillColor : '#000000'); // no fillColor: black
      const nums = b.text_box.map(Number);
      if (!c || nums.some((v) => !Number.isFinite(v))) continue;
      const x0 = (nums[1] / 1000) * W, x1 = (nums[3] / 1000) * W;
      const y0 = (nums[0] / 1000) * H, y1 = (nums[2] / 1000) * H;
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      // search a circle around the centre, radius = 2 x font size (font size from Gemini; fallback: the box height)
      const fs = fontPxFrom(b, H);
      const R = 2 * (fs != null ? fs : (y1 - y0));
      let found = false;
      for (let yy = Math.max(0, Math.floor(cy - R)); yy <= Math.min(H - 1, Math.ceil(cy + R)) && !found; yy++) {
        for (let xx = Math.max(0, Math.floor(cx - R)); xx <= Math.min(W - 1, Math.ceil(cx + R)); xx++) {
          if ((xx - cx) ** 2 + (yy - cy) ** 2 > R * R) continue;
          if (scanIsNear(data, (yy * W + xx) * 4, [c.r, c.g, c.b], RELOCATE_TOL)) { found = true; break; }
        }
      }
      if (!found) todo.push({ b, x0, y0, x1, y1, cx, cy });
    }
    if (!todo.length) return;

    const crops = [];
    for (const t of todo) {
      const w = (t.x1 - t.x0) * 2, h = (t.y1 - t.y0) * 2;
      const rx0 = Math.max(0, Math.floor(t.cx - w / 2)), ry0 = Math.max(0, Math.floor(t.cy - h / 2));
      const rx1 = Math.min(W, Math.ceil(t.cx + w / 2)), ry1 = Math.min(H, Math.ceil(t.cy + h / 2));
      const cw = rx1 - rx0, ch = ry1 - ry0;
      if (cw < 4 || ch < 4) continue;
      const cc = new OffscreenCanvas(cw, ch);
      cc.getContext('2d').drawImage(canvas, rx0, ry0, cw, ch, 0, 0, cw, ch);
      const cb = await cc.convertToBlob({ type: 'image/png' });
      crops.push({ t, rx0, ry0, cw, ch, base64: bytesToBase64(new Uint8Array(await cb.arrayBuffer())) });
    }
    if (!crops.length) return;

    const parts = [{ text: 'Each image below is a crop of a comic page around ONE text block. For each crop i, find the printed text letters inside it ' +
      '(the tight box around the letters only, not the bubble or box) and return that box as [ymin, xmin, ymax, xmax], integers normalized 0-1000 ' +
      'relative to that crop image. If a crop has no text, return null for its text_box. Return ONLY JSON: {"results":[{"index":0,"text_box":[0,0,0,0]}]}' }];
    crops.forEach((c, i) => {
      parts.push({ text: `Crop ${i}:` });
      parts.push({ inline_data: { mime_type: 'image/png', data: c.base64 } });
    });
    const body = JSON.stringify({
      contents: [{ parts }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0 },
    });
    const res = await geminiRotate(apiKey, body, parseJsonText);
    const list = res && Array.isArray(res.results) ? res.results : [];
    for (const r of list) {
      const c = crops[Number(r && r.index)];
      if (!c || !Array.isArray(r.text_box) || r.text_box.length !== 4) continue;
      const v = r.text_box.map(Number);
      if (v.some((n) => !Number.isFinite(n))) continue;
      const px0 = c.rx0 + (v[1] / 1000) * c.cw, px1 = c.rx0 + (v[3] / 1000) * c.cw;
      const py0 = c.ry0 + (v[0] / 1000) * c.ch, py1 = c.ry0 + (v[2] / 1000) * c.ch;
      c.t.b.text_box = [Math.round((py0 / H) * 1000), Math.round((px0 / W) * 1000), Math.round((py1 / H) * 1000), Math.round((px1 / W) * 1000)];
      console.log('[RELOCATE] ' + c.t.b.original, '-> text_box', c.t.b.text_box);
    }
  } catch (err) {
    console.warn('[RELOCATE] bỏ qua, lỗi:', err && err.message ? err.message : err);
  }
}

// Image that is almost one color (black/white separator): no need to send to Gemini
function isBlankBitmap(bmp) {
  const w = 256;
  const h = Math.max(8, Math.min(2400, Math.round((w * bmp.height) / bmp.width)));
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const n = w * h;
  let mr = 0, mg = 0, mb = 0;
  for (let i = 0; i < n; i++) { mr += d[i * 4]; mg += d[i * 4 + 1]; mb += d[i * 4 + 2]; }
  mr /= n; mg /= n; mb /= n;
  let diff = 0;
  for (let i = 0; i < n; i++) {
    if (Math.abs(d[i * 4] - mr) + Math.abs(d[i * 4 + 1] - mg) + Math.abs(d[i * 4 + 2] - mb) > 40) diff++;
  }
  return diff < 6;
}

// Hard-state the number of images so Gemini does not skip images without text
function countReminder(n) {
  return `\n\nThis request contains exactly ${n} image${n === 1 ? '' : 's'}: labels "Image 0" to "Image ${n - 1}". The "images" array MUST have exactly ${n} entries, one for EVERY index from 0 to ${n - 1}. An image with no text at all (pure artwork, mostly black or empty, a cropped panel) STILL gets its own entry with an empty array, for example {"index":2,"summary":"pot on a table, no text","blocks":[]}. Never omit an entry because the image has nothing to translate.`;
}

const BATCH_MAX_IMAGES = 10; // 10 images per request
const PARALLEL_REQUESTS = 3; // number of requests running at the same time (Promise.all)
const SPLIT_DEPTH = 2; // if Gemini returns fewer entries than images sent, split the batch in two requests (run together) up to this many levels deep
const BATCH_PAUSE_MS = 3000; // pause after each group of requests before sending the next group
const BATCH_MAX_BYTES = 10 * 1024 * 1024;
const LAST_ROUND = 3; // round 1 for all images; rounds 2 and 3 only retry images whose request failed (empty images are not rechecked)

// Load an image as a Blob. Blob images can only be read in the page that created them,
// so ask the content script to read them and send back a data URL.
async function loadImageBlob(tabId, srcUrl) {
  if (srcUrl.startsWith('blob:')) {
    if (tabId == null) throw new Error('Thiếu tab để đọc ảnh blob:');
    const r = await chrome.tabs.sendMessage(tabId, { type: 'FETCH_BLOB', url: srcUrl }).catch(() => null);
    if (!r || r.error || !r.dataUrl) {
      throw new Error('Không đọc được ảnh blob:' + (r && r.error ? ' (' + r.error + ')' : ''));
    }
    return await (await fetch(r.dataUrl)).blob();
  }
  const res = await fetch(srcUrl);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.blob();
}

// Translate all images: send several images in one request, split into batches when there are too many or they are too heavy
// Raw Gemini block data returned for each image (url -> blocks), used for logging at the end
let geminiReport = new Map();

async function translateAllGemini(tabId, urls, stats = { drawn: 0 }) {
  geminiReport = new Map();
  geminiTokens = { requests: 0, prompt: 0, output: 0, thoughts: 0, total: 0 };
  busyStopped = false;
  const { targetLang } = await getSettings();
  const target = TARGET_NAMES[targetLang] || targetLang;
  const apiKey = await getGeminiKey();
  const list = [...new Set(urls)];

  // First request: analyse all pages of the chapter into contexts (scenes) and which images belong to each
  await prepareChapterContext(tabId, list, apiKey, target);

  const loaded = [];
  for (const srcUrl of list) {
    try {
      const blob = await loadImageBlob(tabId, srcUrl);
      const mime = (blob.type || 'image/png').split(';')[0];
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) throw new Error(`định dạng ${mime}`);
      const bmp = await createImageBitmap(blob);
      const tall = SPLIT_TALL_IMAGES && bmp.height > TALL_LIMIT;
      const blank = !tall && isBlankBitmap(bmp);
      bmp.close();
      loaded.push({ srcUrl, blob, mime, tall, blank });
    } catch (err) {
      console.warn('[Gemini] bỏ qua ảnh', srcUrl, err.message);
    }
  }

  const prompt = `You are given several images, each labeled "Image N". They are comic/manga pages or screenshots with speech bubbles or caption text.
For each image, find every block of readable text.
1. MERGE: Adjacent or closely positioned dialogue lines/segments that share the SAME font size MUST be merged into ONE single object with a combined bounding box (never split consecutive lines of the same font size that sit close together).
2. SPLIT: Adjacent lines or segments that have DIFFERENT font sizes MUST be split into separate independent objects - never merge different font sizes even if they are right next to each other.
For each block return:
- "original": the exact text as written, in its original language, word for word and character for character, with the same punctuation and capitalization. Where the text is printed on separate lines, put a \\n (backslash and n, the JSON newline) at each line break so the line structure is kept; do not join the lines with spaces.
- "translated": ${translationStyle(target)}
- "addBackgroundColor": the exact hex colour of the background directly behind the text: the fill of the bubble or box, or the artwork colour under the text when there is no bubble (e.g. "#ffffff"). Read it from the background, not from the letters.
- "fillColor": the exact hex colour of the letters themselves (e.g. "#000000").
- "bubble_box": [ymin, xmin, ymax, xmax], integers normalized to 0-1000 relative to THAT image's size. Its meaning depends on how the text is presented:
  * speech bubble (round, oval, cloud, spiky): the outer edge of the bubble outline, touching its leftmost, rightmost, topmost and bottommost points.
  * rectangular dialogue or caption box (square or rounded rectangle, narration box): the ENTIRE box including its border.
  * text with NO bubble or box (lettering placed directly on the artwork): only a tight box around the text characters, including their outline/stroke/glow, and nothing else.
  Never include the bubble tail/pointer, other bubbles, or surrounding artwork. For a rectangular box or caption, the vertical edges must hug the text: ymin just above the top of the first line, ymax just below the bottom of the last line, and do not extend further down over the artwork. Check the height against the number of lines: a box with one or two lines of text is not as tall as a box with four.
- "text_box": [ymin, xmin, ymax, xmax] of the printed text lines, same 0-1000 normalization. It must cover ALL the text completely: ymin at the top of the first line, ymax at the bottom of the last line, xmin at the leftmost letter of the widest line, and xmax at the rightmost letter or punctuation of the widest line. Measure the widest line to its last character and never cut off a letter at either side.
- "shape": "ellipse" only if the bubble is round, oval, cloud-like or spiky; "rect" for rectangular/square boxes and for text with no bubble.
- "fontSize": the height of one line of text (from the top of the tallest letter to the bottom of the lowest letter of one line) as a plain number on the SAME 0-1000 scale as the boxes, where 1000 = the full height of the image. Only the number, no unit, no font name. Example: letters 50px tall in a 2000px-tall image -> 25.
- "wordGap": the horizontal space between two neighbouring words on the same line of this block, as a plain number on the same 0-1000 scale as the boxes. Use the widest space between words in the block. Use 0 when the block has only one word.
- "lineSpacing": the distance from the top of one line of text to the top of the next line, as a plain number on the same 0-1000 scale. Use 0 when the block has only one line.
- "angle": Skew/tilt angle of the text block in degrees, default 0.
- "rotation": Rotation angle of the text block in degrees, default 0.
- "lines": the number of printed text lines in this block, as an integer (1 for a single line, 2 for two lines, and so on). Count the lines of the text exactly as printed.
Only translate dialogue, narration and caption text. Do not return a block for text that has no meaning on its own: punctuation or dots only (..., !, ?), or filler interjections such as Ah, Uh, Um, Oh, Hmm, Huh, Ha, Haha when they are not part of a real sentence. SKIP all sound effects and onomatopoeia (stylized or hand-lettered words for noises, ambient sounds, heartbeats, whispering, footsteps, impacts, laughter or crying sounds, etc., e.g. "ドキドキ", "ざわざわ", "BAM", "thump", "bisbis"), as well as isolated interjections or mimetic words that only describe the scene rather than being spoken or narrated. Do not return a block for them at all. Never mix blocks between images.
Return ONLY JSON in this form: {"images":[{"index":0,"summary":"...","color":"plain white","blank":false,"blocks":[{"original":"...","translated":"...","addBackgroundColor":"#ffffff","fillColor":"#000000","bubble_box":[0,0,0,0],"text_box":[0,0,0,0],"shape":"ellipse","fontSize":25,"wordGap":0,"lineSpacing":0,"angle":0,"rotation":0,"lines":1}]}]}
Use the same index number as the "Image N" label. Return exactly one entry per label, in the same order, and never skip a label.
In "summary", write 3-8 words describing what THAT specific image shows (e.g. "woman at a desk, no text"), BEFORE listing its blocks. This keeps every block attached to the right image.
For EVERY image you MUST also return these two fields before its blocks, never leave them out: "color": the dominant colour of that image in 1-3 words (e.g. "plain white", "black", "pink room artwork", "mixed colour artwork"); "blank": true ONLY if the image has no readable text and no artwork at all (a plain white, black or single-colour gutter or empty space), otherwise false. An image with "blank": true MUST have an empty "blocks" array.
You MUST ALWAYS return the full JSON with one complete entry for every image, even when an image is blank or has no text at all: never answer with an empty reply, plain text or an empty "images" array. A blank image still gets its entry with "index", "summary", "color", "blank": true and "blocks": [].
Many consecutive images may contain no text at all (just artwork or empty space): that is normal. Return an empty "blocks" array for them. NEVER move text from one image to another to fill a gap, and never shift blocks to the previous or next image. A block belongs only to the image where its text is actually printed, and its boxes are relative to that image.`;

  let ok = 0;
  // Update progress on the in-page panel each time an image is drawn
  const progress = () => {
    stats.drawn = ok; // translateAll uses this number to refund quota for images that could not be translated
    notify(tabId, { type: 'SHOW_INFO', text: `Đang dịch: ${ok}/${list.length} ảnh...` });
  };
  progress();
  const undrawn = []; // images that have blocks from the model but could not be drawn
  const drawn = new Set(); // URL of images where at least one block was drawn
  const batchErrors = []; // images in a round-1 batch that failed with a request error
  const tallErrors = []; // tall images that errored
  const tallEmpty = []; // tall images where the model returned no blocks
  const RETRY_HINT = 'This request is sent again after an earlier request failed. Return blocks only for text that is actually printed in THAT image, with exact boxes; do not guess or invent text. If an image truly has no readable text, return an empty "blocks" array for it.';

  // Send one group of images in one request; return a blocks array per image (null = missing).
  // If Gemini returns fewer entries than images sent, split the group into two requests sent together, up to SPLIT_DEPTH levels.
  const askBatch = async (imgs, hint, depth = 0) => {
    const ctx = contextBlockFor(imgs.map((img, i) => ({ label: String(i), srcUrl: img.srcUrl })));
    const parts = [{ text: ctx + prompt + countReminder(imgs.length) + (hint ? '\n' + hint : '') }];
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      parts.push({ text: `Image ${i}:` });
      const sent = await scaledForSend(img.blob);
      parts.push({ inline_data: { mime_type: sent.mime, data: sent.data } });
    }
    const body = JSON.stringify({
      contents: [{ parts }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0 },
    });
    const result = await geminiRotate(apiKey, body, parseJsonText);
    const mapped = mapImageResults(result, imgs.length);
    const count = mapped.filter((x) => x !== null).length;
    if (count === imgs.length || imgs.length < 2 || depth >= SPLIT_DEPTH) return mapped;
    console.warn(`[OCR] lô kiểm tra lại: gửi ${imgs.length} ảnh nhưng nhận ${count}, tách thành 2 request song song`);
    const mid = Math.ceil(imgs.length / 2);
    const [a, b] = await Promise.all([
      askBatch(imgs.slice(0, mid), hint, depth + 1),
      askBatch(imgs.slice(mid), hint, depth + 1),
    ]);
    // Images the halves did not return keep the answer of this request
    return [...a, ...b].map((x, i) => (x !== null ? x : mapped[i]));
  };

  // Build the boxes and draw the translation for one image
  const showBlocks = async (img, blocks, canRecheck, round = 1) => {
    geminiReport.set(img.srcUrl, blocks);
    const bitmap = await createImageBitmap(img.blob);
    try {
      await relocateBlocks(apiKey, blocks, img.blob); // boxes with no letter colour around them are located again
      let items = itemsFromBlocks(blocks, bitmap, round === LAST_ROUND); // strict check only in the last round
      console.log(`[OCR] vòng ${round}: ${blocks.length} khối -> vẽ ${items.length}`, img.srcUrl);
      if (items.length && !cancelCheck()) {
        notify(tabId, { type: 'OVERLAY_IMAGE', srcUrl: img.srcUrl, width: bitmap.width, height: bitmap.height, items });
        ok++;
        progress();
        drawn.add(img.srcUrl);
        await markDone(tabId, img.srcUrl);
      } else if (blocks.length && !cancelCheck()) {
        // Model returned blocks but none could be drawn: record it for the log
        undrawn.push({ url: img.srcUrl, blocks: blocks.length, round });
        // If no block could be drawn, treat the image as having no text: deselect it and lock it in the side panel
        await markState(tabId, 'noText', img.srcUrl);
        console.warn(`[OCR] ảnh không vẽ được khối nào (vòng ${round}, ${blocks.length} khối)`, img.srcUrl);
      }
    } finally {
      bitmap.close();
    }
  };

  // Round 1: send in batches and draw images that already have text right away. Images returned empty or missing
  // (lite models often wrongly assign "no text") are collected to be asked again in round 2.
  // Send batches in groups of PARALLEL_REQUESTS requests at once (Promise.all). After a group finishes, process its results,
  // pause BATCH_PAUSE_MS, then send the next group.
  const askParallel = async (groups, hint, onResults) => {
    for (let k = 0; k < groups.length; k += PARALLEL_REQUESTS) {
      if (stopRequested()) break; // stopped (cancelled or server busy): do not send more requests
      const part = groups.slice(k, k + PARALLEL_REQUESTS);
      const res = await Promise.all(part.map((g) =>
        askBatch(g, hint).then((perImage) => ({ g, perImage }), (err) => ({ g, err }))
      ));
      await onResults(res);
      if (k + PARALLEL_REQUESTS < groups.length) await new Promise((r) => setTimeout(r, BATCH_PAUSE_MS));
    }
  };

  // Split images into batches by count and size
  const makeGroups = (imgs) => {
    const groups = [];
    let cur = [], curBytes = 0;
    for (const img of imgs) {
      if (cur.length && (cur.length >= BATCH_MAX_IMAGES || curBytes + img.blob.size > BATCH_MAX_BYTES)) {
        groups.push(cur);
        cur = [];
        curBytes = 0;
      }
      cur.push(img);
      curBytes += img.blob.size;
    }
    if (cur.length) groups.push(cur);
    return groups;
  };

  // One recheck round, sent in batches. Returns:
  // empty: images the model answered but returned no blocks for (or that are missing from the result)
  // failed: images whose request errored (network, quota, broken JSON); not counted toward the threshold
  const runRecheckRound = async (imgs, round) => {
    const empty = [], failed = [];
    await askParallel(makeGroups(imgs), RETRY_HINT, async (res) => {
      for (const { g: group, perImage, err } of res) {
        if (err) {
          console.error(`[OCR] lô kiểm tra lại (vòng ${round}) lỗi`, err);
      notifyBusyOnce(err);
          failed.push(...group);
          continue;
        }
        for (let i = 0; i < group.length; i++) {
          const blocks = perImage[i];
          if (blocks && blocks.length) await showBlocks(group[i], blocks, false, round);
          else empty.push(group[i]);
        }
      }
    });
    return { empty, failed };
  };

  // Round 1 covers all images in list order: normal images are sent in batches, tall images are cut into pieces and sent in batches.
  // Images that come back empty are not rechecked here; they are rechecked in rounds 2 and 3 below.
  // Drawing order no longer depends on the image type.
  let emptyImgs = [];
  let failedImgs = [];

  // Server overloaded (503/429): report only once per run, and tell the user to wait and retry
  const isBusyError = (err) => /HTTP (503|429)|high demand|quá tải/i.test(String(err && err.message || err));
  // On 503/429: stop immediately and report once
  const notifyBusyOnce = (err) => {
    console.error('[OCR] lô Gemini lỗi', err);
    if (!isBusyError(err) || busyStopped) return;
    busyStopped = true;
    notify(tabId, { type: 'SHOW_ERROR', error: 'Máy chủ đang bận, vui lòng đợi một chút rồi dịch lại.' });
  };

  // Tall image has finished all its pieces: draw it using original-image coordinates
  const onTallDone = async (r) => {
    const img = r.img;
    if (r.error) {
      tallErrors.push(img.srcUrl);
      console.error('[OCR] ảnh rất cao lỗi', img.srcUrl, r.error);
      notifyBusyOnce(r.error);
    } else if (r.items.length && !cancelCheck()) {
      notify(tabId, { type: 'OVERLAY_IMAGE', srcUrl: img.srcUrl, width: r.width, height: r.height, items: r.items });
      ok++;
      progress();
      drawn.add(img.srcUrl);
      await markDone(tabId, img.srcUrl);
    } else {
      tallEmpty.push(img.srcUrl);
    }
  };

  // Normal image: draw with showBlocks as before. Images the model returns empty for are rechecked in later rounds.
  const onWholeDone = async (r) => {
    const img = r.img;
    if (r.error) {
      batchErrors.push(img);
      notifyBusyOnce(r.error);
    } else if (!r.blocks.length) {
      emptyImgs.push(img);
    } else {
      await showBlocks(img, r.blocks, true);
    }
  };

  // One flow for all images: batch them together, route each result to the handler for its image type
  const onImageDone = (r) => (r.whole ? onWholeDone(r) : onTallDone(r));
  await geminiTallBatch(loaded.filter((x) => !x.blank), apiKey, targetLang, onImageDone);

  // Round 1 runs for all images above. Then recheck images still empty or failed: rounds 2 and 3 only
  // Only images whose request failed are sent again. Images Gemini answered with no text stay empty (no recheck).
  for (let round = 2; round <= LAST_ROUND; round++) {
    if (!failedImgs.length || stopRequested()) break;
    const { empty, failed } = await runRecheckRound(failedImgs, round);
    emptyImgs = [...emptyImgs, ...empty];
    failedImgs = failed;
  }

  // Summary: each image falls into exactly one group
  const loadedUrls = new Set(loaded.map((x) => x.srcUrl));
  const notDrawn = (arr) => [...new Set(arr.map((x) => (typeof x === 'string' ? x : x.srcUrl)))].filter((u) => !drawn.has(u));
  const groups = [
    ['có khối từ model nhưng không vẽ được', [...new Set(undrawn.map((u) => u.url))].filter((u) => !drawn.has(u))],
    ['model trả rỗng (không có chữ)', notDrawn(emptyImgs)],
    ['lỗi yêu cầu, không thử lại được', notDrawn([...failedImgs, ...batchErrors])],
    ['ảnh trống (bỏ qua)', notDrawn(loaded.filter((x) => x.blank))],
    ['ảnh rất cao: model trả rỗng', notDrawn(tallEmpty)],
    ['ảnh rất cao: lỗi', notDrawn(tallErrors)],
    ['không tải được ảnh', list.filter((u) => !loadedUrls.has(u))],
  ];
  // Cancelled: unfinished images are not "no text" images, so do not lock them
  if (!stopRequested()) {
    for (const u of [...groups[1][1], ...groups[3][1], ...groups[4][1]]) await markState(tabId, 'noText', u);
  }
  const sumGroups = groups.reduce((n, [, urls]) => n + urls.length, 0);
  console.group(`[OCR] TỔNG KẾT: ${list.length} ảnh | đã vẽ ${drawn.size} | khác ${sumGroups}`);
  for (const [label, urls] of groups) {
    console.log(`${label}: ${urls.length}`);
    for (const u of urls) console.log('   ' + u);
  }
  if (drawn.size + sumGroups !== list.length) console.warn('[OCR] còn ảnh chưa phân loại:', list.length - drawn.size - sumGroups);
  console.groupEnd();
  // Raw Gemini block data per image link (tall images: _piece is the piece label, coordinates relative to that piece)
  console.groupCollapsed(`[OCR] DỮ LIỆU GEMINI theo link ảnh (${geminiReport.size} ảnh)`);
  for (const [url, blocks] of geminiReport) {
    console.groupCollapsed(`${url} — ${blocks.length} khối`);
    console.log(url);
    console.log(blocks.map((b) => ({
      originalText: b.original,
      text: b.translated,
      fontSize: b.fontSize,
      wordGap: b.wordGap,
      lineSpacing: b.lineSpacing,
      lines: b.lines,
      fontPx: b.fontPx,
      lineHeight: b.lineHeight,
      textColors: b.textColors,
      measuredLines: b.measuredLines,
      measuredFrom: b.measuredFrom,
      angle: b.angle,
      rotation: b.rotation,
      box_2d: b.box_2d,
      text_box: b.text_box,
      text_box_px: b.text_box_px,
      text_box_px_scan: b.text_box_px_scan,
      bubble_box: b.bubble_box,
      shape: b.shape,
      _piece: b._piece,
    })));
    console.groupEnd();
  }
  console.groupEnd();
  notify(tabId, { type: 'SHOW_INFO', text: `Đã dịch ${ok}/${list.length} ảnh.` });
}

// Background color around the box, used to cover the original text with the translation
// ---------- Get bubble background color and align the box to the bubble area ----------
// Background color = most common color inside the box (text is the minority), instead of the average of the surrounding area
function dominantColor(data, W, x0, y0, x1, y1) {
  const hist = new Map();
  const step = 2;
  let total = 0;
  for (let y = y0 + 1; y < y1 - 1; y += step) {
    for (let x = x0 + 1; x < x1 - 1; x += step) {
      total++;
      const o = (y * W + x) * 4;
      const key = ((data[o] >> 3) << 10) | ((data[o + 1] >> 3) << 5) | (data[o + 2] >> 3);
      const e = hist.get(key);
      if (e) { e.n++; e.r += data[o]; e.g += data[o + 1]; e.b += data[o + 2]; }
      else hist.set(key, { n: 1, r: data[o], g: data[o + 1], b: data[o + 2] });
    }
  }
  let best = null;
  for (const e of hist.values()) if (!best || e.n > best.n) best = e;
  if (!best) return { r: 255, g: 255, b: 255, dark: false };
  const r = Math.round(best.r / best.n), g = Math.round(best.g / best.n), b = Math.round(best.b / best.n);
  return { r, g, b, dark: 0.299 * r + 0.587 * g + 0.114 * b < 128, frac: best.n / Math.max(1, total) };
}

// From the Gemini box (converted to pixel coordinates) -> aligned box + background color
function analyzeBox(data, W, H, box) {
  const x0 = Math.max(0, Math.floor(box.x0)), y0 = Math.max(0, Math.floor(box.y0));
  const x1 = Math.min(W, Math.ceil(box.x1)), y1 = Math.min(H, Math.ceil(box.y1));
  const bg = dominantColor(data, W, x0, y0, x1, y1); // inside the box only
  return { box: { x0, y0, x1, y1 }, bg };
}

// ---------- Tall image: split into equal pieces, each piece no larger than the limit ----------
// Enable/disable cutting tall images (images > TALL_LIMIT are cut into pieces)
const SPLIT_TALL_IMAGES = true;
const TALL_LIMIT = 2500; // only images taller than this are cut
const TILE_MAX = 2500;   // each piece is at most 2500 px tall
const CUT_SEARCH = 600;  // search for the cut line within +-600px of the midpoint

// Row ranges [y0, y1] covered by white speech bubbles: large bright blobs that do not touch the left or right edge
// (white artwork usually does). A cut inside one of these ranges would go through a bubble.
function bubbleRowRanges(img, W, H) {
  const S = 2, gw = Math.floor(W / S), gh = Math.floor(H / S);
  const bright = new Uint8Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const o = ((gy * S) * W + gx * S) * 4;
      if (0.299 * img[o] + 0.587 * img[o + 1] + 0.114 * img[o + 2] > 200) bright[gy * gw + gx] = 1;
    }
  }
  const seen = new Uint8Array(gw * gh);
  const ranges = [];
  const stack = [];
  for (let s0 = 0; s0 < bright.length; s0++) {
    if (!bright[s0] || seen[s0]) continue;
    let area = 0, minY = gh, maxY = -1, touchesEdge = false;
    seen[s0] = 1;
    stack.push(s0);
    while (stack.length) {
      const i = stack.pop();
      area++;
      const x = i % gw, y = (i - x) / gw;
      if (x === 0 || x === gw - 1) touchesEdge = true;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const nb = [];
      if (x > 0) nb.push(i - 1);
      if (x < gw - 1) nb.push(i + 1);
      if (y > 0) nb.push(i - gw);
      if (y < gh - 1) nb.push(i + gw);
      for (const j of nb) {
        if (bright[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
      }
    }
    if (!touchesEdge && area >= 300) ranges.push([minY * S - 20, maxY * S + S + 20]);
  }
  return ranges;
}

// Find a safe cut line in [lo, hi], preferring a row near `target`: a uniform-color gap between boxes,
// with no text strokes or bubble edges crossing it. Score a band of 7 rows around the cut line
// to avoid cutting right at the edge of text or a bubble.
function findCutRow(img, W, lo, hi, target, bubbles = []) {
  const H = img.length / (W * 4);
  const lum = (x, y) => {
    const o = (y * W + x) * 4;
    return 0.299 * img[o] + 0.587 * img[o + 1] + 0.114 * img[o + 2];
  };
  const rowScore = (y) => {
    let sc = 0;
    for (let x = 0; x < W; x += 2) {
      sc += Math.abs(lum(x, y) - lum(x, y - 1));
      if (x >= 2 && Math.abs(lum(x, y) - lum(x - 2, y)) > 40) sc += 50;
    }
    return sc;
  };
  const cache = new Map();
  const rs = (y) => {
    if (y < 1 || y >= H) return 0;
    if (!cache.has(y)) cache.set(y, rowScore(y));
    return cache.get(y);
  };
  // A row that crosses a speech bubble is mixed: part of it is bright (bubble interior) and part is not (dark background or artwork).
  // A row that is fully bright (white gutter) or fully dark (black gutter) is not a bubble. Such rows are heavily penalized, so
  // the cut moves away from bubbles whenever a free row exists in the search range.
  const BUBBLE_PENALTY = 1e7;
  const brightFrac = (y) => {
    let n = 0;
    for (let x = 0; x < W; x += 2) if (lum(x, y) > 200) n++;
    return n / Math.ceil(W / 2);
  };
  const mixedCache = new Map();
  const isMixed = (y) => {
    if (y < 0 || y >= H) return false;
    if (!mixedCache.has(y)) {
      const f = brightFrac(y);
      mixedCache.set(y, f > 0.01 && f < 0.97);
    }
    return mixedCache.get(y);
  };
  // Check the same 7-row band as the score: any mixed row in the band means the cut would pass through a bubble edge or interior
  const bandMixed = (y) => {
    for (let k = -10; k <= 10; k++) if (isMixed(y + k)) return true;
    return false;
  };
  const inBubble = (y) => bubbles.some(([a, b]) => y >= a && y <= b);
  // A bubble drawn on a white page is NOT "mixed" (its rows are almost all white), but a cut through it still crosses its outline.
  // So a cut line is only clean when no row near it has any sharp edge crossing (outline, text stroke, panel border).
  const crossCache = new Map();
  const crossings = (y) => {
    if (y < 0 || y >= H) return 0;
    if (!crossCache.has(y)) {
      let n = 0;
      for (let x = 2; x < W; x += 2) if (Math.abs(lum(x, y) - lum(x - 2, y)) > 40) n++;
      crossCache.set(y, n);
    }
    return crossCache.get(y);
  };
  const bandDirty = (y) => {
    for (let k = -8; k <= 8; k++) if (crossings(y + k) > 0) return true;
    return false;
  };
  let best = Math.min(hi, Math.max(lo, target));
  let bestScore = Infinity;
  let bestDist = Infinity;
  for (let y = lo; y <= hi; y++) {
    let sc = 0;
    for (let k = -3; k <= 3; k++) sc += rs(y + k);
    if (bandMixed(y)) sc += BUBBLE_PENALTY;
    if (inBubble(y)) sc += BUBBLE_PENALTY * 100; // never inside a bubble, even when every row in range is mixed
    const dist = Math.abs(y - target);
    if (sc < bestScore || (sc === bestScore && dist < bestDist)) {
      bestScore = sc;
      bestDist = dist;
      best = y;
    }
  }
  return { y: best, mixed: bandMixed(best) || inBubble(best) || bandDirty(best) };
}

const MIN_PIECE = 500;      // no piece shorter than this (px)
const MAX_EXTRA_PIECES = 2; // extra pieces allowed when the cut lines cannot find a clean gap with the minimum number of pieces

// Chooses the n-1 cut lines for n pieces. dirty = how many cut lines could not find a clean gap.
function planCuts(img, W, H, n, bubbles) {
  const cuts = [0];
  let dirty = 0;
  for (let i = 1; i < n; i++) {
    const prev = cuts[cuts.length - 1];
    const target = Math.round((H * i) / n);
    // The current piece <= TILE_MAX, and the remainder can still be split into (n - i) pieces <= TILE_MAX
    const rest = H - (n - i) * MIN_PIECE; // the last cut must leave room for the remaining pieces
    const lo = Math.max(prev + MIN_PIECE, target - CUT_SEARCH, H - (n - i) * TILE_MAX);
    const hi = Math.min(rest, H - 1, target + CUT_SEARCH, prev + TILE_MAX);
    let r = findCutRow(img, W, Math.min(lo, hi), hi, target, bubbles);
    if (r.mixed) {
      // Nothing clean near the midpoint: search the whole range that still keeps every piece <= TILE_MAX
      const wlo = Math.max(prev + MIN_PIECE, H - (n - i) * TILE_MAX);
      const whi = Math.min(rest, H - 1, prev + TILE_MAX);
      const r2 = findCutRow(img, W, Math.min(wlo, whi), whi, target, bubbles);
      if (!r2.mixed) r = r2;
      else dirty++;
    }
    cuts.push(r.y);
  }
  cuts.push(H);
  return { cuts, dirty };
}

// Cut one image into JPEG pieces. Keep only the compressed pieces; the full-image pixels are released right after cutting.
async function cutToTiles(blob, mime) {
  const bitmap = await createImageBitmap(blob);
  const W = bitmap.width;
  const H = bitmap.height;
  if (!SPLIT_TALL_IMAGES || H <= TALL_LIMIT) {
    bitmap.close();
    return { W, H, tiles: [{ blob, mime, y0: 0, h: H }] };
  }
  const full = new OffscreenCanvas(W, H);
  full.getContext('2d', { willReadFrequently: true }).drawImage(bitmap, 0, 0);
  bitmap.close();
  const img = full.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const bubbles = bubbleRowRanges(img, W, H);
  // Number of pieces: at least enough so that each one is <= TILE_MAX px. When H is just under a multiple of TILE_MAX the pieces have
  // almost no slack (e.g. 19160px in 10 pieces leaves only 840px in total), so the cut lines cannot move to a clean gap and go through
  // bubbles. In that case one more piece (up to MAX_EXTRA_PIECES) gives the cuts room.
  const n0 = Math.ceil(H / TILE_MAX);
  let plan = null;
  for (let extra = 0; extra <= MAX_EXTRA_PIECES; extra++) {
    const cand = planCuts(img, W, H, n0 + extra, bubbles);
    if (!plan || cand.dirty < plan.dirty) plan = cand;
    if (cand.dirty === 0) break;
    if (extra < MAX_EXTRA_PIECES) console.warn(`[CUT] ${cand.dirty} đường cắt chưa sạch với ${n0 + extra} mảnh, thử ${n0 + extra + 1} mảnh`);
  }
  const cuts = plan.cuts;
  const tiles = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const y0 = cuts[i];
    const h = cuts[i + 1] - y0;
    const c = new OffscreenCanvas(W, h);
    c.getContext('2d').drawImage(full, 0, y0, W, h, 0, 0, W, h);
    const tb = await c.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
    tiles.push({ blob: tb, mime: 'image/jpeg', y0, h });
  }
  return { W, H, tiles };
}

// Convert a piece's boxes back to original-image coordinates. Reads only the pixels of that piece, not the whole image.
async function itemsFromTileLocal(blocks, tile, W) {
  if (!blocks.length) return [];
  const bmp = await createImageBitmap(tile.blob);
  const H = tile.h;
  const c = new OffscreenCanvas(W, H);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const data = ctx.getImageData(0, 0, W, H).data;
  const toRect = (nb) => ({ x0: (nb[1] / 1000) * W, y0: (nb[0] / 1000) * H, x1: (nb[3] / 1000) * W, y1: (nb[2] / 1000) * H });
  const items = [];
  for (const b of blocks) {
    if (!b || !b.translated) continue;
    const { textNb, bubbleNb } = blockBoxes(b);
    if (!textNb) {
      console.warn('[OCR] bỏ khối: thiếu/không đọc được text_box', b);
      continue;
    }
    let raw = toRect(textNb);
    const bubbleR = sanitizeBubble(bubbleNb ? toRect(bubbleNb) : null, H, b);
    if (isEdgeSliver(raw, H)) {
      if (!bubbleR) { console.warn('[OCR] text_box sát mép đoạn, giữ nguyên khung', { original: b.original, raw }); }
      if (bubbleR) {
        console.warn('[OCR] text_box sát mép đoạn, dùng bong bóng', { original: b.original, raw, bubble: bubbleR });
        raw = bubbleR;
      }
    }
    if (raw.x1 - raw.x0 < 4 || raw.y1 - raw.y0 < 4) {
      // keep the block: a tiny box is padded to 4px around its centre
      const cx = (raw.x0 + raw.x1) / 2, cy = (raw.y0 + raw.y1) / 2;
      raw = { x0: cx - 2, x1: cx + 2, y0: cy - 2, y1: cy + 2 };
    }
    const gemPx = { x0: raw.x0, y0: raw.y0, x1: raw.x1, y1: raw.y1 };
    const it = buildItem(b, raw, bubbleR, data, W, H, { y0: 0, y1: H }, false);
    if (!it) {
      console.warn('[OCR] bỏ khối: buildItem không tạo khung', { original: b.original, raw, bubble: bubbleNb });
      continue;
    }
    // Gemini returned several bubble_box for one block = the block merged several bubbles: still draw it, but do not measure the offset
    it.merged = rectsOf(b.bubble_box).length > 1;
    items.push(it);
    b.text_box_px = pxArr(gemPx, tile.y0);       // Gemini's text_box in pixels of the ORIGINAL image
    b.text_box_px_scan = pxArr(it.raw, tile.y0); // after the letter scan (what is actually used)
  }
  console.log(`[TILE] đoạn ${tile.y0}..${tile.y0 + H}: ${blocks.length} khối -> vẽ ${items.length}`);
  // Convert from piece coordinates to original-image coordinates
  for (const it of items) {
    it.box.y0 += tile.y0;
    it.box.y1 += tile.y0;
    it.raw.y0 += tile.y0;
    it.raw.y1 += tile.y0;
    if (it.inkBox) {
      it.inkBox.y0 += tile.y0;
      it.inkBox.y1 += tile.y0;
    }
    if (it.bubbleRect) {
      it.bubbleRect.y0 += tile.y0;
      it.bubbleRect.y1 += tile.y0;
    }
  }
  // Offset log: real text strokes vs the sub box to be drawn. dx/dy > 0 means the sub lies right/below the original text.
  return items;
}

// Remove duplicate boxes in the overlap zone between two pieces
function dedupeItems(items) {
  const out = [];
  for (const it of items) {
    const cx = (it.box.x0 + it.box.x1) / 2;
    const cy = (it.box.y0 + it.box.y1) / 2;
    const dup = out.some((o) =>
      o.original === it.original &&
      Math.abs((o.box.x0 + o.box.x1) / 2 - cx) < 40 &&
      Math.abs((o.box.y0 + o.box.y1) / 2 - cy) < 40
    );
    if (!dup) out.push(it);
  }
  return out;
}

// Send several pieces (of one or more images) in one request. Each piece label is a sequential number N (1, 2, 3...).
// Return a Map label -> blocks;
// labels the model does not return are not in the Map (so they are re-sent alone).
async function callGeminiPieces(apiKey, pieces, targetLang) {
  const target = TARGET_NAMES[targetLang] || targetLang;
  const labels = pieces.map((p) => p.label);
  // Layout of this request: which pieces are parts of the same page, so the model knows they belong together
  const pageNo = new Map();
  const layout = pieces.map((p) => {
    if (!pageNo.has(p.rec)) pageNo.set(p.rec, pageNo.size + 1);
    const total = p.rec.tiles.length;
    if (total === 1) return `- Image ${p.label}: page ${pageNo.get(p.rec)} (whole page)`;
    const part = p.rec.tiles.indexOf(p.tile) + 1;
    return `- Image ${p.label}: part ${part} of ${total} of page ${pageNo.get(p.rec)}`;
  }).join('\n');
  const prompt = `${contextBlockFor(pieces.map((p) => ({ label: p.label, srcUrl: p.rec.img.srcUrl })))}You are given several vertical pieces of one or more comic/manga pages or screenshots. Each piece is labeled "Image N", where N is its number. Each piece is either a whole page or one part of a page that was cut into several vertical parts, from top to bottom. Pieces with the same page number belong to the same page. Cut parts are split at blank gutters between panels, so no text block is split across two parts. Pieces of different pages are unrelated: NEVER move a block from one page to another.
Layout of this request:
${layout}
For each piece, find every block of readable text in THAT piece only.
1. MERGE: Adjacent or closely positioned dialogue lines/segments that share the SAME font size MUST be merged into ONE single object with a combined bounding box (never split consecutive lines of the same font size that sit close together).
2. SPLIT: Adjacent lines or segments that have DIFFERENT font sizes MUST be split into separate independent objects - never merge different font sizes even if they are right next to each other.
For each block return:
- "original": the exact text as written, in its original language, word for word and character for character, with the same punctuation and capitalization. Where the text is printed on separate lines, put a \\n (backslash and n, the JSON newline) at each line break so the line structure is kept; do not join the lines with spaces.
- "translated": ${translationStyle(target)}
- "addBackgroundColor": the exact hex colour of the background directly behind the text: the fill of the bubble or box, or the artwork colour under the text when there is no bubble (e.g. "#ffffff"). Read it from the background, not from the letters.
- "fillColor": the exact hex colour of the letters themselves (e.g. "#000000").
- "bubble_box": [ymin, xmin, ymax, xmax], integers normalized to 0-1000 relative to THAT piece's size. Its meaning depends on how the text is presented:
  * speech bubble (round, oval, cloud, spiky): the outer edge of the bubble outline, touching its leftmost, rightmost, topmost and bottommost points.
  * rectangular dialogue or caption box (square or rounded rectangle, narration box): the ENTIRE box including its border.
  * text with NO bubble or box (lettering placed directly on the artwork): only a tight box around the text characters, including their outline/stroke/glow, and nothing else.
  Never include the bubble tail/pointer, other bubbles, or surrounding artwork. For a rectangular box or caption, the vertical edges must hug the text: ymin just above the top of the first line, ymax just below the bottom of the last line, and do not extend further down over the artwork. Check the height against the number of lines: a box with one or two lines of text is not as tall as a box with four.
- "text_box": [ymin, xmin, ymax, xmax] of the printed text lines, same 0-1000 normalization. It must cover ALL the text completely: ymin at the top of the first line, ymax at the bottom of the last line, xmin at the leftmost letter of the widest line, and xmax at the rightmost letter or punctuation of the widest line. Measure the widest line to its last character and never cut off a letter at either side.
- "shape": "ellipse" only if the bubble is round, oval, cloud-like or spiky; "rect" for rectangular/square boxes and for text with no bubble.
- "fontSize": the height of one line of text (from the top of the tallest letter to the bottom of the lowest letter of one line) as a plain number on the SAME 0-1000 scale as the boxes, where 1000 = the full height of the image. Only the number, no unit, no font name. Example: letters 50px tall in a 2000px-tall image -> 25.
- "wordGap": the horizontal space between two neighbouring words on the same line of this block, as a plain number on the same 0-1000 scale as the boxes. Use the widest space between words in the block. Use 0 when the block has only one word.
- "lineSpacing": the distance from the top of one line of text to the top of the next line, as a plain number on the same 0-1000 scale. Use 0 when the block has only one line.
- "angle": Skew/tilt angle of the text block in degrees, default 0.
- "rotation": Rotation angle of the text block in degrees, default 0.
- "lines": the number of printed text lines in this block, as an integer (1 for a single line, 2 for two lines, and so on). Count the lines of the text exactly as printed.
Only translate dialogue, narration and caption text. Do not return a block for text that has no meaning on its own: punctuation or dots only (..., !, ?), or filler interjections such as Ah, Uh, Um, Oh, Hmm, Huh, Ha, Haha when they are not part of a real sentence. SKIP all sound effects and onomatopoeia (stylized or hand-lettered words for noises, ambient sounds, heartbeats, whispering, footsteps, impacts, laughter or crying sounds, etc., e.g. "ドキドキ", "ざわざわ", "BAM", "thump", "bisbis"), as well as isolated interjections or mimetic words that only describe the scene rather than being spoken or narrated. Do not return a block for them at all.
Return ONLY JSON in this form: {"images":[{"index":7,"summary":"...","color":"plain white","blank":false,"blocks":[{"original":"...","translated":"...","addBackgroundColor":"#ffffff","fillColor":"#000000","bubble_box":[0,0,0,0],"text_box":[0,0,0,0],"shape":"ellipse","fontSize":25,"wordGap":0,"lineSpacing":0,"angle":0,"rotation":0,"lines":1}]}]}
Use the same number as the "Image N" label, as a number (for example 7). Return exactly one entry per label, in the same order, and never skip a label.
In "summary", write 3-8 words describing what THAT specific piece shows (e.g. "woman at a desk, no text"), BEFORE listing its blocks.
For EVERY piece you MUST also return these two fields before its blocks, never leave them out: "color": the dominant colour of that piece in 1-3 words (e.g. "plain white", "black", "pink room artwork", "mixed colour artwork"); "blank": true ONLY if the piece has no readable text and no artwork at all (a plain white, black or single-colour gutter or empty space), otherwise false. A piece with "blank": true MUST have an empty "blocks" array.
You MUST ALWAYS return the full JSON with one complete entry for every piece, even when a piece is blank or has no text at all: never answer with an empty reply, plain text or an empty "images" array. A blank piece still gets its entry with "index", "summary", "color", "blank": true and "blocks": [].
Many pieces may contain no text at all (just artwork or empty space): that is normal. Return an empty "blocks" array for them. NEVER move text from one piece to another to fill a gap. A block belongs only to the piece where its text is actually printed, and its boxes are relative to that piece.`;

  const reminder = `\n\nThis request contains exactly ${pieces.length} pieces, with these labels: ${labels.map((l) => '"' + l + '"').join(', ')}. The "images" array MUST have exactly ${pieces.length} entries, one for EVERY label listed. A piece with no text STILL gets its own entry with an empty array. Never omit an entry.`;
  const parts = [{ text: prompt + reminder }];
  for (const p of pieces) {
    parts.push({ text: `Image ${p.label}:` });
    parts.push({ inline_data: { mime_type: p.mime, data: p.base64 } });
  }
  const body = JSON.stringify({
    contents: [{ parts }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0 },
  });
  const result = await geminiRotate(apiKey, body, parseJsonText);
  const list = Array.isArray(result.images) ? result.images : [];
  const byLabel = new Map();
  const meta = new Map(); // blank / colour / summary the model reported for each piece
  for (const e of list) {
    if (e && e.index !== undefined) {
      byLabel.set(String(e.index).trim(), e.blocks || []);
      meta.set(String(e.index).trim(), { blank: e.blank, color: e.color, summary: e.summary });
    }
  }
  const out = new Map();
  for (const l of labels) if (byLabel.has(l)) out.set(l, byLabel.get(l));
  out.meta = meta;
  return out;
}

// Process several tall images: cut each into pieces and queue them. When TALL_BATCH_PIECES pieces are ready, send one request,
// keep the remainder to combine with the next image. When all pieces of an image are done, call onDone(that image's result)
// right away, without waiting for other images. Return [{ img, items, width, height, error }] in imgs order.
const TALL_BATCH_PIECES = 10; // each request groups at most 10 pieces; an image with more pieces is sent in several requests
async function geminiTallBatch(imgs, apiKey, targetLang, onDone = null) {
  // gi = the image's order in the whole run; piece labels are gi_i so the same piece always has the same label in every batch
  const recs = imgs.map((img, gi) => ({ img, gi, W: 0, H: 0, tiles: [], all: [], raw: [], error: null, pending: 0, result: null }));

  // Image has all pieces done: gather the result and call onDone to draw it right away
  const finishRec = async (rec) => {
    if (rec.result) return;
    if (rec.error) {
      rec.result = { img: rec.img, whole: rec.whole, blocks: [], items: [], width: rec.W, height: rec.H, error: rec.error };
    } else {
      const items = mergeAdjacentItems(dedupeItems(rec.all));
      avoidOverlap(items);
      nudgeOverlaps(items, rec.W, rec.H);
      rec.result = { img: rec.img, whole: rec.whole, blocks: rec.raw, items, width: rec.W, height: rec.H, error: null };
    }
    geminiReport.set(rec.img.srcUrl, rec.raw);
    rec.all = [];
    if (onDone) await onDone(rec.result);
  };

  // Send pieces in one request. If Gemini returns fewer entries than pieces sent, split the pieces into two halves,
  // send both with Promise.all, and merge the answers. Each half is split again the same way, up to SPLIT_DEPTH levels.
  // Any piece still missing afterwards is re-sent alone by the caller.
  const fetchPiecesSplit = async (pieces, depth) => {
    const res = await callGeminiPieces(apiKey, pieces, targetLang);
    if (res.size === pieces.length || pieces.length < 2 || depth >= SPLIT_DEPTH) return res;
    console.warn(`[TILE] gửi ${pieces.length} đoạn nhưng nhận ${res.size}, tách thành 2 request song song`);
    const mid = Math.ceil(pieces.length / 2);
    const [a, b] = await Promise.all([
      fetchPiecesSplit(pieces.slice(0, mid), depth + 1),
      fetchPiecesSplit(pieces.slice(mid), depth + 1),
    ]);
    const merged = new Map([...res, ...a, ...b]);
    merged.meta = new Map([...(res.meta || []), ...(a.meta || []), ...(b.meta || [])]);
    return merged;
  };

  // Send one batch of pieces in one request; any piece the model does not return is re-sent alone
  const flush = async (batch) => {
    const live = batch.filter((p) => !p.rec.error);
    if (live.length) {
      try {
        const pieces = [];
        for (const p of live) {
          const tile = p.rec.tiles[p.i];
          const sent = await scaledForSend(tile.blob);
          pieces.push({
            label: String(tile.seq),
            rec: p.rec,
            tile,
            mime: sent.mime,
            base64: sent.data,
          });
        }
        // Gemini sometimes returns fewer entries than pieces sent (e.g. 9 for 10): split the batch into two requests sent together
        const byLabel = await fetchPiecesSplit(pieces, 0);
        const asked = pieces.map((pc) => pc.label);
        const got = [...byLabel.keys()];
        console.log(`[TILE] lô: gửi ${asked.join(' ')} | nhận ${got.join(' ') || '(không có)'}`);
        for (const pc of pieces) await logPieceThumb(pc.label, pc.tile.blob);
        for (const pc of pieces) {
          let blocks = byLabel.get(pc.label);
          const meta = (byLabel.meta && byLabel.meta.get(pc.label)) || {};
          console.log(`[BLANK] đoạn ${pc.label}: blank=${meta.blank} | màu "${meta.color}" | ${meta.summary || ''} | ${blocks ? blocks.length : 'thiếu'} khối`);
          if (meta.blank === undefined || !meta.color) console.warn(`[BLANK] đoạn ${pc.label}: model không trả đủ blank/color`);
          if (!blocks) {
            console.warn(`[TILE] đoạn ${pc.label} thiếu trong kết quả gộp, gửi riêng`);
            blocks = await callGemini(apiKey, pc.base64, pc.mime, targetLang, pc.rec.img.srcUrl);
          } else if (meta.blank === true && blocks.length) {
            // The model says this piece is empty yet gave it blocks: the text probably belongs to another piece, so ask for this piece alone
            console.warn(`[BLANK] đoạn ${pc.label} được báo là trống nhưng có ${blocks.length} khối, gửi riêng`);
            blocks = await callGemini(apiKey, pc.base64, pc.mime, targetLang, pc.rec.img.srcUrl);
          }
          await relocateBlocks(apiKey, blocks, pc.tile.blob);
          const its = await itemsFromTileLocal(blocks, pc.tile, pc.rec.W);
          pc.rec.raw.push(...blocks.map((b) => ({ ...b, _piece: pc.label }))); // after building, so the copies carry text_box_px
          pc.rec.all = pc.rec.all.concat(its);
        }
      } catch (err) {
        console.error('[OCR] lô ảnh dài lỗi', err);
        for (const p of live) p.rec.error = err;
      }
    }
    // Release the data of processed pieces, then count and draw the images that are done
    for (const p of batch) p.rec.tiles[p.i].blob = null;
    for (const p of batch) {
      p.rec.pending--;
      if (p.rec.pending === 0) await finishRec(p.rec);
    }
  };

  // Step 1: cut all tall images into pieces. Each piece gets a sequential number 1, 2, 3... for this run
  let pieceSeq = 0;
  for (const rec of recs) {
    try {
      const t = await cutToTiles(rec.img.blob, rec.img.mime);
      rec.W = t.W;
      rec.H = t.H;
      rec.tiles = t.tiles;
      for (const tile of rec.tiles) tile.seq = ++pieceSeq;
      rec.whole = t.tiles.length === 1; // normal image: not cut
      rec.pending = rec.tiles.length;
    } catch (err) {
      rec.error = err;
      await finishRec(rec);
    }
  }

  // Step 2: pack pieces into batches, regardless of whether they come from normal or tall images. A batch holds at most TALL_BATCH_PIECES pieces
  // and BATCH_MAX_BYTES. All pieces of the same image always stay in the same batch, unless that image has more pieces than one batch,
  // in which case it must be split.
  const pieceBytes = (ps) => ps.reduce((sum, p) => sum + p.rec.tiles[p.i].blob.size, 0);
  const batches = [];
  let cur = [], curBytes = 0;
  const closeCur = () => { if (cur.length) batches.push(cur); cur = []; curBytes = 0; };
  for (const rec of recs) {
    if (rec.error || !rec.tiles.length) continue;
    const piecesOf = rec.tiles.map((_, i) => ({ rec, i }));
    const n = piecesOf.length;
    const size = pieceBytes(piecesOf);
    if (n > TALL_BATCH_PIECES) {
      closeCur();
      for (let k = 0; k < n; k += TALL_BATCH_PIECES) batches.push(piecesOf.slice(k, k + TALL_BATCH_PIECES));
      continue;
    }
    if (cur.length && (cur.length + n > TALL_BATCH_PIECES || curBytes + size > BATCH_MAX_BYTES)) closeCur();
    cur.push(...piecesOf);
    curBytes += size;
    if (cur.length === TALL_BATCH_PIECES) closeCur();
  }
  closeCur();

  // Step 3: send PARALLEL_REQUESTS batches at once with Promise.all, then pause BATCH_PAUSE_MS before the next group
  for (let k = 0; k < batches.length; k += PARALLEL_REQUESTS) {
    if (stopRequested()) break; // stopped (cancelled or server busy): do not send more batches
    await Promise.all(batches.slice(k, k + PARALLEL_REQUESTS).map((b) => flush(b)));
    if (k + PARALLEL_REQUESTS < batches.length) await new Promise((r) => setTimeout(r, BATCH_PAUSE_MS));
  }

  for (const rec of recs) await finishRec(rec); // safety net for anything left over
  return recs.map((rec) => rec.result);
}

// One image (for right-click) -> items to overlay on the page
async function geminiImageItems(blob, mime, apiKey, targetLang, srcUrl = null) {
  const [r] = await geminiTallBatch([{ blob, mime, srcUrl }], apiKey, targetLang);
  if (r.error) throw r.error;
  return { items: r.items, width: r.width, height: r.height, blocks: r.blocks || [] };
}

// Right-click image: Gemini returns boxes, convert them to pixel coordinates, then get the background color
async function geminiImageBlocks(tabId, srcUrl, targetLang) {
  const key = await getGeminiKey();
  const blob = await loadImageBlob(tabId, srcUrl);
  const mime = (blob.type || 'image/png').split(';')[0];
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) {
    throw new Error(`Máy chủ không hỗ trợ định dạng ${mime}`);
  }
  pageContexts = new Map();
  await loadStoredContexts([srcUrl]).catch(() => false);
  return geminiImageItems(blob, mime, key, targetLang, srcUrl);
}

// ---------- Translate one image (right-click) ----------
// Same summary format as translateAll, for one image (right-click or the image's own button)
function logSingleStats(s) {
  const drawn = s.drawn > 0 ? 1 : 0;
  const notDrawn = 1 - drawn;
  console.group(`[OCR] TỔNG KẾT: 1 ảnh | đã vẽ ${drawn} | khác ${notDrawn}`);
  console.log(`khối từ model: ${s.modelBlocks} | vẽ được: ${s.drawn} | không vẽ được: ${Math.max(0, s.modelBlocks - s.drawn)}`);
  console.log(`có khối từ model nhưng không vẽ được: ${s.modelBlocks > 0 && s.drawn === 0 && !s.error ? 1 : 0}`);
  console.log(`model trả rỗng: ${s.modelBlocks === 0 && !s.error && !s.noText ? 1 : 0}`);
  console.log(`không tìm thấy chữ: ${s.noText ? 1 : 0}`);
  console.log(`lỗi: ${s.error ? 1 : 0}${s.error ? ' (' + s.error + ')' : ''}`);
  console.log('   ' + s.url);
  console.groupEnd();
  if (s.blocks && s.blocks.length) {
    console.groupCollapsed(`[OCR] DỮ LIỆU GEMINI (${s.blocks.length} khối)`);
    console.log(s.url);
    console.log(s.blocks);
    console.groupEnd();
  }
}

async function runImageViewer(tabId, srcUrl, quiet = false) {
  let ref = null; // transaction id for the quota deduction, used to refund quota if translation fails
  const stat = { url: srcUrl, modelBlocks: 0, drawn: 0, noText: false, error: null, blocks: [] };
  try {
    if (!srcUrl) throw new Error('Không lấy được đường dẫn ảnh.');
    const { targetLang } = await getSettings();
    if (!quiet) notify(tabId, { type: 'SHOW_LOADING' });
    ref = await Account.charge(1); // must be logged in, have a key and have enough quota before translating

    const { items, width, height, blocks } = await geminiImageBlocks(tabId, srcUrl, targetLang);
    stat.modelBlocks = blocks.length;
    stat.blocks = blocks;
    stat.drawn = items.length;
    if (!items.length) {
      stat.noText = blocks.length === 0; // model found no text; blocks returned but none drawable is counted separately
      await markState(tabId, 'noText', srcUrl); // side panel: lock an image that has no text
      throw new Error('Máy chủ không tìm thấy chữ trong ảnh.');
    }

    notify(tabId, { type: 'OVERLAY_IMAGE', srcUrl, width, height, items });
    await markDone(tabId, srcUrl); // side panel: show "✓ Translated" and deselect this image
    notify(tabId, { type: 'HIDE_PANEL' });
    logSingleStats(stat);
    return true;
  } catch (err) {
    console.error('[OCR]', srcUrl, err);
    if (!stat.noText) stat.error = err.message;
    logSingleStats(stat);
    await Account.refund(ref, 1); // error or no text: refund the quota
    notify(tabId, { type: 'SHOW_ERROR', error: err.message });
    return false;
  }
}

// ---------- Translate all images on the page ----------
// Cancel the running translation for a tab. Unfinished images are refunded at the end of translateAll.
const cancelFlags = new Map(); // tabId -> true when the user presses cancel
let cancelCheck = () => false;
// Stopped by 503/429: do not send more requests, do not mark unfinished images as no-text
let busyStopped = false;
const stopRequested = () => busyStopped || cancelCheck();

async function translateAll(tabId, urls) {
  let list = [...new Set(urls)];
  if (!list.length) {
    notify(tabId, { type: 'SHOW_ERROR', error: 'Không tìm thấy ảnh đủ lớn trên trang.' });
    return;
  }
  const requestedCount = list.length;
  let skippedCount = 0; // number of images skipped for lack of quota
  // Deduct quota by the number of selected images; images not translated (error, no text) are refunded at the end.
  // Set the "running" state first so the side panel always receives the end state, even if the quota deduction fails.
  await setJob(tabId, 'running');
  // The server accepts at most 50 quota units per deduction, so split into several deductions
  const CHARGE_MAX = 50;
  let refs = []; // [{ ref, count }] successful deductions, to refund when needed
  const stats = { drawn: 0 };
  cancelFlags.delete(tabId);
  cancelCheck = () => cancelFlags.get(tabId) === true;
  try {
    try {
      // Not enough quota for the whole run: still translate the first images in the list (top to bottom) using the remaining quota,
      // then report out of quota. When quota is fully used up, Account.require throws the "out of quota" error as before.
      const acc = await Account.require();
      const have = Math.floor(Number(acc.user.credits) || 0);
      if (have < list.length) {
        skippedCount = list.length - have;
        list = list.slice(0, have);
      }
      for (let i = 0; i < list.length; i += CHARGE_MAX) {
        const count = Math.min(CHARGE_MAX, list.length - i);
        const ref = await Account.charge(count);
        refs.push({ ref, count });
      }
    } catch (err) {
      // Partial deduction failure (out of quota, network error...): refund the deductions already made, then stop
      for (const r of refs) await Account.refund(r.ref, r.count);
      refs = [];
      notify(tabId, { type: 'SHOW_ERROR', error: err.message });
      return;
    }
    await translateAllGemini(tabId, list, stats);
  } finally {
    const wasCancelled = cancelCheck(); // read before the cancel flag below is cleared
    // Refund quota for images not translated, in the order of the deductions
    let toRefund = list.length - stats.drawn;
    for (const r of refs) {
      const n = Math.min(r.count, toRefund);
      if (n > 0) await Account.refund(r.ref, n);
      toRefund -= n;
    }
    cancelFlags.delete(tabId);
    notify(tabId, { type: 'QUEUE_CLEAR' }); // out of quota: images still in the queue are no longer locked
    if (skippedCount > 0 && !wasCancelled) {
      notify(tabId, {
        type: 'SHOW_ERROR',
        error: `Bạn đã hết lượt dịch. Đã dịch ${stats.drawn}/${requestedCount} ảnh, còn ${skippedCount} ảnh chưa dịch. Vui lòng mua thêm lượt để tiếp tục.`,
      });
    }
    await setJob(tabId, 'idle');
  }
}

// Which window each open side panel is in (popup.js connects port 'sidepanel:<windowId>' when opened)
const panelPorts = new Map(); // windowId -> Set<Port>
chrome.runtime.onConnect.addListener((port) => {
  const m = /^sidepanel:(\d+)$/.exec(port.name || '');
  if (!m) return;
  const id = Number(m[1]);
  if (!panelPorts.has(id)) panelPorts.set(id, new Set());
  panelPorts.get(id).add(port);
  broadcastPanelState(id, true);
  port.onDisconnect.addListener(() => {
    const set = panelPorts.get(id);
    if (!set) return;
    set.delete(port);
    if (!set.size) { panelPorts.delete(id); broadcastPanelState(id, false); }
  });
});

// Notify all tabs in the window so the floating button keeps its "open" state while the side panel is open
function broadcastPanelState(winId, open) {
  chrome.tabs.query({ windowId: winId }).then((tabs) => {
    for (const t of tabs) chrome.tabs.sendMessage(t.id, { type: 'PANEL_STATE', open }).catch(() => {});
  }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'FETCH_IMAGE' && typeof msg.url === 'string') {
    // Content script needs the original pixels of a cross-origin image to build the downloaded file
    (async () => {
      const blob = await loadImageBlob(null, msg.url);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return `data:${blob.type || 'image/png'};base64,${btoa(bin)}`;
    })().then((dataUrl) => sendResponse({ dataUrl }), () => sendResponse({ error: true }));
    return true;
  }
  if (msg.type === 'GET_NOTEXT' && sender.tab) {
    // Content script on page load: return the no-text images for that tab
    chrome.storage.session.get('noText').then(
      (store) => sendResponse({ urls: ((store.noText || {})[sender.tab.id]) || [] }),
      () => sendResponse({ urls: [] })
    );
    return true;
  }
  if (msg.type === 'TRANSLATE_ONE' && sender.tab) {
    // "Translate image" button on each image: translate only that image, and report the result back so the button updates
    runImageViewer(sender.tab.id, msg.srcUrl, true).then(
      (ok) => sendResponse({ ok }),
      () => sendResponse({ ok: false })
    );
    return true;
  }
  if (msg.type === 'GET_PANEL_STATE' && sender.tab) {
    const set = panelPorts.get(sender.tab.windowId);
    sendResponse({ open: !!(set && set.size) });
    return false;
  }
  if (msg.type === 'TOGGLE_SIDE_PANEL' && sender.tab) {
    // Floating button on the right of the page: if open, close it; if closed, open it (same as the toolbar icon).
    // sidePanel.open must be called right away (synchronously) in the handler so it still counts as the user's click gesture.
    const winId = sender.tab.windowId;
    const ports = panelPorts.get(winId);
    if (ports && ports.size) {
      if (typeof chrome.sidePanel.close === 'function') {
        chrome.sidePanel.close({ windowId: winId }).catch(() => {});
      } else {
        for (const p of ports) { try { p.postMessage({ type: 'CLOSE_PANEL' }); } catch (_) {} }
      }
    } else {
      chrome.sidePanel.open({ tabId: sender.tab.id }).catch((err) => console.warn('[sidePanel.open]', err.message));
    }
    return false;
  }
  if (msg.type === 'REBIND_URL' && sender.tab) {
    // Page changed the image link that was translated: update the URL key in the "translated" state so the side panel matches the new image
    renameDone(sender.tab.id, msg.oldUrl, msg.newUrl);
    return false;
  }
  if (msg.type === 'CANCEL_TRANSLATE' && Number.isInteger(msg.tabId)) {
    cancelFlags.set(msg.tabId, true);
    return false;
  }
  if (msg.type === 'TRANSLATE_ALL' && sender.tab) {
    translateAll(sender.tab.id, msg.urls || []);
  }
  return false;
});




function notify(tabId, msg) {
  chrome.tabs.sendMessage(tabId, msg).catch(() => {});
}


// ---------- Per-tab state for the side panel: translated, no text, running ----------
async function markState(tabId, key, url) {
  try {
    const store = await chrome.storage.session.get(key);
    const map = store[key] || {};
    const set = new Set(map[tabId] || []);
    set.add(url);
    map[tabId] = [...set];
    await chrome.storage.session.set({ [key]: map });
    // Tell the page so the translate button on that image is hidden immediately
    if (key === 'noText') notify(tabId, { type: 'NOTEXT', srcUrl: url });
  } catch (err) {
    console.warn(`[${key}] không lưu được`, err.message);
  }
}

async function markDone(tabId, url) {
  await markState(tabId, 'done', url);
}

async function renameDone(tabId, oldUrl, newUrl) {
  try {
    const store = await chrome.storage.session.get('done');
    const map = store.done || {};
    const list = (map[tabId] || []).filter((u) => u !== oldUrl);
    if (!list.includes(newUrl)) list.push(newUrl);
    map[tabId] = list;
    await chrome.storage.session.set({ done: map });
  } catch (err) {
    console.warn('[done] không đổi được URL', err.message);
  }
}

async function setJob(tabId, status) {
  await chrome.storage.session.set({ job: { tabId, status } }).catch(() => {});
}

async function clearTabState(tabId) {
  const store = await chrome.storage.session.get(['done', 'noText']);
  for (const key of ['done', 'noText']) {
    const map = store[key] || {};
    if (map[tabId]) {
      delete map[tabId];
      await chrome.storage.session.set({ [key]: map });
    }
  }
}

// Page reloaded or tab closed: delete that tab's state
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status === 'loading') await clearTabState(tabId);
});
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await clearTabState(tabId);
});
