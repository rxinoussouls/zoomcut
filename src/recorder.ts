import { createId, type ClickMarker, type ZoomKeyframe } from './types';
import { clamp } from './spring';

export interface VideoMetadata {
  duration: number;
  width: number;
  height: number;
}

export interface RecordingOptions {
  includeMic?: boolean;
  frameRate?: number;
  defaultZoomScale?: number;
  defaultZoomDuration?: number;
  /** Keyboard key (case-insensitive) to drop a zoom marker while recording. Set `null` to disable. */
  hotkey?: string | null;
  onMarkerDropped?: (keyframe: ZoomKeyframe, clickMarker: ClickMarker) => void;
  onElapsed?: (seconds: number) => void;
  onStopped?: (result: RecordingResult) => void;
  onError?: (error: Error) => void;
}

export interface RecordingResult extends VideoMetadata {
  blob: Blob;
  url: string;
  mimeType: string;
  name: string;
  keyframes: ZoomKeyframe[];
  clickMarkers: ClickMarker[];
}

export interface ScreenCaptureSession {
  /** Live MediaStream (suitable for attaching to a preview <video> element while recording). */
  stream: MediaStream;
  mimeType: string;
  getElapsed: () => number;
  isRecording: () => boolean;
  /** Stamps a zoom keyframe & click ripple at the current recording timestamp. */
  dropZoomMarker: (
    targetX?: number,
    targetY?: number,
    scale?: number
  ) => { keyframe: ZoomKeyframe; clickMarker: ClickMarker };
  stop: () => Promise<RecordingResult>;
  cancel: () => void;
}

export interface ImportedVideoResult extends VideoMetadata {
  blob: Blob;
  url: string;
  name: string;
  mimeType: string;
}

export interface ActivityDetectionOptions {
  /** Sampling interval in seconds (auto-scaled on long videos to keep analysis fast). */
  sampleInterval?: number;
  /** Max frames to sample across the clip (default: 72). */
  maxSamples?: number;
  /** Maximum number of keyframes to propose (default: 6). */
  maxKeyframes?: number;
  /** Minimum keyframe duration in seconds (default: 2.0). */
  minKeyframeDuration?: number;
  /** Trim bounds to restrict analysis. */
  trimStart?: number;
  trimEnd?: number;
  /** Optional abort signal. */
  signal?: AbortSignal;
}

export interface ActivityDetectionResult {
  keyframes: ZoomKeyframe[];
  clickMarkers: ClickMarker[];
  samplesAnalyzed: number;
}

const SUPPORTED_VIDEO_EXTENSIONS = /\.(mp4|webm|mov|m4v|mkv|ogv|ogg)$/i;

export function pickRecorderMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return 'video/webm';
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=h264,opus',
    'video/webm;codecs=h264',
    'video/webm',
    'video/mp4',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

/**
 * Probes real duration, width, and height for a video URL, safely handling
 * Chrome MediaRecorder's `duration === Infinity` WebM metadata quirk.
 */
export async function probeVideoMetadata(
  url: string,
  fallbackDuration = 0
): Promise<VideoMetadata> {
  return new Promise<VideoMetadata>((resolve, reject) => {
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;

    let settled = false;
    const timeoutId = window.setTimeout(() => {
      if (!settled) {
        finish({
          duration:
            Number.isFinite(video.duration) && video.duration > 0
              ? video.duration
              : Math.max(0.1, fallbackDuration),
          width: video.videoWidth || 1280,
          height: video.videoHeight || 720,
        });
      }
    }, 6000);

    const cleanup = () => {
      window.clearTimeout(timeoutId);
      video.onloadedmetadata = null;
      video.ontimeupdate = null;
      video.ondurationchange = null;
      video.onerror = null;
      video.removeAttribute('src');
      video.load();
    };

    const finish = (meta: VideoMetadata) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(meta);
    };

    video.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Failed to decode video metadata. Unsupported or corrupt media file.'));
    };

    video.onloadedmetadata = () => {
      const width = video.videoWidth || 1280;
      const height = video.videoHeight || 720;

      if (Number.isFinite(video.duration) && video.duration > 0) {
        finish({ duration: video.duration, width, height });
        return;
      }

      // Chrome MediaRecorder WebM blobs often report Infinity until seeked past EOF.
      const resolveInfinity = () => {
        if (Number.isFinite(video.duration) && video.duration > 0) {
          finish({ duration: video.duration, width, height });
        }
      };

      video.ondurationchange = resolveInfinity;
      video.ontimeupdate = () => {
        if (Number.isFinite(video.duration) && video.duration > 0) {
          finish({ duration: video.duration, width, height });
        } else if (fallbackDuration > 0) {
          finish({ duration: fallbackDuration, width, height });
        }
      };

      try {
        video.currentTime = 1e7;
      } catch {
        finish({ duration: Math.max(0.1, fallbackDuration), width, height });
      }
    };

    video.src = url;
  });
}

/**
 * Starts a local browser screen capture session via getDisplayMedia + MediaRecorder,
 * optionally mixing microphone audio and listening for a live zoom-marker hotkey ('Z').
 */
export async function startScreenCapture(
  options: RecordingOptions = {}
): Promise<ScreenCaptureSession> {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    throw new Error('Screen recording requires navigator.mediaDevices.getDisplayMedia (HTTPS or localhost).');
  }
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('MediaRecorder is not supported in this browser.');
  }

  const frameRate = clamp(options.frameRate ?? 60, 15, 60);
  const defaultScale = clamp(options.defaultZoomScale ?? 2.0, 1.2, 4.0);
  const defaultZoomDuration = clamp(options.defaultZoomDuration ?? 2.6, 0.8, 10.0);
  const hotkey = options.hotkey === undefined ? 'z' : options.hotkey;

  const displayStream = await navigator.mediaDevices.getDisplayMedia({
    video: {
      frameRate: { ideal: frameRate, max: frameRate },
    },
    audio: true,
  });

  let micStream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;

  if (options.includeMic) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
    } catch {
      // Gracefully continue with display capture if microphone permission is denied.
      micStream = null;
    }
  }

  const videoTrack = displayStream.getVideoTracks()[0];
  if (!videoTrack) {
    displayStream.getTracks().forEach((t) => t.stop());
    micStream?.getTracks().forEach((t) => t.stop());
    throw new Error('No video track returned by screen capture.');
  }

  // Combine video track with mixed display + mic audio when both exist.
  const combinedTracks: MediaStreamTrack[] = [videoTrack];
  const displayAudioTracks = displayStream.getAudioTracks();
  const micAudioTracks = micStream ? micStream.getAudioTracks() : [];

  if (displayAudioTracks.length > 0 && micAudioTracks.length > 0 && typeof AudioContext !== 'undefined') {
    audioCtx = new AudioContext();
    const dest = audioCtx.createMediaStreamDestination();
    const displaySrc = audioCtx.createMediaStreamSource(new MediaStream(displayAudioTracks));
    const micSrc = audioCtx.createMediaStreamSource(new MediaStream(micAudioTracks));
    displaySrc.connect(dest);
    micSrc.connect(dest);
    const mixedTrack = dest.stream.getAudioTracks()[0];
    if (mixedTrack) combinedTracks.push(mixedTrack);
  } else if (micAudioTracks.length > 0) {
    combinedTracks.push(micAudioTracks[0]);
  } else if (displayAudioTracks.length > 0) {
    combinedTracks.push(displayAudioTracks[0]);
  }

  const combinedStream = new MediaStream(combinedTracks);
  const mimeType = pickRecorderMimeType();
  const recorderOptions: MediaRecorderOptions = {
    videoBitsPerSecond: 10_000_000,
    ...(mimeType ? { mimeType } : {}),
  };
  const recorder = new MediaRecorder(combinedStream, recorderOptions);

  const chunks: BlobPart[] = [];
  const keyframes: ZoomKeyframe[] = [];
  const clickMarkers: ClickMarker[] = [];
  let recording = true;
  let cancelled = false;
  const startedAt = performance.now();
  let stopPromise: Promise<RecordingResult> | null = null;

  const getElapsed = () => Math.max(0, (performance.now() - startedAt) / 1000);

  const dropZoomMarker = (targetX = 0.5, targetY = 0.5, scale = defaultScale) => {
    const nowSec = getElapsed();
    const start = Math.max(0, Number((nowSec - 0.12).toFixed(3)));
    const end = Number((start + defaultZoomDuration).toFixed(3));
    const clampedX = clamp(targetX, 0.05, 0.95);
    const clampedY = clamp(targetY, 0.05, 0.95);

    const keyframe: ZoomKeyframe = {
      id: createId('zf'),
      start,
      end,
      targetX: clampedX,
      targetY: clampedY,
      scale: clamp(scale, 1.2, 4.0),
      easing: 'spring',
    };
    const clickMarker: ClickMarker = {
      id: createId('clk'),
      time: Number(nowSec.toFixed(3)),
      x: clampedX,
      y: clampedY,
    };

    keyframes.push(keyframe);
    clickMarkers.push(clickMarker);
    options.onMarkerDropped?.(keyframe, clickMarker);
    return { keyframe, clickMarker };
  };

  const handleKeyDown = (ev: KeyboardEvent) => {
    if (!recording || !hotkey) return;
    if (ev.repeat || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const target = ev.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return;
    }
    if (ev.key.toLowerCase() === hotkey.toLowerCase()) {
      ev.preventDefault();
      dropZoomMarker();
    }
  };

  if (hotkey) {
    window.addEventListener('keydown', handleKeyDown);
  }

  const elapsedTimer = window.setInterval(() => {
    if (recording) {
      options.onElapsed?.(getElapsed());
    }
  }, 100);

  const teardownResources = () => {
    recording = false;
    window.clearInterval(elapsedTimer);
    if (hotkey) {
      window.removeEventListener('keydown', handleKeyDown);
    }
    displayStream.getTracks().forEach((t) => t.stop());
    micStream?.getTracks().forEach((t) => t.stop());
    if (audioCtx && audioCtx.state !== 'closed') {
      void audioCtx.close().catch(() => undefined);
    }
  };

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) {
      chunks.push(ev.data);
    }
  };

  recorder.onerror = () => {
    const err = new Error('Screen recording interrupted by MediaRecorder error.');
    teardownResources();
    options.onError?.(err);
  };

  const finalizeRecording = (): Promise<RecordingResult> => {
    if (stopPromise) return stopPromise;

    stopPromise = new Promise<RecordingResult>((resolve, reject) => {
      const elapsedAtStop = Math.max(0.2, getElapsed());

      const buildResult = async () => {
        try {
          const finalMime = recorder.mimeType || mimeType || 'video/webm';
          const blob = new Blob(chunks, { type: finalMime });
          const url = URL.createObjectURL(blob);
          const meta = await probeVideoMetadata(url, elapsedAtStop);

          const normalizedKeyframes = keyframes.map((kf) => ({
            ...kf,
            start: clamp(kf.start, 0, Math.max(0, meta.duration - 0.25)),
            end: clamp(kf.end, Math.min(meta.duration, kf.start + 0.4), meta.duration),
          }));

          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const result: RecordingResult = {
            blob,
            url,
            mimeType: finalMime,
            name: `zoomcut-recording-${stamp}.webm`,
            duration: meta.duration,
            width: meta.width,
            height: meta.height,
            keyframes: normalizedKeyframes,
            clickMarkers: clickMarkers.filter((m) => m.time <= meta.duration),
          };
          options.onStopped?.(result);
          resolve(result);
        } catch (err) {
          const wrapped = err instanceof Error ? err : new Error(String(err));
          options.onError?.(wrapped);
          reject(wrapped);
        }
      };

      if (recorder.state === 'inactive') {
        teardownResources();
        if (cancelled) {
          reject(new Error('Recording cancelled.'));
          return;
        }
        void buildResult();
        return;
      }

      recorder.onstop = () => {
        teardownResources();
        if (cancelled) {
          reject(new Error('Recording cancelled.'));
          return;
        }
        void buildResult();
      };

      try {
        recorder.stop();
      } catch (err) {
        teardownResources();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    return stopPromise;
  };

  // Stop cleanly if the user clicks the browser's built-in "Stop sharing" button.
  videoTrack.addEventListener('ended', () => {
    if (recording && !cancelled) {
      void finalizeRecording();
    }
  });

  recorder.start(250);

  return {
    stream: combinedStream,
    mimeType: recorder.mimeType || mimeType || 'video/webm',
    getElapsed,
    isRecording: () => recording,
    dropZoomMarker,
    stop: finalizeRecording,
    cancel: () => {
      cancelled = true;
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // ignore
        }
      }
      teardownResources();
    },
  };
}

/**
 * Validates and imports any local video file (.mp4, .webm, .mov, etc.) into a
 * browser-local ObjectURL with probed metadata (zero upload).
 */
export async function importVideoFile(file: File): Promise<ImportedVideoResult> {
  const isVideoMime = file.type.startsWith('video/');
  const isVideoExt = SUPPORTED_VIDEO_EXTENSIONS.test(file.name);
  if (!isVideoMime && !isVideoExt) {
    throw new Error(`Unsupported file "${file.name}". Please choose an .mp4, .webm, or .mov video.`);
  }

  const url = URL.createObjectURL(file);
  try {
    const meta = await probeVideoMetadata(url);
    return {
      blob: file,
      url,
      name: file.name,
      mimeType: file.type || 'video/mp4',
      duration: meta.duration,
      width: meta.width,
      height: meta.height,
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function seekVideoTo(video: HTMLVideoElement, time: number): Promise<void> {
  const target = clamp(time, 0, Math.max(0, (video.duration || 0) - 0.002));
  if (Math.abs(video.currentTime - target) < 0.004 && video.readyState >= 2) {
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
    const timer = window.setTimeout(finish, 1200);
    video.addEventListener('seeked', onSeeked, { once: true });
    try {
      video.currentTime = target;
    } catch {
      finish();
    }
  });
}

interface MotionSample {
  time: number;
  cx: number;
  cy: number;
  energy: number;
  spread: number;
}

/**
 * Samples frames from a local video on an offscreen canvas, detects localized
 * UI/typing/click motion hotspots via grid frame-differencing (filtering out
 * full-screen scene cuts), and proposes non-overlapping ZoomKeyframes + ClickMarkers.
 */
export async function detectActivityKeyframes(
  videoSource: string | HTMLVideoElement,
  options: ActivityDetectionOptions = {},
  onProgress?: (progress: number) => void
): Promise<ActivityDetectionResult> {
  const srcUrl = typeof videoSource === 'string' ? videoSource : videoSource.currentSrc || videoSource.src;
  if (!srcUrl) {
    throw new Error('No video source available for activity analysis.');
  }

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.src = srcUrl;

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('Timed out loading video for analysis.')), 8000);
      video.onloadeddata = () => {
        window.clearTimeout(timer);
        resolve();
      };
      video.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error('Could not decode video frames for activity analysis.'));
      };
    });

    const metaDuration =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : (await probeVideoMetadata(srcUrl)).duration;

    const startSec = clamp(options.trimStart ?? 0, 0, metaDuration);
    const endSec = clamp(
      options.trimEnd && options.trimEnd > startSec ? options.trimEnd : metaDuration,
      startSec,
      metaDuration
    );
    const span = endSec - startSec;
    if (span < 0.6) {
      return { keyframes: [], clickMarkers: [], samplesAnalyzed: 0 };
    }

    const maxSamples = clamp(options.maxSamples ?? 72, 10, 160);
    const baseInterval = options.sampleInterval ?? 0.35;
    const step = Math.max(baseInterval, span / maxSamples);
    const sampleTimes: number[] = [];
    for (let t = startSec; t <= endSec - 0.05; t += step) {
      sampleTimes.push(t);
    }

    const analyzeW = 160;
    const analyzeH = 90;
    const gridCols = 16;
    const gridRows = 9;
    const cellW = analyzeW / gridCols;
    const cellH = analyzeH / gridRows;

    const canvas = document.createElement('canvas');
    canvas.width = analyzeW;
    canvas.height = analyzeH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable for activity analysis.');
    }

    let prevData: Uint8ClampedArray | null = null;
    const hotspots: MotionSample[] = [];
    const cellEnergies = new Float32Array(gridCols * gridRows);

    for (let i = 0; i < sampleTimes.length; i++) {
      if (options.signal?.aborted) {
        throw new DOMException('Activity analysis aborted', 'AbortError');
      }

      const t = sampleTimes[i];
      await seekVideoTo(video, t);
      ctx.drawImage(video, 0, 0, analyzeW, analyzeH);
      const curr = ctx.getImageData(0, 0, analyzeW, analyzeH).data;

      if (prevData) {
        cellEnergies.fill(0);
        let activeCellCount = 0;
        let peakCellIdx = -1;
        let peakCellEnergy = 0;

        for (let gy = 0; gy < gridRows; gy++) {
          for (let gx = 0; gx < gridCols; gx++) {
            let sumDiff = 0;
            const x0 = Math.floor(gx * cellW);
            const y0 = Math.floor(gy * cellH);
            const x1 = Math.floor((gx + 1) * cellW);
            const y1 = Math.floor((gy + 1) * cellH);
            let count = 0;

            for (let py = y0; py < y1; py += 2) {
              for (let px = x0; px < x1; px += 2) {
                const idx = (py * analyzeW + px) * 4;
                const dr = Math.abs(curr[idx] - prevData[idx]);
                const dg = Math.abs(curr[idx + 1] - prevData[idx + 1]);
                const db = Math.abs(curr[idx + 2] - prevData[idx + 2]);
                sumDiff += (dr + dg + db) / 3;
                count++;
              }
            }

            const meanDiff = count > 0 ? sumDiff / count : 0;
            const cellIndex = gy * gridCols + gx;
            cellEnergies[cellIndex] = meanDiff;
            if (meanDiff >= 10) {
              activeCellCount++;
            }
            if (meanDiff > peakCellEnergy) {
              peakCellEnergy = meanDiff;
              peakCellIdx = cellIndex;
            }
          }
        }

        const activeFraction = activeCellCount / (gridCols * gridRows);
        // Ignore static frames and ignore full-screen transitions (>62% changing simultaneously).
        if (peakCellIdx >= 0 && peakCellEnergy >= 13 && activeFraction > 0 && activeFraction <= 0.62) {
          const peakGx = peakCellIdx % gridCols;
          const peakGy = Math.floor(peakCellIdx / gridCols);

          // Compute energy-weighted centroid within a local 5x3 neighborhood around the peak cell
          // so unrelated tiny changes (e.g. a system clock) do not pull the focus away.
          let weightSum = 0;
          let sumX = 0;
          let sumY = 0;
          let localActive = 0;

          for (let dy = -2; dy <= 2; dy++) {
            const gy = peakGy + dy;
            if (gy < 0 || gy >= gridRows) continue;
            for (let dx = -3; dx <= 3; dx++) {
              const gx = peakGx + dx;
              if (gx < 0 || gx >= gridCols) continue;
              const e = cellEnergies[gy * gridCols + gx];
              if (e < 8) continue;
              const w = e * e;
              weightSum += w;
              sumX += ((gx + 0.5) / gridCols) * w;
              sumY += ((gy + 0.5) / gridRows) * w;
              localActive++;
            }
          }

          if (weightSum > 0) {
            hotspots.push({
              time: t,
              cx: clamp(sumX / weightSum, 0.08, 0.92),
              cy: clamp(sumY / weightSum, 0.08, 0.92),
              energy: peakCellEnergy,
              spread: localActive / 21,
            });
          }
        }
      }

      prevData = new Uint8ClampedArray(curr);
      onProgress?.((i + 1) / sampleTimes.length);
    }

    // Group temporally & spatially coherent hotspot samples into clusters.
    interface Cluster {
      start: number;
      end: number;
      weightedX: number;
      weightedY: number;
      totalWeight: number;
      peakTime: number;
      peakEnergy: number;
      peakX: number;
      peakY: number;
      avgSpread: number;
      count: number;
    }

    const clusters: Cluster[] = [];
    for (const sample of hotspots) {
      const last = clusters[clusters.length - 1];
      if (last) {
        const lastX = last.weightedX / last.totalWeight;
        const lastY = last.weightedY / last.totalWeight;
        const dist = Math.hypot(sample.cx - lastX, sample.cy - lastY);
        const timeGap = sample.time - last.end;
        if (timeGap <= Math.max(1.25, step * 3.2) && dist <= 0.25) {
          last.end = sample.time;
          last.weightedX += sample.cx * sample.energy;
          last.weightedY += sample.cy * sample.energy;
          last.totalWeight += sample.energy;
          last.avgSpread = (last.avgSpread * last.count + sample.spread) / (last.count + 1);
          last.count++;
          if (sample.energy > last.peakEnergy) {
            last.peakEnergy = sample.energy;
            last.peakTime = sample.time;
            last.peakX = sample.cx;
            last.peakY = sample.cy;
          }
          continue;
        }
      }

      clusters.push({
        start: sample.time,
        end: sample.time,
        weightedX: sample.cx * sample.energy,
        weightedY: sample.cy * sample.energy,
        totalWeight: sample.energy,
        peakTime: sample.time,
        peakEnergy: sample.energy,
        peakX: sample.cx,
        peakY: sample.cy,
        avgSpread: sample.spread,
        count: 1,
      });
    }

    // Rank clusters by total energy and keep the strongest non-overlapping ones.
    const maxKeyframes = clamp(options.maxKeyframes ?? 6, 1, 20);
    const minDur = clamp(options.minKeyframeDuration ?? 2.0, 0.8, 6.0);

    const ranked = [...clusters]
      .sort((a, b) => b.totalWeight - a.totalWeight)
      .slice(0, maxKeyframes)
      .sort((a, b) => a.start - b.start);

    const keyframes: ZoomKeyframe[] = [];
    const clickMarkers: ClickMarker[] = [];

    for (const c of ranked) {
      const leadIn = 0.25;
      const tailOut = 0.55;
      let start = clamp(c.start - leadIn, startSec, endSec - 0.4);
      let end = clamp(Math.max(c.end + tailOut, start + minDur), start + 0.5, endSec);

      // Keep proposed keyframes cleanly separated so transitions breathe.
      const prev = keyframes[keyframes.length - 1];
      if (prev && start < prev.end + 0.15) {
        if (end <= prev.end + 0.45) {
          continue;
        }
        start = prev.end + 0.15;
        end = clamp(Math.max(end, start + 0.9), start + 0.5, endSec);
      }

      if (end - start < 0.5) continue;

      const targetX = clamp(c.weightedX / c.totalWeight, 0.08, 0.92);
      const targetY = clamp(c.weightedY / c.totalWeight, 0.08, 0.92);
      // Tighter localized activity gets deeper zoom (up to ~2.25x); broader activity gets ~1.6x.
      const scale = Number(clamp(2.25 - c.avgSpread * 0.75, 1.55, 2.3).toFixed(2));

      keyframes.push({
        id: createId('zf'),
        start: Number(start.toFixed(2)),
        end: Number(end.toFixed(2)),
        targetX: Number(targetX.toFixed(3)),
        targetY: Number(targetY.toFixed(3)),
        scale,
        easing: 'spring',
      });

      clickMarkers.push({
        id: createId('clk'),
        time: Number(clamp(c.peakTime, start, end).toFixed(2)),
        x: Number(c.peakX.toFixed(3)),
        y: Number(c.peakY.toFixed(3)),
      });
    }

    return {
      keyframes,
      clickMarkers,
      samplesAnalyzed: sampleTimes.length,
    };
  } finally {
    video.removeAttribute('src');
    video.load();
  }
}
