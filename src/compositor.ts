import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import {
  ASPECT_DIMENSIONS,
  BACKGROUND_PRESETS,
  createId,
  type AspectRatio,
  type CameraState,
  type CanvasStyle,
  type ClickMarker,
  type ExportOptions,
  type ExportProgress,
  type ExportResolution,
  type ExportResult,
  type ProjectState,
  type RedactMask,
  type VideoCardRect,
  type ZoomKeyframe,
} from './types';
import {
  clamp,
  evaluateCamera,
  getVisibleVideoRect,
  videoPointToCanvasPoint,
} from './spring';
import { pickRecorderMimeType } from './recorder';

export interface CompositorScratch {
  blurCanvas: HTMLCanvasElement;
  blurCtx: CanvasRenderingContext2D | null;
  pixelCanvas: HTMLCanvasElement;
  pixelCtx: CanvasRenderingContext2D | null;
}

export interface SampleDemoClip {
  blob: Blob;
  url: string;
  name: string;
  mimeType: string;
  duration: number;
  width: number;
  height: number;
  keyframes: ZoomKeyframe[];
  redactions: RedactMask[];
  clickMarkers: ClickMarker[];
}

export interface WebCodecsSupportInfo {
  supported: boolean;
  codec: string | null;
  hardwareAccelerated: boolean;
}

let defaultScratch: CompositorScratch | null = null;

export function createCompositorScratch(): CompositorScratch {
  const blurCanvas = document.createElement('canvas');
  const pixelCanvas = document.createElement('canvas');
  return {
    blurCanvas,
    blurCtx: blurCanvas.getContext('2d'),
    pixelCanvas,
    pixelCtx: pixelCanvas.getContext('2d'),
  };
}

function getScratch(provided?: CompositorScratch): CompositorScratch {
  if (provided) return provided;
  if (!defaultScratch) {
    defaultScratch = createCompositorScratch();
  }
  return defaultScratch;
}

/**
 * Returns H.264-safe even output dimensions for the requested aspect ratio and resolution.
 */
export function getOutputDimensions(
  aspect: AspectRatio,
  resolution: ExportResolution = '1080p'
): { width: number; height: number } {
  const dims = ASPECT_DIMENSIONS[aspect]?.[resolution] ?? { width: 1920, height: 1080 };
  return {
    width: dims.width - (dims.width % 2),
    height: dims.height - (dims.height % 2),
  };
}

/**
 * Computes the centered rounded video card bounds inside a canvas of size (canvasW, canvasH),
 * preserving source video aspect ratio and style padding/radius.
 */
export function computeVideoCardRect(
  canvasW: number,
  canvasH: number,
  videoW: number,
  videoH: number,
  style: CanvasStyle
): VideoCardRect {
  const safeVideoW = Math.max(1, videoW);
  const safeVideoH = Math.max(1, videoH);
  const minDim = Math.min(canvasW, canvasH);
  const pad = Math.round(minDim * clamp(style.padding, 0, 0.24));

  const availW = Math.max(32, canvasW - pad * 2);
  const availH = Math.max(32, canvasH - pad * 2);

  const videoAspect = safeVideoW / safeVideoH;
  const availAspect = availW / availH;

  let w: number;
  let h: number;
  if (videoAspect > availAspect) {
    w = availW;
    h = availW / videoAspect;
  } else {
    h = availH;
    w = availH * videoAspect;
  }

  const x = (canvasW - w) * 0.5;
  const y = (canvasH - h) * 0.5;
  const scaleFactor = canvasH / 1080;
  const radius = clamp(style.radius * scaleFactor, 0, Math.min(w, h) * 0.25);

  return { x, y, w, h, radius };
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, radius);
  } else {
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
  }
}

export function drawBackground(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  background: string
): void {
  const preset = BACKGROUND_PRESETS.find((p) => p.id === background);

  if (!preset) {
    ctx.fillStyle = background || '#0b0d14';
    ctx.fillRect(0, 0, width, height);
    return;
  }

  if (preset.type === 'solid' || preset.stops.length <= 1) {
    ctx.fillStyle = preset.stops[0] ?? '#0b0d14';
    ctx.fillRect(0, 0, width, height);
    return;
  }

  if (preset.type === 'linear') {
    const angleRad = (((preset.angle ?? 135) - 90) * Math.PI) / 180;
    const cx = width * 0.5;
    const cy = height * 0.5;
    const halfDiag = Math.hypot(width, height) * 0.5;
    const dx = Math.cos(angleRad) * halfDiag;
    const dy = Math.sin(angleRad) * halfDiag;
    const grad = ctx.createLinearGradient(cx - dx, cy - dy, cx + dx, cy + dy);
    const maxIdx = Math.max(1, preset.stops.length - 1);
    preset.stops.forEach((color, idx) => {
      grad.addColorStop(idx / maxIdx, color);
    });
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
    return;
  }

  // Multi-stop radial mesh backdrop
  ctx.fillStyle = preset.stops[0] ?? '#0b0d14';
  ctx.fillRect(0, 0, width, height);

  const anchors: Array<[number, number, number]> = [
    [0.18, 0.2, 0.72],
    [0.84, 0.26, 0.68],
    [0.52, 0.88, 0.78],
  ];
  const maxDim = Math.max(width, height);
  for (let i = 1; i < preset.stops.length && i - 1 < anchors.length; i++) {
    const [ax, ay, rad] = anchors[i - 1];
    const gx = width * ax;
    const gy = height * ay;
    const grad = ctx.createRadialGradient(gx, gy, 0, gx, gy, maxDim * rad);
    grad.addColorStop(0, preset.stops[i]);
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
  }
}

function getSourceDimensions(
  source: HTMLVideoElement | HTMLCanvasElement | ImageBitmap
): { width: number; height: number } {
  if (source instanceof HTMLVideoElement) {
    return {
      width: source.videoWidth || 1280,
      height: source.videoHeight || 720,
    };
  }
  return {
    width: source.width || 1280,
    height: source.height || 720,
  };
}

function drawRedactMask(
  ctx: CanvasRenderingContext2D,
  source: HTMLVideoElement | HTMLCanvasElement | ImageBitmap,
  srcW: number,
  srcH: number,
  mask: RedactMask,
  card: VideoCardRect,
  camera: CameraState,
  scaleFactor: number,
  scratch: CompositorScratch
): void {
  const view = getVisibleVideoRect(camera);
  const rx = card.x + ((mask.x - view.x) / view.w) * card.w;
  const ry = card.y + ((mask.y - view.y) / view.h) * card.h;
  const rw = (mask.w / view.w) * card.w;
  const rh = (mask.h / view.h) * card.h;

  // Cull masks completely outside the visible video card.
  if (
    rw < 1 ||
    rh < 1 ||
    rx + rw < card.x ||
    ry + rh < card.y ||
    rx > card.x + card.w ||
    ry > card.y + card.h
  ) {
    return;
  }

  const maskRadius = Math.min(8 * scaleFactor, rw * 0.22, rh * 0.22);

  // Source patch in original video pixel coordinates
  const sx = clamp(mask.x * srcW, 0, srcW - 1);
  const sy = clamp(mask.y * srcH, 0, srcH - 1);
  const sw = clamp(mask.w * srcW, 1, srcW - sx);
  const sh = clamp(mask.h * srcH, 1, srcH - sy);

  ctx.save();
  traceRoundedRect(ctx, rx, ry, rw, rh, maskRadius);
  ctx.clip();

  if (mask.style === 'blur' && scratch.blurCtx) {
    // Expand source sampling margin slightly so Gaussian blur never pulls black/transparent edges.
    const padSrcX = Math.min(20, sw * 0.25);
    const padSrcY = Math.min(20, sh * 0.25);
    const psx = clamp(sx - padSrcX, 0, srcW - 1);
    const psy = clamp(sy - padSrcY, 0, srcH - 1);
    const psw = clamp(sw + (sx - psx) + padSrcX, 1, srcW - psx);
    const psh = clamp(sh + (sy - psy) + padSrcY, 1, srcH - psy);

    const blurScale = 0.5;
    const bw = Math.max(8, Math.round(rw * blurScale));
    const bh = Math.max(8, Math.round(rh * blurScale));
    if (scratch.blurCanvas.width !== bw || scratch.blurCanvas.height !== bh) {
      scratch.blurCanvas.width = bw;
      scratch.blurCanvas.height = bh;
    }

    const bctx = scratch.blurCtx;
    bctx.clearRect(0, 0, bw, bh);
    bctx.filter = 'none';
    bctx.drawImage(source, psx, psy, psw, psh, 0, 0, bw, bh);

    const blurPx = clamp(Math.round(14 * scaleFactor * Math.sqrt(camera.scale)), 8, 36);
    const bleedX = (sx - psx) * (rw / Math.max(1, sw));
    const bleedY = (sy - psy) * (rh / Math.max(1, sh));
    const drawW = rw * (psw / Math.max(1, sw));
    const drawH = rh * (psh / Math.max(1, sh));

    ctx.filter = `blur(${blurPx}px)`;
    ctx.drawImage(scratch.blurCanvas, rx - bleedX, ry - bleedY, drawW, drawH);
    ctx.filter = 'none';

    // Subtle frosted glass tint so redacted area is unmistakably masked even on uniform surfaces
    ctx.fillStyle = 'rgba(15, 20, 32, 0.26)';
    ctx.fillRect(rx, ry, rw, rh);
  } else if (mask.style === 'pixelate' && scratch.pixelCtx) {
    const blockPx = clamp(Math.round(11 * scaleFactor * Math.sqrt(camera.scale)), 6, 26);
    const cols = clamp(Math.round(rw / blockPx), 4, 42);
    const rows = clamp(Math.round(rh / blockPx), 2, 32);

    if (scratch.pixelCanvas.width !== cols || scratch.pixelCanvas.height !== rows) {
      scratch.pixelCanvas.width = cols;
      scratch.pixelCanvas.height = rows;
    }

    const pctx = scratch.pixelCtx;
    pctx.imageSmoothingEnabled = true;
    pctx.clearRect(0, 0, cols, rows);
    pctx.drawImage(source, sx, sy, sw, sh, 0, 0, cols, rows);

    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(scratch.pixelCanvas, 0, 0, cols, rows, rx, ry, rw, rh);
    ctx.imageSmoothingEnabled = true;
  } else {
    // Solid opaque redaction bar
    ctx.fillStyle = '#090b10';
    ctx.fillRect(rx, ry, rw, rh);
  }

  // Optional label badge for solid bars or sufficiently tall blurred boxes
  const cleanLabel = mask.label.trim();
  if (cleanLabel && rh >= 18 * scaleFactor && rw >= 54 * scaleFactor) {
    const fontSize = clamp(Math.round(11 * scaleFactor), 9, 15);
    ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (mask.style === 'solid') {
      ctx.fillStyle = 'rgba(226, 232, 240, 0.85)';
      ctx.fillText(cleanLabel.toUpperCase(), rx + rw * 0.5, ry + rh * 0.5, rw - 10 * scaleFactor);
    } else if (rh >= 26 * scaleFactor) {
      const textWidth = Math.min(rw - 12 * scaleFactor, ctx.measureText(cleanLabel.toUpperCase()).width);
      const pillW = textWidth + 14 * scaleFactor;
      const pillH = fontSize + 7 * scaleFactor;
      const px = rx + (rw - pillW) * 0.5;
      const py = ry + (rh - pillH) * 0.5;
      traceRoundedRect(ctx, px, py, pillW, pillH, pillH * 0.5);
      ctx.fillStyle = 'rgba(9, 11, 16, 0.68)';
      ctx.fill();
      ctx.fillStyle = 'rgba(241, 245, 249, 0.9)';
      ctx.fillText(cleanLabel.toUpperCase(), rx + rw * 0.5, ry + rh * 0.5 + 0.5, rw - 16 * scaleFactor);
    }
  }

  ctx.restore();

  // Crisp 1px perimeter ring around mask
  ctx.save();
  traceRoundedRect(ctx, rx, ry, rw, rh, maskRadius);
  ctx.strokeStyle =
    mask.style === 'solid'
      ? 'rgba(255, 255, 255, 0.14)'
      : 'rgba(255, 255, 255, 0.22)';
  ctx.lineWidth = Math.max(1, scaleFactor);
  ctx.stroke();
  ctx.restore();
}

function drawClickRipples(
  ctx: CanvasRenderingContext2D,
  markers: readonly ClickMarker[],
  time: number,
  card: VideoCardRect,
  camera: CameraState,
  scaleFactor: number
): void {
  const rippleDuration = 0.65;
  const zoomBoost = Math.sqrt(Math.max(1, camera.scale));

  for (const marker of markers) {
    const age = time - marker.time;
    if (age < 0 || age > rippleDuration) continue;

    const pt = videoPointToCanvasPoint(marker.x, marker.y, card, camera);
    if (
      pt.x < card.x - 40 ||
      pt.x > card.x + card.w + 40 ||
      pt.y < card.y - 40 ||
      pt.y > card.y + card.h + 40
    ) {
      continue;
    }

    const u = clamp(age / rippleDuration, 0, 1);
    const easeOut = 1 - Math.pow(1 - u, 3);
    const alpha = Math.pow(1 - u, 1.8);
    const accent = marker.color || '#38bdf8';

    ctx.save();
    // Outer expanding ring
    const outerRadius = (8 + 34 * easeOut) * scaleFactor * zoomBoost;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, outerRadius, 0, Math.PI * 2);
    ctx.strokeStyle = accent;
    ctx.globalAlpha = alpha * 0.9;
    ctx.lineWidth = Math.max(1.5, 2.5 * scaleFactor * (1 - u * 0.45));
    ctx.stroke();

    // Inner soft glow fill
    const innerRadius = (6 + 14 * easeOut) * scaleFactor * zoomBoost;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, innerRadius, 0, Math.PI * 2);
    ctx.fillStyle = accent;
    ctx.globalAlpha = alpha * 0.28;
    ctx.fill();

    // Core crisp dot
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, Math.max(2, 4.5 * scaleFactor * (1 - u * 0.5)), 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.globalAlpha = alpha * 0.95;
    ctx.fill();
    ctx.restore();
  }
}

/**
 * Renders a complete GPU-accelerated Canvas2D composite frame:
 * Background -> Drop Shadow -> Rounded Clipped Video Card with Spring Camera ->
 * Video-Space Locked RedactMasks -> Click Ripples -> Inset Border.
 */
export function renderCompositeFrame(
  ctx: CanvasRenderingContext2D,
  source: HTMLVideoElement | HTMLCanvasElement | ImageBitmap,
  state: ProjectState,
  time: number,
  scratch?: CompositorScratch
): { card: VideoCardRect; camera: CameraState } {
  const canvasW = ctx.canvas.width;
  const canvasH = ctx.canvas.height;
  const scaleFactor = canvasH / 1080;
  const { width: srcW, height: srcH } = getSourceDimensions(source);

  const card = computeVideoCardRect(canvasW, canvasH, srcW, srcH, state.style);
  const camera = evaluateCamera(time, state.keyframes, state.cameraStiffness);
  const view = getVisibleVideoRect(camera);
  const pool = getScratch(scratch);

  // 1. Background
  drawBackground(ctx, canvasW, canvasH, state.style.background);

  // 2. Drop shadow beneath rounded video card
  const shadowStrength = clamp(state.style.shadow, 0, 1);
  if (shadowStrength > 0.01 && state.style.padding > 0.002) {
    ctx.save();
    traceRoundedRect(ctx, card.x, card.y, card.w, card.h, card.radius);
    ctx.shadowColor = `rgba(0, 0, 0, ${(0.62 * shadowStrength).toFixed(3)})`;
    ctx.shadowBlur = Math.round(54 * shadowStrength * scaleFactor);
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = Math.round(20 * shadowStrength * scaleFactor);
    ctx.fillStyle = '#050608';
    ctx.fill();
    ctx.restore();
  }

  // 3. Clipped video card + camera transform + video-locked redactions + ripples
  ctx.save();
  traceRoundedRect(ctx, card.x, card.y, card.w, card.h, card.radius);
  ctx.clip();

  // Fill dark backing behind video in case of transparent source
  ctx.fillStyle = '#050608';
  ctx.fillRect(card.x, card.y, card.w, card.h);

  const sx = view.x * srcW;
  const sy = view.y * srcH;
  const sw = view.w * srcW;
  const sh = view.h * srcH;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, sx, sy, sw, sh, card.x, card.y, card.w, card.h);

  // Active secret redaction masks locked strictly to video coordinate space
  for (const mask of state.redactions) {
    if (time >= mask.start && time <= mask.end) {
      drawRedactMask(ctx, source, srcW, srcH, mask, card, camera, scaleFactor, pool);
    }
  }

  // Click ripples in video coordinate space
  if (state.clickMarkers.length > 0) {
    drawClickRipples(ctx, state.clickMarkers, time, card, camera, scaleFactor);
  }

  ctx.restore();

  // 4. Crisp inset window border
  if (state.style.insetBorder) {
    ctx.save();
    traceRoundedRect(ctx, card.x + 0.5, card.y + 0.5, card.w - 1, card.h - 1, card.radius);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.lineWidth = Math.max(1, 1.2 * scaleFactor);
    ctx.stroke();
    ctx.restore();
  }

  return { card, camera };
}

/**
 * Probes whether this browser supports hardware/software WebCodecs H.264 encoding.
 */
export async function checkWebCodecsSupport(
  width = 1920,
  height = 1080,
  fps = 30
): Promise<WebCodecsSupportInfo> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return { supported: false, codec: null, hardwareAccelerated: false };
  }

  const codecs = ['avc1.640028', 'avc1.4d002a', 'avc1.42001f'];
  const evenW = width - (width % 2);
  const evenH = height - (height % 2);

  for (const codec of codecs) {
    for (const hw of ['prefer-hardware', 'no-preference'] as const) {
      try {
        const res = await VideoEncoder.isConfigSupported({
          codec,
          width: evenW,
          height: evenH,
          bitrate: 8_000_000,
          framerate: fps,
          hardwareAcceleration: hw,
        });
        if (res.supported) {
          return {
            supported: true,
            codec,
            hardwareAccelerated: hw === 'prefer-hardware',
          };
        }
      } catch {
        // Try next profile
      }
    }
  }

  return { supported: false, codec: null, hardwareAccelerated: false };
}

async function seekVideoDeterministic(video: HTMLVideoElement, time: number): Promise<void> {
  const maxT = Number.isFinite(video.duration) && video.duration > 0 ? video.duration - 0.002 : time;
  const target = clamp(time, 0, Math.max(0, maxT));
  if (Math.abs(video.currentTime - target) < 0.0015 && video.readyState >= 2) {
    return;
  }

  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      resolve();
    };
    const onSeeked = () => finish();
    const timer = window.setTimeout(finish, 1500);
    video.addEventListener('seeked', onSeeked, { once: true });
    try {
      video.currentTime = target;
    } catch {
      finish();
    }
  });
}

async function decodeTrimmedAudio(
  srcUrl: string,
  trimStart: number,
  trimEnd: number
): Promise<AudioBuffer | null> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') {
    return null;
  }
  if (typeof AudioContext === 'undefined') return null;

  let audioCtx: AudioContext | null = null;
  try {
    const resp = await fetch(srcUrl);
    if (!resp.ok) return null;
    const buf = await resp.arrayBuffer();
    audioCtx = new AudioContext();
    const decoded = await audioCtx.decodeAudioData(buf);
    const startSample = Math.max(0, Math.floor(trimStart * decoded.sampleRate));
    const endSample = Math.min(decoded.length, Math.ceil(trimEnd * decoded.sampleRate));
    const length = endSample - startSample;
    if (length <= 0) return null;

    const trimmed = audioCtx.createBuffer(decoded.numberOfChannels, length, decoded.sampleRate);
    for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
      const src = decoded.getChannelData(ch).subarray(startSample, endSample);
      trimmed.getChannelData(ch).set(src);
    }
    return trimmed;
  } catch {
    return null;
  } finally {
    if (audioCtx && audioCtx.state !== 'closed') {
      void audioCtx.close().catch(() => undefined);
    }
  }
}

async function encodeAudioBufferToMuxer(
  audioBuffer: AudioBuffer,
  muxer: Muxer<ArrayBufferTarget>
): Promise<void> {
  const sampleRate = audioBuffer.sampleRate;
  const numberOfChannels = Math.min(2, audioBuffer.numberOfChannels);
  let encoderError: Error | null = null;

  const audioEncoder = new AudioEncoder({
    output: (chunk, meta) => {
      muxer.addAudioChunk(chunk, meta);
    },
    error: (err) => {
      encoderError = err instanceof Error ? err : new Error(String(err));
    },
  });

  audioEncoder.configure({
    codec: 'mp4a.40.2',
    sampleRate,
    numberOfChannels,
    bitrate: 128_000,
  });

  const chunkFrames = 1024;
  const totalFrames = audioBuffer.length;
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numberOfChannels; ch++) {
    channels.push(audioBuffer.getChannelData(ch));
  }

  for (let offset = 0; offset < totalFrames; offset += chunkFrames) {
    if (encoderError) break;
    const frames = Math.min(chunkFrames, totalFrames - offset);
    const planar = new Float32Array(frames * numberOfChannels);
    for (let ch = 0; ch < numberOfChannels; ch++) {
      planar.set(channels[ch].subarray(offset, offset + frames), ch * frames);
    }
    const timestampUs = Math.round((offset / sampleRate) * 1_000_000);
    const audioData = new AudioData({
      format: 'f32-planar',
      sampleRate,
      numberOfFrames: frames,
      numberOfChannels,
      timestamp: timestampUs,
      data: planar,
    });
    audioEncoder.encode(audioData);
    audioData.close();
  }

  await audioEncoder.flush();
  audioEncoder.close();
  if (encoderError) throw encoderError;
}

async function exportWithWebCodecsMp4(
  srcUrl: string,
  state: ProjectState,
  trimStart: number,
  trimEnd: number,
  width: number,
  height: number,
  fps: 30 | 60,
  codec: string,
  bitrate: number,
  includeAudio: boolean,
  baseFilename: string,
  signal?: AbortSignal,
  onProgress?: (progress: ExportProgress) => void
): Promise<ExportResult> {
  const exportDuration = Math.max(0.1, trimEnd - trimStart);
  const totalFrames = Math.max(1, Math.round(exportDuration * fps));
  const frameDurationUs = Math.round(1_000_000 / fps);

  onProgress?.({
    phase: 'preparing',
    progress: 0,
    currentFrame: 0,
    totalFrames,
    etaSeconds: null,
    encoder: 'webcodecs-mp4',
    message: 'Initializing WebCodecs H.264 encoder...',
  });

  // Load isolated offscreen video element so the live preview stays undisturbed.
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.src = srcUrl;

  let videoEncoder: VideoEncoder | null = null;

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('Timed out loading video for export.')), 10000);
      video.onloadeddata = () => {
        window.clearTimeout(timer);
        resolve();
      };
      video.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error('Failed to load source video for MP4 export.'));
      };
    });

    // Optional AAC audio extraction if source has audio and browser supports AAC AudioEncoder
    let audioBuffer: AudioBuffer | null = null;
    if (includeAudio) {
      const decoded = await decodeTrimmedAudio(srcUrl, trimStart, trimEnd);
      if (decoded && typeof AudioEncoder !== 'undefined') {
        try {
          const check = await AudioEncoder.isConfigSupported({
            codec: 'mp4a.40.2',
            sampleRate: decoded.sampleRate,
            numberOfChannels: Math.min(2, decoded.numberOfChannels),
            bitrate: 128_000,
          });
          if (check.supported) {
            audioBuffer = decoded;
          }
        } catch {
          audioBuffer = null;
        }
      }
    }

    const target = new ArrayBufferTarget();
    const muxer = new Muxer({
      target,
      video: {
        codec: 'avc',
        width,
        height,
        frameRate: fps,
      },
      ...(audioBuffer
        ? {
            audio: {
              codec: 'aac',
              numberOfChannels: Math.min(2, audioBuffer.numberOfChannels),
              sampleRate: audioBuffer.sampleRate,
            },
          }
        : {}),
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset',
    });

    let encoderError: Error | null = null;
    videoEncoder = new VideoEncoder({
      output: (chunk, meta) => {
        muxer.addVideoChunk(chunk, meta);
      },
      error: (err) => {
        encoderError = err instanceof Error ? err : new Error(String(err));
      },
    });

    videoEncoder.configure({
      codec,
      width,
      height,
      bitrate,
      framerate: fps,
      latencyMode: 'quality',
    });

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not initialize 2D export canvas.');
    }

    const scratch = createCompositorScratch();
    const startedAt = performance.now();

    for (let i = 0; i < totalFrames; i++) {
      if (signal?.aborted) {
        throw new DOMException('Export cancelled by user', 'AbortError');
      }
      if (encoderError) {
        throw encoderError;
      }

      const t = Math.min(trimEnd, trimStart + i / fps);
      await seekVideoDeterministic(video, t);
      renderCompositeFrame(ctx, video, state, t, scratch);

      // Keep encoder queue bounded to avoid excessive GPU/RAM backpressure on 1080p60 exports.
      while (videoEncoder.encodeQueueSize > 8) {
        await new Promise((r) => window.setTimeout(r, 4));
        if (signal?.aborted) {
          throw new DOMException('Export cancelled by user', 'AbortError');
        }
      }

      const timestampUs = Math.round((i / fps) * 1_000_000);
      const frame = new VideoFrame(canvas, {
        timestamp: timestampUs,
        duration: frameDurationUs,
      });

      const isKeyFrame = i === 0 || i % (fps * 2) === 0;
      videoEncoder.encode(frame, { keyFrame: isKeyFrame });
      frame.close();

      if (i % 2 === 0 || i === totalFrames - 1) {
        const elapsedSec = (performance.now() - startedAt) / 1000;
        const doneRatio = (i + 1) / totalFrames;
        const eta = doneRatio > 0.02 ? (elapsedSec / doneRatio) * (1 - doneRatio) : null;
        onProgress?.({
          phase: 'encoding',
          progress: doneRatio * 0.92,
          currentFrame: i + 1,
          totalFrames,
          etaSeconds: eta !== null ? Math.max(0, Math.round(eta)) : null,
          encoder: 'webcodecs-mp4',
          message: `Encoding H.264 frame ${i + 1} / ${totalFrames}`,
        });
      }
    }

    onProgress?.({
      phase: 'muxing',
      progress: 0.94,
      currentFrame: totalFrames,
      totalFrames,
      etaSeconds: 1,
      encoder: 'webcodecs-mp4',
      message: audioBuffer ? 'Muxing AAC audio & MP4 container...' : 'Finalizing MP4 container...',
    });

    await videoEncoder.flush();
    videoEncoder.close();
    videoEncoder = null;

    if (encoderError) {
      throw encoderError;
    }

    if (audioBuffer) {
      try {
        await encodeAudioBufferToMuxer(audioBuffer, muxer);
      } catch {
        // Video chunks are already complete; continue if audio encoding fails.
      }
    }

    muxer.finalize();

    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    const url = URL.createObjectURL(blob);
    const filename = `${baseFilename}.mp4`;

    onProgress?.({
      phase: 'done',
      progress: 1,
      currentFrame: totalFrames,
      totalFrames,
      etaSeconds: 0,
      encoder: 'webcodecs-mp4',
      message: 'MP4 export complete',
    });

    return {
      blob,
      url,
      filename,
      mimeType: 'video/mp4',
      extension: 'mp4',
      encoder: 'webcodecs-mp4',
      duration: exportDuration,
      width,
      height,
      sizeBytes: blob.size,
    };
  } finally {
    if (videoEncoder && videoEncoder.state !== 'closed') {
      try {
        videoEncoder.close();
      } catch {
        // ignore
      }
    }
    video.removeAttribute('src');
    video.load();
  }
}

async function exportWithMediaRecorderWebm(
  srcUrl: string,
  state: ProjectState,
  trimStart: number,
  trimEnd: number,
  width: number,
  height: number,
  fps: 30 | 60,
  bitrate: number,
  includeAudio: boolean,
  baseFilename: string,
  signal?: AbortSignal,
  onProgress?: (progress: ExportProgress) => void
): Promise<ExportResult> {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('Neither WebCodecs nor MediaRecorder is supported in this browser.');
  }

  const exportDuration = Math.max(0.1, trimEnd - trimStart);
  const totalFrames = Math.max(1, Math.round(exportDuration * fps));

  onProgress?.({
    phase: 'preparing',
    progress: 0,
    currentFrame: 0,
    totalFrames,
    etaSeconds: Math.ceil(exportDuration),
    encoder: 'mediarecorder-webm',
    message: 'Starting MediaRecorder WebM fallback...',
  });

  const video = document.createElement('video');
  video.muted = !includeAudio;
  video.volume = includeAudio ? 1 : 0;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.src = srcUrl;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize 2D export canvas.');
  }

  let audioCtx: AudioContext | null = null;

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('Timed out loading video for WebM export.')), 10000);
      video.onloadeddata = () => {
        window.clearTimeout(timer);
        resolve();
      };
      video.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error('Failed to load source video for WebM export.'));
      };
    });

    await seekVideoDeterministic(video, trimStart);

    const canvasStream = canvas.captureStream(fps);
    const tracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()];

    if (includeAudio && typeof AudioContext !== 'undefined') {
      try {
        audioCtx = new AudioContext();
        const srcNode = audioCtx.createMediaElementSource(video);
        const dest = audioCtx.createMediaStreamDestination();
        srcNode.connect(dest);
        const audioTrack = dest.stream.getAudioTracks()[0];
        if (audioTrack) tracks.push(audioTrack);
      } catch {
        video.muted = true;
      }
    } else {
      video.muted = true;
    }

    const combinedStream = new MediaStream(tracks);
    const mimeType = pickRecorderMimeType() || 'video/webm';
    const recorder = new MediaRecorder(combinedStream, {
      mimeType,
      videoBitsPerSecond: bitrate,
    });

    const chunks: BlobPart[] = [];
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };

    const scratch = createCompositorScratch();
    let rafId = 0;

    const resultPromise = new Promise<ExportResult>((resolve, reject) => {
      let aborted = false;

      const onAbort = () => {
        aborted = true;
        window.cancelAnimationFrame(rafId);
        video.pause();
        if (recorder.state !== 'inactive') {
          try {
            recorder.stop();
          } catch {
            // ignore
          }
        }
        reject(new DOMException('Export cancelled by user', 'AbortError'));
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      recorder.onerror = () => {
        window.cancelAnimationFrame(rafId);
        signal?.removeEventListener('abort', onAbort);
        reject(new Error('MediaRecorder failed during WebM export.'));
      };

      recorder.onstop = () => {
        window.cancelAnimationFrame(rafId);
        signal?.removeEventListener('abort', onAbort);
        combinedStream.getTracks().forEach((t) => t.stop());
        if (aborted) return;

        const finalMime = recorder.mimeType || mimeType;
        const blob = new Blob(chunks, { type: finalMime });
        const url = URL.createObjectURL(blob);
        onProgress?.({
          phase: 'done',
          progress: 1,
          currentFrame: totalFrames,
          totalFrames,
          etaSeconds: 0,
          encoder: 'mediarecorder-webm',
          message: 'WebM export complete',
        });

        resolve({
          blob,
          url,
          filename: `${baseFilename}.webm`,
          mimeType: finalMime,
          extension: 'webm',
          encoder: 'mediarecorder-webm',
          duration: exportDuration,
          width,
          height,
          sizeBytes: blob.size,
        });
      };

      const renderLoop = () => {
        if (aborted) return;
        const t = clamp(video.currentTime, trimStart, trimEnd);
        renderCompositeFrame(ctx, video, state, t, scratch);

        const doneRatio = clamp((t - trimStart) / exportDuration, 0, 1);
        const currentFrame = Math.min(totalFrames, Math.round(doneRatio * totalFrames));
        onProgress?.({
          phase: 'encoding',
          progress: doneRatio * 0.96,
          currentFrame,
          totalFrames,
          etaSeconds: Math.max(0, Math.ceil((1 - doneRatio) * exportDuration)),
          encoder: 'mediarecorder-webm',
          message: `Recording WebM frame ${currentFrame} / ${totalFrames}`,
        });

        if (video.ended || video.currentTime >= trimEnd - 0.02) {
          video.pause();
          if (recorder.state !== 'inactive') {
            recorder.stop();
          }
          return;
        }
        rafId = window.requestAnimationFrame(renderLoop);
      };

      // Render initial frame before starting capture
      renderCompositeFrame(ctx, video, state, trimStart, scratch);
      recorder.start(200);
      void video
        .play()
        .then(() => {
          rafId = window.requestAnimationFrame(renderLoop);
        })
        .catch((err) => {
          if (recorder.state !== 'inactive') recorder.stop();
          reject(err instanceof Error ? err : new Error(String(err)));
        });
    });

    return await resultPromise;
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (audioCtx && audioCtx.state !== 'closed') {
      void audioCtx.close().catch(() => undefined);
    }
  }
}

/**
 * Exports the composited ZoomCut project 100% locally in-browser.
 * Primary path: deterministic frame-by-frame WebCodecs H.264 + mp4-muxer (.mp4).
 * Fallback path: automatic canvas.captureStream + MediaRecorder (.webm).
 */
export async function exportVideo(
  videoEl: HTMLVideoElement,
  state: ProjectState,
  onProgress?: (progress: ExportProgress) => void,
  options: ExportOptions = {}
): Promise<ExportResult> {
  const srcUrl = videoEl.currentSrc || videoEl.src || state.videoUrl;
  if (!srcUrl) {
    throw new Error('No source video loaded to export.');
  }

  const duration =
    state.duration > 0
      ? state.duration
      : Number.isFinite(videoEl.duration) && videoEl.duration > 0
        ? videoEl.duration
        : 0;
  if (duration <= 0) {
    throw new Error('Video duration is invalid or still loading.');
  }

  const trimStart = clamp(state.trimStart, 0, Math.max(0, duration - 0.1));
  const trimEnd =
    state.trimEnd > trimStart ? clamp(state.trimEnd, trimStart + 0.1, duration) : duration;

  const fps: 30 | 60 = options.fps ?? 30;
  const resolution: ExportResolution = options.resolution ?? '1080p';
  const { width, height } = getOutputDimensions(state.style.aspect, resolution);
  const bitrate = options.videoBitrate ?? (resolution === '1080p' ? (fps === 60 ? 12_000_000 : 8_500_000) : 5_500_000);
  const includeAudio = options.includeAudio ?? true;
  const format = options.format ?? 'auto';

  const rawBase =
    options.filename ||
    (state.videoName ? state.videoName.replace(/\.[^.]+$/, '') : 'zoomcut-export');
  const baseFilename = `${rawBase.replace(/[^a-zA-Z0-9_-]+/g, '-')}-zoomcut`;

  if (format !== 'webm') {
    const support = await checkWebCodecsSupport(width, height, fps);
    if (support.supported && support.codec) {
      try {
        return await exportWithWebCodecsMp4(
          srcUrl,
          state,
          trimStart,
          trimEnd,
          width,
          height,
          fps,
          support.codec,
          bitrate,
          includeAudio,
          baseFilename,
          options.signal,
          onProgress
        );
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          throw err;
        }
        if (format === 'mp4') {
          throw err;
        }
        // Automatic fallback to MediaRecorder WebM if hardware encoder threw at runtime
      }
    } else if (format === 'mp4') {
      throw new Error('WebCodecs H.264 MP4 encoding is not supported in this browser. Switch format to Auto or WebM.');
    }
  }

  return exportWithMediaRecorderWebm(
    srcUrl,
    state,
    trimStart,
    trimEnd,
    width,
    height,
    fps,
    bitrate,
    includeAudio,
    baseFilename,
    options.signal,
    onProgress
  );
}

/**
 * Draws one frame of the synthetic 8-second developer workspace demo clip
 * (split-pane `.env.production` secrets + animated CLI terminal).
 */
function drawSampleDemoFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  t: number
): void {
  // Desktop dark surface
  ctx.fillStyle = '#0d1117';
  ctx.fillRect(0, 0, width, height);

  // Subtle top bar
  ctx.fillStyle = '#161b22';
  ctx.fillRect(0, 0, width, 44);
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.fillRect(0, 43, width, 1);

  // Window traffic dots
  const dotColors = ['#ff5f56', '#ffbd2e', '#27c93f'];
  dotColors.forEach((c, idx) => {
    ctx.beginPath();
    ctx.arc(24 + idx * 20, 22, 6, 0, Math.PI * 2);
    ctx.fillStyle = c;
    ctx.fill();
  });

  ctx.font = '600 14px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillStyle = '#94a3b8';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('workspace / deploy-studio — .env.production  |  zsh', width * 0.5, 22);

  // Split divider
  const splitX = Math.round(width * 0.48);
  ctx.fillStyle = '#21262d';
  ctx.fillRect(splitX, 44, 2, height - 44);

  // Left pane header: .env.production
  ctx.fillStyle = '#0f141c';
  ctx.fillRect(0, 44, splitX, height - 44);
  ctx.fillStyle = '#161b22';
  ctx.fillRect(0, 44, splitX, 34);
  ctx.textAlign = 'left';
  ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillStyle = '#e2e8f0';
  ctx.fillText('.env.production', 20, 61);
  ctx.fillStyle = '#f59e0b';
  ctx.fillText('SENSITIVE', splitX - 96, 61);

  const envLines: Array<{ key: string; val: string; secret?: boolean }> = [
    { key: 'NODE_ENV', val: 'production' },
    { key: 'APP_REGION', val: 'ap-southeast-1' },
    { key: 'PORT', val: '8080' },
    { key: 'OPENAI_API_KEY', val: 'sk-proj-9f8a7c6b5d4e3f2a1b0c9d8e', secret: true },
    { key: 'STRIPE_SECRET', val: 'sk_live_51Nx92kLmPqR8vT44210z', secret: true },
    { key: 'WEBHOOK_SIGNING', val: 'whsec_8a12f0c49d33e1b7a991' },
    { key: 'LOG_LEVEL', val: 'info' },
    { key: 'TELEMETRY', val: 'disabled' },
  ];

  const highlightEnv = t >= 4.4 && t <= 7.6;
  ctx.font = '500 16px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

  envLines.forEach((line, idx) => {
    const y = 128 + idx * 44;
    if (highlightEnv && line.secret) {
      ctx.fillStyle = 'rgba(245, 158, 11, 0.12)';
      ctx.fillRect(14, y - 18, splitX - 28, 36);
    }
    ctx.fillStyle = '#475569';
    ctx.fillText(String(idx + 1).padStart(2, ' '), 20, y);

    ctx.fillStyle = line.secret ? '#f472b6' : '#7dd3fc';
    ctx.fillText(line.key, 56, y);

    const keyW = ctx.measureText(line.key).width;
    ctx.fillStyle = '#64748b';
    ctx.fillText('=', 56 + keyW + 4, y);

    ctx.fillStyle = line.secret ? '#fde047' : '#a7f3d0';
    ctx.fillText(line.val, 56 + keyW + 18, y);
  });

  // Right pane header: Terminal
  ctx.fillStyle = '#090c10';
  ctx.fillRect(splitX + 2, 44, width - splitX - 2, height - 44);
  ctx.fillStyle = '#161b22';
  ctx.fillRect(splitX + 2, 44, width - splitX - 2, 34);
  ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillStyle = '#38bdf8';
  ctx.fillText('TERMINAL — zsh', splitX + 22, 61);

  const tx = splitX + 24;
  ctx.font = '500 16px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

  const cmd = 'mcp-gate bench --verify --strict';
  const typedChars = clamp(Math.floor((t - 0.5) * 20), 0, cmd.length);
  const shownCmd = cmd.slice(0, typedChars);

  ctx.fillStyle = '#22c55e';
  ctx.fillText('➜  ~/workspace', tx, 126);
  ctx.fillStyle = '#f8fafc';
  ctx.fillText(shownCmd, tx + 156, 126);

  // Blinking terminal caret while typing
  if (t < 2.3 && Math.floor(t * 4) % 2 === 0) {
    const caretX = tx + 156 + ctx.measureText(shownCmd).width + 4;
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(caretX, 115, 9, 20);
  }

  const outputLines: Array<{ at: number; text: string; color: string }> = [
    { at: 2.2, text: '▸ Probing 207 upstream tool schemas...', color: '#94a3b8' },
    { at: 2.55, text: '  raw payload    : 3.08 MB  (771,934 tokens)', color: '#f87171' },
    { at: 2.9, text: '  folded index   : 1.57 KB  (393 tokens · -99.95%)', color: '#4ade80' },
    { at: 3.3, text: '  pinning check  : SHA-256 verified (0 rug-pulls)', color: '#38bdf8' },
    { at: 3.7, text: '✓ Ready on http://127.0.0.1:4190/mcp (4.94 MB bin)', color: '#a7f3d0' },
  ];

  outputLines.forEach((line, idx) => {
    if (t >= line.at) {
      ctx.fillStyle = line.color;
      ctx.fillText(line.text, tx, 178 + idx * 36);
    }
  });

  // Live animated metric progress bar inside terminal
  if (t >= 2.2) {
    const p = clamp((t - 2.2) / 1.5, 0, 1);
    const barX = tx;
    const barY = 390;
    const barW = width - splitX - 64;
    ctx.fillStyle = '#1e293b';
    traceRoundedRect(ctx, barX, barY, barW, 18, 9);
    ctx.fill();

    const grad = ctx.createLinearGradient(barX, barY, barX + barW, barY);
    grad.addColorStop(0, '#38bdf8');
    grad.addColorStop(1, '#22c55e');
    ctx.fillStyle = grad;
    traceRoundedRect(ctx, barX, barY, Math.max(18, barW * p), 18, 9);
    ctx.fill();

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillText(`Token Compression: ${(p * 99.95).toFixed(2)}%`, barX, barY + 38);
  }

  // Status footer bar
  ctx.fillStyle = '#161b22';
  ctx.fillRect(0, height - 32, width, 32);
  ctx.font = '500 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillStyle = '#64748b';
  ctx.fillText('LOCAL ONLY · ZERO UPLOAD · 1280×720 @ 30fps', 20, height - 16);
  ctx.textAlign = 'right';
  ctx.fillText(`t = ${t.toFixed(2)}s`, width - 20, height - 16);
  ctx.textAlign = 'left';

  // Animated pointer moving from terminal command (t=1..4) to .env secrets (t=4.5..7.5)
  let cx = width * 0.72;
  let cy = height * 0.24;
  if (t < 1.2) {
    const u = clamp(t / 1.2, 0, 1);
    cx = width * (0.5 + 0.22 * u);
    cy = height * (0.5 - 0.26 * u);
  } else if (t < 4.2) {
    cx = width * 0.72 + Math.sin(t * 2) * 14;
    cy = height * 0.34;
  } else {
    const u = clamp((t - 4.2) / 0.8, 0, 1);
    const smooth = u * u * (3 - 2 * u);
    cx = width * (0.72 + (0.28 - 0.72) * smooth);
    cy = height * (0.34 + (0.39 - 0.34) * smooth);
  }

  // Crisp cursor arrow
  ctx.save();
  ctx.translate(cx, cy);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 22);
  ctx.lineTo(6, 17);
  ctx.lineTo(11, 26);
  ctx.lineTo(14, 24);
  ctx.lineTo(9, 15);
  ctx.lineTo(17, 15);
  ctx.closePath();
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.strokeStyle = '#090b10';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();
}

/**
 * Generates an optional 8-second real synthetic animated terminal + `.env` demo video
 * on-the-fly in-browser (instant via WebCodecs + mp4-muxer, with MediaRecorder fallback)
 * so users can test Auto-Zoom + Locked Secret Redaction in 1 click.
 */
export async function generateSampleDemoVideo(): Promise<SampleDemoClip> {
  const width = 1280;
  const height = 720;
  const fps = 30;
  const duration = 8;
  const totalFrames = duration * fps;

  const keyframes: ZoomKeyframe[] = [
    {
      id: createId('zf'),
      start: 0.9,
      end: 4.0,
      targetX: 0.74,
      targetY: 0.36,
      scale: 2.0,
      easing: 'spring',
    },
    {
      id: createId('zf'),
      start: 4.5,
      end: 7.5,
      targetX: 0.25,
      targetY: 0.4,
      scale: 2.25,
      easing: 'spring',
    },
  ];

  // Exact normalized bounds covering the OPENAI_API_KEY and STRIPE_SECRET values in `.env.production`
  const redactions: RedactMask[] = [
    {
      id: createId('rd'),
      start: 0,
      end: duration,
      x: 0.145,
      y: 0.335,
      w: 0.31,
      h: 0.055,
      style: 'blur',
      label: 'OPENAI KEY',
    },
    {
      id: createId('rd'),
      start: 0,
      end: duration,
      x: 0.135,
      y: 0.396,
      w: 0.295,
      h: 0.055,
      style: 'pixelate',
      label: 'STRIPE SECRET',
    },
  ];

  const clickMarkers: ClickMarker[] = [
    { id: createId('clk'), time: 1.15, x: 0.72, y: 0.34, color: '#38bdf8' },
    { id: createId('clk'), time: 4.85, x: 0.28, y: 0.39, color: '#f59e0b' },
  ];

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable for sample demo generation.');
  }

  // Fast deterministic path: WebCodecs H.264 + mp4-muxer (~250ms total)
  const support = await checkWebCodecsSupport(width, height, fps);
  if (support.supported && support.codec) {
    const target = new ArrayBufferTarget();
    const muxer = new Muxer({
      target,
      video: { codec: 'avc', width, height, frameRate: fps },
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset',
    });

    let encErr: Error | null = null;
    const encoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (err) => {
        encErr = err instanceof Error ? err : new Error(String(err));
      },
    });

    encoder.configure({
      codec: support.codec,
      width,
      height,
      bitrate: 4_500_000,
      framerate: fps,
    });

    const frameDurUs = Math.round(1_000_000 / fps);
    for (let i = 0; i < totalFrames; i++) {
      if (encErr) break;
      drawSampleDemoFrame(ctx, width, height, i / fps);
      const frame = new VideoFrame(canvas, {
        timestamp: Math.round((i / fps) * 1_000_000),
        duration: frameDurUs,
      });
      encoder.encode(frame, { keyFrame: i === 0 || i % 60 === 0 });
      frame.close();
    }

    await encoder.flush();
    encoder.close();

    if (!encErr) {
      muxer.finalize();
      const blob = new Blob([target.buffer], { type: 'video/mp4' });
      return {
        blob,
        url: URL.createObjectURL(blob),
        name: 'sample-terminal-env-demo.mp4',
        mimeType: 'video/mp4',
        duration,
        width,
        height,
        keyframes,
        redactions,
        clickMarkers,
      };
    }
  }

  // Fallback path: MediaRecorder WebM
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('Cannot generate sample video: neither WebCodecs nor MediaRecorder is available.');
  }

  const stream = canvas.captureStream(fps);
  const mimeType = pickRecorderMimeType() || 'video/webm';
  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 4_000_000 });
  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  return new Promise<SampleDemoClip>((resolve, reject) => {
    let rafId = 0;
    const startMs = performance.now();

    recorder.onerror = () => {
      window.cancelAnimationFrame(rafId);
      stream.getTracks().forEach((tr) => tr.stop());
      reject(new Error('MediaRecorder failed while generating sample clip.'));
    };

    recorder.onstop = () => {
      window.cancelAnimationFrame(rafId);
      stream.getTracks().forEach((tr) => tr.stop());
      const finalMime = recorder.mimeType || mimeType;
      const blob = new Blob(chunks, { type: finalMime });
      resolve({
        blob,
        url: URL.createObjectURL(blob),
        name: 'sample-terminal-env-demo.webm',
        mimeType: finalMime,
        duration,
        width,
        height,
        keyframes,
        redactions,
        clickMarkers,
      });
    };

    const tick = () => {
      const elapsed = (performance.now() - startMs) / 1000;
      drawSampleDemoFrame(ctx, width, height, Math.min(duration, elapsed));
      if (elapsed >= duration) {
        if (recorder.state !== 'inactive') recorder.stop();
        return;
      }
      rafId = window.requestAnimationFrame(tick);
    };

    drawSampleDemoFrame(ctx, width, height, 0);
    recorder.start(200);
    rafId = window.requestAnimationFrame(tick);
  });
}
