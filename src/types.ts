export type EasingMode = 'spring' | 'smoothstep' | 'easeOut' | 'linear';

export type RedactStyle = 'blur' | 'pixelate' | 'solid';

export type AspectRatio = '16:9' | '16:10' | '9:16' | '1:1';

export type ExportResolution = '720p' | '1080p';

export type ExportFormat = 'auto' | 'mp4' | 'webm';

export interface ZoomKeyframe {
  id: string;
  start: number;
  end: number;
  /** Normalized horizontal focus target in video space [0..1]. */
  targetX: number;
  /** Normalized vertical focus target in video space [0..1]. */
  targetY: number;
  /** Zoom magnification factor (>= 1.0, typically 1.25..3.5). */
  scale: number;
  easing: EasingMode;
}

export interface RedactMask {
  id: string;
  start: number;
  end: number;
  /** Normalized top-left X in video space [0..1]. */
  x: number;
  /** Normalized top-left Y in video space [0..1]. */
  y: number;
  /** Normalized width in video space [0..1]. */
  w: number;
  /** Normalized height in video space [0..1]. */
  h: number;
  style: RedactStyle;
  label: string;
}

export interface CanvasStyle {
  /** Preset ID (see BACKGROUND_PRESETS) or CSS hex/rgb color. */
  background: string;
  /** Outer padding ratio relative to min canvas dimension [0..0.24]. */
  padding: number;
  /** Rounded card corner radius in px (scaled proportionally to output size). */
  radius: number;
  /** Drop shadow strength [0..1]. */
  shadow: number;
  aspect: AspectRatio;
  /** Render crisp 1px translucent inset frame border around the video card. */
  insetBorder: boolean;
}

export interface ClickMarker {
  id: string;
  time: number;
  /** Normalized X in video space [0..1]. */
  x: number;
  /** Normalized Y in video space [0..1]. */
  y: number;
  color?: string;
}

export interface ProjectState {
  videoUrl: string | null;
  videoName: string;
  duration: number;
  videoWidth: number;
  videoHeight: number;
  trimStart: number;
  trimEnd: number;
  /** Critically-damped spring stiffness (higher = snappier transitions). */
  cameraStiffness: number;
  keyframes: ZoomKeyframe[];
  redactions: RedactMask[];
  clickMarkers: ClickMarker[];
  style: CanvasStyle;
}

export interface CameraState {
  scale: number;
  /** Clamped viewport center X in normalized video coordinates [0..1]. */
  panX: number;
  /** Clamped viewport center Y in normalized video coordinates [0..1]. */
  panY: number;
  activeKeyframeId: string | null;
}

export interface VideoCardRect {
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
}

export interface ExportProgress {
  phase: 'preparing' | 'encoding' | 'muxing' | 'done' | 'error';
  /** Normalized progress [0..1]. */
  progress: number;
  currentFrame: number;
  totalFrames: number;
  etaSeconds: number | null;
  encoder: 'webcodecs-mp4' | 'mediarecorder-webm';
  message?: string;
}

export interface ExportOptions {
  fps?: 30 | 60;
  resolution?: ExportResolution;
  format?: ExportFormat;
  videoBitrate?: number;
  includeAudio?: boolean;
  filename?: string;
  signal?: AbortSignal;
}

export interface ExportResult {
  blob: Blob;
  url: string;
  filename: string;
  mimeType: string;
  extension: 'mp4' | 'webm';
  encoder: 'webcodecs-mp4' | 'mediarecorder-webm';
  duration: number;
  width: number;
  height: number;
  sizeBytes: number;
}

export interface BackgroundPreset {
  id: string;
  name: string;
  type: 'linear' | 'mesh' | 'solid';
  stops: string[];
  angle?: number;
}

export const BACKGROUND_PRESETS: readonly BackgroundPreset[] = [
  {
    id: 'obsidian-mesh',
    name: 'Obsidian Mesh',
    type: 'mesh',
    stops: ['#0b0d14', '#181c2e', '#261838', '#0d1b2a'],
  },
  {
    id: 'aurora-indigo',
    name: 'Aurora Indigo',
    type: 'linear',
    angle: 135,
    stops: ['#0f172a', '#312e81', '#6d28d9', '#0ea5e9'],
  },
  {
    id: 'sunset-ember',
    name: 'Sunset Ember',
    type: 'linear',
    angle: 135,
    stops: ['#1a0b1e', '#881337', '#ea580c', '#f59e0b'],
  },
  {
    id: 'emerald-noir',
    name: 'Emerald Noir',
    type: 'mesh',
    stops: ['#071312', '#064e3b', '#0f766e', '#0c1821'],
  },
  {
    id: 'carbon-slate',
    name: 'Carbon Slate',
    type: 'linear',
    angle: 160,
    stops: ['#111318', '#1e222b', '#0b0d12'],
  },
  {
    id: 'studio-ivory',
    name: 'Studio Ivory',
    type: 'linear',
    angle: 135,
    stops: ['#f8fafc', '#e2e8f0', '#cbd5e1'],
  },
  {
    id: 'pure-black',
    name: 'Pure Black',
    type: 'solid',
    stops: ['#050608'],
  },
];

export const ASPECT_DIMENSIONS: Record<
  AspectRatio,
  Record<ExportResolution, { width: number; height: number }>
> = {
  '16:9': {
    '720p': { width: 1280, height: 720 },
    '1080p': { width: 1920, height: 1080 },
  },
  '16:10': {
    '720p': { width: 1280, height: 800 },
    '1080p': { width: 1920, height: 1200 },
  },
  '9:16': {
    '720p': { width: 720, height: 1280 },
    '1080p': { width: 1080, height: 1920 },
  },
  '1:1': {
    '720p': { width: 720, height: 720 },
    '1080p': { width: 1080, height: 1080 },
  },
};

export function createId(prefix = 'id'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

export function createDefaultCanvasStyle(): CanvasStyle {
  return {
    background: 'obsidian-mesh',
    padding: 0.08,
    radius: 16,
    shadow: 0.72,
    aspect: '16:9',
    insetBorder: true,
  };
}

export function createDefaultProjectState(): ProjectState {
  return {
    videoUrl: null,
    videoName: '',
    duration: 0,
    videoWidth: 1280,
    videoHeight: 720,
    trimStart: 0,
    trimEnd: 0,
    cameraStiffness: 160,
    keyframes: [],
    redactions: [],
    clickMarkers: [],
    style: createDefaultCanvasStyle(),
  };
}
