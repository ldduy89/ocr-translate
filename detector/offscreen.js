// Chạy comic-text-detector (ONNX) trong offscreen document: nhận ảnh từ service worker, trả về các khung.
// Toạ độ trả về là pixel của ảnh gốc: { x0, y0, x1, y1, conf, cls }. cls 0/1 theo điểm cao hơn (xem README của server).

const MODEL_SIZE = 1024;
const CONF = 0.4;      // điểm tối thiểu
const NMS_IOU = 0.45;  // gộp khung cùng lớp trùng nhau quá mức này
// Tên file model đặt trong detector/model (fp16 hoặc fp32 đều được)
const MODEL_URL = chrome.runtime.getURL('detector/model/detector.fp16.onnx');

ort.env.wasm.wasmPaths = chrome.runtime.getURL('detector/');
ort.env.wasm.numThreads = 1; // không cần cross-origin isolation (không có SharedArrayBuffer trong extension)

// float32 -> float16 bit pattern, and float16 bit pattern -> float32 (for models exported in fp16)
function f32ToF16(v) {
  const f32 = new Float32Array(1); const u32 = new Uint32Array(f32.buffer);
  f32[0] = v; const x = u32[0];
  const sign = (x >>> 16) & 0x8000;
  let exp = ((x >>> 23) & 0xff) - 127 + 15;
  let mant = x & 0x7fffff;
  if (exp <= 0) return sign;                 // too small: zero
  if (exp >= 31) return sign | 0x7c00;       // too large: infinity
  return sign | (exp << 10) | (mant >>> 13);
}
function f16ToF32(h) {
  const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return s * m * 5.960464477539063e-8;   // subnormal
  if (e === 31) return m ? NaN : s * Infinity;
  return s * Math.pow(2, e - 15) * (1 + m / 1024);
}

let sessionPromise = null;
function getSession() {
  if (!sessionPromise) {
    sessionPromise = ort.InferenceSession.create(MODEL_URL, { executionProviders: ['wasm'] }).catch((err) => {
      sessionPromise = null; // thử lại lần sau
      throw new Error('không tải được model (đã đặt comic-text-detector.onnx vào detector/model chưa?): ' + err.message);
    });
  }
  return sessionPromise;
}

async function decode(b64, mime) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return createImageBitmap(new Blob([bytes], { type: mime || 'image/jpeg' }));
}

// Một ô vuông (side = chiều rộng trang) đưa vào model 1024x1024, trả về khung của ô đó theo pixel của ô
async function runTile(session, page, y0, side) {
  const cvs = document.createElement('canvas');
  cvs.width = MODEL_SIZE;
  cvs.height = MODEL_SIZE;
  const ctx = cvs.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, MODEL_SIZE, MODEL_SIZE);
  const srcH = Math.min(side, page.height - y0); // ô cuối có thể thấp hơn: đệm đen phía dưới
  // ô được phóng về 1024 theo chiều ngang; phần thiếu ở dưới (ô cuối) vẫn là đen
  ctx.drawImage(page, 0, y0, side, srcH, 0, 0, MODEL_SIZE, (srcH / side) * MODEL_SIZE);

  const px = ctx.getImageData(0, 0, MODEL_SIZE, MODEL_SIZE).data;
  const plane = MODEL_SIZE * MODEL_SIZE;
  const input = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    input[i] = px[i * 4] / 255;                 // R
    input[plane + i] = px[i * 4 + 1] / 255;     // G
    input[2 * plane + i] = px[i * 4 + 2] / 255; // B
  }
  const inName = session.inputNames[0];
  const meta = session.inputMetadata ? session.inputMetadata[inName] : null;
  const wantsHalf = meta && meta.type === 'float16';
  const tensorData = wantsHalf ? Uint16Array.from(input, f32ToF16) : input;
  const feeds = { [inName]: new ort.Tensor(wantsHalf ? 'float16' : 'float32', tensorData, [1, 3, MODEL_SIZE, MODEL_SIZE]) };
  const out = await session.run(feeds);
  const blk = out.blk || out[session.outputNames[0]];
  const [, rows, cols] = blk.dims;
  // float16 output: its data is Uint16 bit patterns, read it as float32
  const d = blk.type === 'float16' ? Float32Array.from(blk.data, f16ToF32) : blk.data;
  const scale = side / MODEL_SIZE;
  const boxes = [];
  for (let r = 0; r < rows; r++) {
    const o = r * cols;
    const cx = d[o], cy = d[o + 1], w = d[o + 2], h = d[o + 3], obj = d[o + 4];
    const c0 = d[o + 5], c1 = d[o + 6];
    const score = obj * Math.max(c0, c1);
    if (score < CONF) continue;
    boxes.push({
      x0: (cx - w / 2) * scale,
      y0: (cy - h / 2) * scale + y0,
      x1: (cx + w / 2) * scale,
      y1: (cy + h / 2) * scale + y0,
      conf: score,
      cls: c1 > c0 ? 1 : 0,
    });
  }
  return boxes;
}

function iou(a, b) {
  const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const inter = ix * iy;
  const ua = (a.x1 - a.x0) * (a.y1 - a.y0) + (b.x1 - b.x0) * (b.y1 - b.y0) - inter;
  return ua > 0 ? inter / ua : 0;
}

// NMS theo từng lớp: giữ khung có điểm cao, bỏ khung trùng quá nhiều
function nms(boxes) {
  const kept = [];
  for (const cls of [0, 1]) {
    const list = boxes.filter((b) => b.cls === cls).sort((a, b) => b.conf - a.conf);
    const alive = [];
    for (const b of list) {
      if (alive.every((k) => iou(k, b) <= NMS_IOU)) alive.push(b);
    }
    kept.push(...alive);
  }
  return kept;
}

async function detect(b64, mime) {
  const session = await getSession();
  const page = await decode(b64, mime);
  const W = page.width, H = page.height;
  const tile = W;                                 // ô vuông, cạnh = chiều rộng trang
  const stride = Math.max(1, Math.floor(tile * 0.75)); // chồng 25% để chữ nằm trên đường cắt vẫn được thấy
  const starts = [];
  for (let y = 0; y + tile <= H; y += stride) starts.push(y);
  if (!starts.length || starts[starts.length - 1] + tile < H) starts.push(Math.max(0, H - tile));

  const all = [];
  for (const y0 of starts) all.push(...(await runTile(session, page, y0, tile)));
  page.close();

  const boxes = nms(all)
    .map((b) => ({ ...b, x0: Math.max(0, b.x0), y0: Math.max(0, b.y0), x1: Math.min(W, b.x1), y1: Math.min(H, b.y1) }))
    .filter((b) => b.x1 - b.x0 >= 2 && b.y1 - b.y0 >= 2);
  return { width: W, height: H, boxes };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== 'DETECT') return false;
  detect(msg.b64, msg.mime)
    .then((r) => sendResponse({ ok: true, ...r }))
    .catch((err) => sendResponse({ ok: false, error: String(err && err.message || err) }));
  return true; // trả lời bất đồng bộ
});
