// 端末内OCR（Tesseract.js / 無料・APIキー不要）。必要になった時だけ読み込む
import { extractModelCandidates } from './logic.js';

const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
let loading = null;
let worker = null;

function loadScript(src) {
  if (window.Tesseract) return Promise.resolve();
  if (loading) return loading;
  loading = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.async = true; s.crossOrigin = 'anonymous';
    s.onload = resolve; s.onerror = () => { loading = null; reject(new Error('OCRエンジンを読み込めませんでした')); };
    document.head.appendChild(s);
  });
  return loading;
}

/** 画像（canvas/画像URL）から文字を読み取り、型番候補を返す */
export async function recognizeModelNumbers(image, onProgress = () => {}) {
  onProgress('読み取りエンジンを準備中…');
  await loadScript(TESSERACT_URL);
  if (!worker) {
    // 型番は英数字のため英語モデルを使用（軽量）
    worker = await window.Tesseract.createWorker('eng', 1, {
      logger: (m) => { if (m.status === 'recognizing text') onProgress(`読み取り中… ${Math.round(m.progress * 100)}%`); },
    });
    await worker.setParameters({ tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-/ ' });
  }
  const { data } = await worker.recognize(image);
  return { text: data.text, candidates: extractModelCandidates(data.text) };
}
