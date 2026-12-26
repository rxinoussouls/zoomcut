import './style.css';
import {
  BACKGROUND_PRESETS,
  createDefaultProjectState,
  createId,
  type AspectRatio,
  type BackgroundPreset,
  type CameraState,
  type EasingMode,
  type ExportFormat,
  type ExportProgress,
  type ExportResolution,
  type ExportResult,
  type ProjectState,
  type RedactMask,
  type RedactStyle,
  type VideoCardRect,
  type ZoomKeyframe,
} from './types';
import {
  canvasPointToVideoPoint,
  clamp,
  getVisibleVideoRect,
  videoPointToCanvasPoint,
} from './spring';
import {
  detectActivityKeyframes,
  importVideoFile,
  startScreenCapture,
  type ScreenCaptureSession,
} from './recorder';
import {
  checkWebCodecsSupport,
  createCompositorScratch,
  exportVideo,
  generateSampleDemoVideo,
  getOutputDimensions,
  renderCompositeFrame,
  type WebCodecsSupportInfo,
} from './compositor';

type ToolMode = 'select' | 'zoom' | 'redact';
type InspectorTab = 'style' | 'item';
type Selection =
  | { type: 'zoom'; id: string }
  | { type: 'redact'; id: string }
  | null;

interface DraftRect {
  startCx: number;
  startCy: number;
  currCx: number;
  currCy: number;
  startVx: number;
  startVy: number;
  currVx: number;
  currVy: number;
}

interface TimelineDrag {
  kind: 'zoom' | 'redact';
  id: string;
  mode: 'move' | 'resize-left' | 'resize-right';
  originClientX: number;
  origStart: number;
  origEnd: number;
}

const ASPECT_OPTIONS: readonly AspectRatio[] = ['16:9', '16:10', '9:16', '1:1'];
const REDACT_STYLES: readonly RedactStyle[] = ['blur', 'pixelate', 'solid'];
const EASING_MODES: readonly EasingMode[] = ['spring', 'smoothstep', 'easeOut', 'linear'];

function formatTimecode(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const hundredths = Math.floor((safe - Math.floor(safe)) * 100);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function presetToCssBackground(preset: BackgroundPreset): string {
  if (preset.type === 'solid' || preset.stops.length === 1) {
    return preset.stops[0] ?? '#0b0d14';
  }
  if (preset.type === 'linear') {
    return `linear-gradient(${preset.angle ?? 135}deg, ${preset.stops.join(', ')})`;
  }
  return `radial-gradient(circle at 20% 20%, ${preset.stops[1] ?? '#181c2e'}, transparent 70%), radial-gradient(circle at 85% 30%, ${preset.stops[2] ?? '#261838'}, transparent 70%), ${preset.stops[0] ?? '#0b0d14'}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

class ZoomCutStudio {
  private state: ProjectState = createDefaultProjectState();
  private tool: ToolMode = 'select';
  private selection: Selection = null;
  private currentTime = 0;
  private isPlaying = false;
  private isScrubbing = false;
  private isAnalyzing = false;

  private lastCard: VideoCardRect = { x: 0, y: 0, w: 1280, h: 720, radius: 12 };
  private lastCamera: CameraState = { scale: 1, panX: 0.5, panY: 0.5, activeKeyframeId: null };
  private draftMask: DraftRect | null = null;
  private tlDrag: TimelineDrag | null = null;

  private captureSession: ScreenCaptureSession | null = null;
  private recordingMarkers = 0;

  private webCodecsInfo: WebCodecsSupportInfo = {
    supported: false,
    codec: null,
    hardwareAccelerated: false,
  };

  private exportFps: 30 | 60 = 30;
  private exportResolution: ExportResolution = '1080p';
  private exportFormat: ExportFormat = 'auto';
  private exportIncludeAudio = true;
  private exportAbort: AbortController | null = null;
  private lastExportResult: ExportResult | null = null;
  private exportStartedAt = 0;
  private isExporting = false;

  private readonly scratch = createCompositorScratch();
  private readonly videoEl: HTMLVideoElement;
  private readonly liveVideoEl: HTMLVideoElement;
  private toastTimer = 0;

  // DOM references
  private root: HTMLElement;
  private fileInput!: HTMLInputElement;
  private canvas!: HTMLCanvasElement;
  private ctx!: CanvasRenderingContext2D;
  private stageEl!: HTMLElement;
  private emptyOverlay!: HTMLElement;
  private toastEl!: HTMLElement;
  private recBanner!: HTMLElement;
  private recTimerEl!: HTMLElement;
  private recMarkerCountEl!: HTMLElement;
  private readoutScaleEl!: HTMLElement;
  private readoutTimeEl!: HTMLElement;
  private readoutCapEl!: HTMLElement;
  private exportTopBtn!: HTMLButtonElement;
  private recordBtn!: HTMLButtonElement;
  private sampleBtn!: HTMLButtonElement;
  private playBtn!: HTMLButtonElement;
  private timecodeCurrEl!: HTMLElement;
  private timecodeDurEl!: HTMLElement;
  private addZoomBtn!: HTMLButtonElement;
  private autoDetectBtn!: HTMLButtonElement;
  private addRedactBtn!: HTMLButtonElement;
  private rulerLane!: HTMLElement;
  private zoomLane!: HTMLElement;
  private redactLane!: HTMLElement;
  private zoomCountEl!: HTMLElement;
  private redactCountEl!: HTMLElement;
  private trackLanes!: HTMLElement;
  private playheadEl!: HTMLElement;
  private styleSection!: HTMLElement;
  private itemSection!: HTMLElement;
  private tabStyleBtn!: HTMLButtonElement;
  private tabItemBtn!: HTMLButtonElement;
  private exportModal!: HTMLElement;
  private exportModalBody!: HTMLElement;
  private exportModalFooter!: HTMLElement;

  constructor(root: HTMLElement) {
    this.root = root;

    this.videoEl = document.createElement('video');
    this.videoEl.playsInline = true;
    this.videoEl.preload = 'auto';
    this.videoEl.crossOrigin = 'anonymous';
    this.videoEl.addEventListener('ended', () => {
      this.isPlaying = false;
      this.currentTime = this.state.duration;
      this.syncPlayButton();
    });
    this.videoEl.addEventListener('play', () => {
      this.isPlaying = true;
      this.syncPlayButton();
    });
    this.videoEl.addEventListener('pause', () => {
      this.isPlaying = false;
      this.syncPlayButton();
    });

    this.liveVideoEl = document.createElement('video');
    this.liveVideoEl.muted = true;
    this.liveVideoEl.playsInline = true;
    this.liveVideoEl.autoplay = true;

    this.mountShell();
    this.bindGlobalEvents();
    this.syncCanvasResolution();
    this.renderInspectorStyle();
    this.renderInspectorItem();
    this.renderTimeline();
    this.syncActionButtons();
    void this.detectCapabilities();

    window.requestAnimationFrame(() => this.animationLoop());
  }

  private mountShell(): void {
    this.root.innerHTML = `
      <div class="studio-shell">
        <header class="topbar">
          <div class="topbar-left">
            <div class="brand">
              <svg class="brand-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <rect x="3" y="4" width="18" height="16" rx="2.5"></rect>
                <circle cx="12" cy="12" r="3.5"></circle>
                <path d="M12 6.5v2M12 15.5v2M6.5 12h2M15.5 12h2"></path>
              </svg>
              <span>ZOOMCUT</span>
            </div>
            <div class="privacy-pill">
              <span class="privacy-dot"></span>
              <span>LOCAL WEBCODECS · 0 BYTES UPLOADED</span>
            </div>
          </div>
          <div class="topbar-actions">
            <button type="button" class="btn btn-record" id="btn-record">
              <span class="rec-dot"></span>
              <span>Record Screen</span>
            </button>
            <button type="button" class="btn" id="btn-import">Import Video</button>
            <button type="button" class="btn" id="btn-sample">Load Sample Clip</button>
            <span class="topbar-divider"></span>
            <button type="button" class="btn btn-primary" id="btn-export-open" disabled>Export MP4</button>
          </div>
        </header>

        <main class="stage" id="stage">
          <div class="stage-toolbar">
            <div class="tool-switcher" role="group" aria-label="Canvas Tool Mode">
              <button type="button" class="tool-btn is-active" data-tool="select">Select</button>
              <button type="button" class="tool-btn" data-tool="zoom">Click to Zoom</button>
              <button type="button" class="tool-btn" data-tool="redact">Draw Redact Mask</button>
            </div>
            <div class="stage-readout">
              <span class="readout-chip">SCALE <strong id="readout-scale">1.00x</strong></span>
              <span class="readout-chip"><strong id="readout-time">00:00.00</strong></span>
              <span class="readout-chip" id="readout-cap">Checking encoder...</span>
            </div>
          </div>

          <div class="recording-banner" id="recording-banner">
            <div class="rec-status">
              <span class="rec-pulse"></span>
              <span>RECORDING</span>
              <strong id="rec-timer">00:00.00</strong>
              <span class="rec-marker-count" id="rec-marker-count">0 zoom markers</span>
            </div>
            <div class="rec-actions">
              <button type="button" class="btn btn-compact" id="btn-rec-marker">[Z] Drop Zoom Marker</button>
              <button type="button" class="btn btn-compact btn-primary" id="btn-rec-stop">Stop &amp; Edit</button>
              <button type="button" class="btn btn-compact btn-ghost" id="btn-rec-cancel">Cancel</button>
            </div>
          </div>

          <div class="canvas-well">
            <canvas class="stage-canvas" id="stage-canvas" data-tool="select"></canvas>
            <div class="stage-empty" id="stage-empty">
              <div class="empty-box">
                <h2 class="empty-title">No Clip Loaded</h2>
                <p class="empty-desc">
                  Record your screen, drop a local video file, or generate the built-in 8s developer clip with locked secret redaction masks.
                </p>
                <div class="empty-actions">
                  <button type="button" class="btn btn-primary" id="empty-btn-sample">Load Sample Clip</button>
                  <button type="button" class="btn btn-record" id="empty-btn-record">
                    <span class="rec-dot"></span>
                    <span>Record Screen</span>
                  </button>
                  <button type="button" class="btn" id="empty-btn-import">Import Video</button>
                </div>
                <p class="empty-hint">Supports MP4, WebM, MOV · 100% browser-local processing</p>
              </div>
            </div>
            <div class="stage-toast" id="stage-toast" role="status" aria-live="polite"></div>
          </div>
        </main>

        <aside class="inspector">
          <div class="inspector-tabs" role="tablist">
            <button type="button" class="inspector-tab is-active" id="tab-style" role="tab">Frame Style</button>
            <button type="button" class="inspector-tab" id="tab-item" role="tab">Selected Item</button>
          </div>
          <div class="inspector-section" id="section-style"></div>
          <div class="inspector-section is-hidden" id="section-item"></div>
          <div class="inspector-section" id="section-quick-masks">
            <div class="section-header">
              <span class="section-title">Quick Masks</span>
              <span class="section-badge">VIDEO LOCKED</span>
            </div>
            <div class="quick-masks-grid">
              <button type="button" class="btn btn-compact" id="btn-quick-topbar">+ Blur Top Bar</button>
              <button type="button" class="btn btn-compact" id="btn-quick-sidebar">+ Blur Sidebar</button>
            </div>
          </div>
        </aside>

        <section class="timeline">
          <div class="transport-bar">
            <div class="transport-left">
              <button type="button" class="btn btn-compact" id="btn-play" disabled>Play [Space]</button>
              <div class="timecode">
                <span id="tc-curr">00:00.00</span><span class="timecode-sep">/</span><span id="tc-dur">00:00.00</span>
              </div>
            </div>
            <div class="transport-right">
              <button type="button" class="btn btn-compact" id="btn-add-zoom" disabled>+ Zoom Here [Z]</button>
              <button type="button" class="btn btn-compact" id="btn-auto-detect" disabled>Auto-Detect Zooms</button>
              <button type="button" class="btn btn-compact" id="btn-add-redact" disabled>+ Redact Mask [R]</button>
            </div>
          </div>

          <div class="timeline-body">
            <div class="track-headers">
              <div class="track-header"><span>TIME</span></div>
              <div class="track-header header-zoom"><span>ZOOM</span><span class="track-count" id="zoom-count">0</span></div>
              <div class="track-header header-redact"><span>REDACT</span><span class="track-count" id="redact-count">0</span></div>
            </div>
            <div class="track-lanes" id="track-lanes">
              <div class="ruler-lane" id="ruler-lane"></div>
              <div class="track-lane" id="zoom-lane"></div>
              <div class="track-lane" id="redact-lane"></div>
              <div class="playhead" id="playhead">
                <div class="playhead-cap" id="playhead-cap"></div>
              </div>
            </div>
          </div>
        </section>
      </div>

      <input type="file" class="hidden-input" id="file-input" accept="video/*,.mp4,.webm,.mov,.m4v,.mkv" />

      <div class="modal-backdrop" id="export-modal" role="dialog" aria-modal="true" aria-label="Export Video">
        <div class="modal-card">
          <div class="modal-header">
            <h3 class="modal-title">Local Video Export</h3>
            <button type="button" class="btn btn-compact btn-ghost" id="btn-export-close">Close</button>
          </div>
          <div class="modal-body" id="export-modal-body"></div>
          <div class="modal-footer" id="export-modal-footer"></div>
        </div>
      </div>
    `;

    this.fileInput = this.q<HTMLInputElement>('#file-input');
    this.canvas = this.q<HTMLCanvasElement>('#stage-canvas');
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable.');
    this.ctx = ctx;

    this.stageEl = this.q('#stage');
    this.emptyOverlay = this.q('#stage-empty');
    this.toastEl = this.q('#stage-toast');
    this.recBanner = this.q('#recording-banner');
    this.recTimerEl = this.q('#rec-timer');
    this.recMarkerCountEl = this.q('#rec-marker-count');
    this.readoutScaleEl = this.q('#readout-scale');
    this.readoutTimeEl = this.q('#readout-time');
    this.readoutCapEl = this.q('#readout-cap');
    this.exportTopBtn = this.q<HTMLButtonElement>('#btn-export-open');
    this.recordBtn = this.q<HTMLButtonElement>('#btn-record');
    this.sampleBtn = this.q<HTMLButtonElement>('#btn-sample');
    this.playBtn = this.q<HTMLButtonElement>('#btn-play');
    this.timecodeCurrEl = this.q('#tc-curr');
    this.timecodeDurEl = this.q('#tc-dur');
    this.addZoomBtn = this.q<HTMLButtonElement>('#btn-add-zoom');
    this.autoDetectBtn = this.q<HTMLButtonElement>('#btn-auto-detect');
    this.addRedactBtn = this.q<HTMLButtonElement>('#btn-add-redact');
    this.rulerLane = this.q('#ruler-lane');
    this.zoomLane = this.q('#zoom-lane');
    this.redactLane = this.q('#redact-lane');
    this.zoomCountEl = this.q('#zoom-count');
    this.redactCountEl = this.q('#redact-count');
    this.trackLanes = this.q('#track-lanes');
    this.playheadEl = this.q('#playhead');
    this.styleSection = this.q('#section-style');
    this.itemSection = this.q('#section-item');
    this.tabStyleBtn = this.q<HTMLButtonElement>('#tab-style');
    this.tabItemBtn = this.q<HTMLButtonElement>('#tab-item');
    this.exportModal = this.q('#export-modal');
    this.exportModalBody = this.q('#export-modal-body');
    this.exportModalFooter = this.q('#export-modal-footer');
  }

  private q<T extends HTMLElement = HTMLElement>(selector: string): T {
    const el = this.root.querySelector<T>(selector);
    if (!el) throw new Error(`Missing required DOM node: ${selector}`);
    return el;
  }

  private bindGlobalEvents(): void {
    // Top bar & empty state actions
    this.recordBtn.addEventListener('click', () => void this.handleStartRecording());
    this.q('#empty-btn-record').addEventListener('click', () => void this.handleStartRecording());

    const openFilePicker = () => this.fileInput.click();
    this.q('#btn-import').addEventListener('click', openFilePicker);
    this.q('#empty-btn-import').addEventListener('click', openFilePicker);
    this.fileInput.addEventListener('change', () => {
      const file = this.fileInput.files?.[0];
      this.fileInput.value = '';
      if (file) void this.handleImportFile(file);
    });

    this.sampleBtn.addEventListener('click', () => void this.handleLoadSample());
    this.q('#empty-btn-sample').addEventListener('click', () => void this.handleLoadSample());
    this.exportTopBtn.addEventListener('click', () => this.openExportModal());

    // Recording banner controls
    this.q('#btn-rec-marker').addEventListener('click', () => {
      if (!this.captureSession) return;
      this.captureSession.dropZoomMarker(0.5, 0.5, 2.0);
    });
    this.q('#btn-rec-stop').addEventListener('click', () => void this.handleStopRecording());
    this.q('#btn-rec-cancel').addEventListener('click', () => this.handleCancelRecording());

    // Tool switcher
    this.root.querySelectorAll<HTMLButtonElement>('.tool-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.tool as ToolMode | undefined;
        if (mode) this.setTool(mode);
      });
    });

    // Inspector tabs
    this.tabStyleBtn.addEventListener('click', () => this.setInspectorTab('style'));
    this.tabItemBtn.addEventListener('click', () => this.setInspectorTab('item'));

    // Quick masks
    this.q('#btn-quick-topbar').addEventListener('click', () => {
      this.addQuickMask(0, 0, 1, 0.075, 'TOP BAR');
    });
    this.q('#btn-quick-sidebar').addEventListener('click', () => {
      this.addQuickMask(0, 0, 0.2, 1, 'SIDEBAR');
    });

    // Transport bar
    this.playBtn.addEventListener('click', () => this.togglePlay());
    this.addZoomBtn.addEventListener('click', () => this.addZoomKeyframeAtPlayhead(0.5, 0.5));
    this.autoDetectBtn.addEventListener('click', () => void this.handleAutoDetect());
    this.addRedactBtn.addEventListener('click', () => {
      this.setTool('redact');
      this.showToast('Drag directly on the video canvas to draw a locked redaction mask');
    });

    // Canvas pointer interaction
    this.canvas.addEventListener('pointerdown', (ev) => this.handleCanvasPointerDown(ev));
    window.addEventListener('pointermove', (ev) => this.handleWindowPointerMove(ev));
    window.addEventListener('pointerup', (ev) => this.handleWindowPointerUp(ev));

    // Timeline scrubbing (ruler, playhead cap, or empty track lane space)
    const startScrub = (ev: PointerEvent) => {
      if (!this.state.videoUrl || this.state.duration <= 0) return;
      ev.preventDefault();
      this.isScrubbing = true;
      if (this.isPlaying) this.videoEl.pause();
      this.scrubToClientX(ev.clientX);
    };
    this.rulerLane.addEventListener('pointerdown', startScrub);
    this.q('#playhead-cap').addEventListener('pointerdown', startScrub);
    this.zoomLane.addEventListener('pointerdown', startScrub);
    this.redactLane.addEventListener('pointerdown', startScrub);

    // Drag & drop local video file onto stage
    this.stageEl.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      this.stageEl.classList.add('drag-over');
    });
    this.stageEl.addEventListener('dragleave', (ev) => {
      if (ev.target === this.stageEl) {
        this.stageEl.classList.remove('drag-over');
      }
    });
    this.stageEl.addEventListener('drop', (ev) => {
      ev.preventDefault();
      this.stageEl.classList.remove('drag-over');
      const file = ev.dataTransfer?.files?.[0];
      if (file) void this.handleImportFile(file);
    });

    // Export modal close
    this.q('#btn-export-close').addEventListener('click', () => this.closeExportModal());
    this.exportModal.addEventListener('click', (ev) => {
      if (ev.target === this.exportModal && !this.isExporting) {
        this.closeExportModal();
      }
    });

    // Keyboard shortcuts
    window.addEventListener('keydown', (ev) => this.handleKeyDown(ev));
  }

  private async detectCapabilities(): Promise<void> {
    this.webCodecsInfo = await checkWebCodecsSupport(1920, 1080, 30);
    if (this.webCodecsInfo.supported) {
      this.readoutCapEl.textContent = this.webCodecsInfo.hardwareAccelerated
        ? 'WebCodecs H.264 (HW)'
        : 'WebCodecs H.264';
      this.readoutCapEl.classList.add('cap-webcodecs');
      this.exportTopBtn.textContent = 'Export MP4';
    } else {
      this.readoutCapEl.textContent = 'MediaRecorder WebM';
      this.readoutCapEl.classList.add('cap-webm');
      this.exportTopBtn.textContent = 'Export WebM';
    }
  }

  private setTool(mode: ToolMode): void {
    this.tool = mode;
    this.draftMask = null;
    this.canvas.dataset.tool = mode;
    this.root.querySelectorAll<HTMLButtonElement>('.tool-btn').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.tool === mode);
    });
  }

  private setInspectorTab(tab: InspectorTab): void {
    this.tabStyleBtn.classList.toggle('is-active', tab === 'style');
    this.tabItemBtn.classList.toggle('is-active', tab === 'item');
    this.styleSection.classList.toggle('is-hidden', tab !== 'style');
    this.itemSection.classList.toggle('is-hidden', tab !== 'item');
  }

  private selectItem(sel: Selection): void {
    this.selection = sel;
    if (sel) {
      this.setInspectorTab('item');
    }
    this.renderInspectorItem();
    this.renderTimeline();
  }

  private showToast(message: string, isError = false): void {
    window.clearTimeout(this.toastTimer);
    this.toastEl.textContent = message;
    this.toastEl.classList.toggle('is-error', isError);
    this.toastEl.classList.add('is-visible');
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('is-visible');
    }, 3200);
  }

  private syncCanvasResolution(): void {
    const dims = getOutputDimensions(this.state.style.aspect, '720p');
    if (this.canvas.width !== dims.width || this.canvas.height !== dims.height) {
      this.canvas.width = dims.width;
      this.canvas.height = dims.height;
    }
  }

  private syncActionButtons(): void {
    const hasVideo = Boolean(this.state.videoUrl && this.state.duration > 0);
    const recording = Boolean(this.captureSession);
    this.exportTopBtn.disabled = !hasVideo || recording;
    this.playBtn.disabled = !hasVideo || recording;
    this.addZoomBtn.disabled = !hasVideo || recording;
    this.autoDetectBtn.disabled = !hasVideo || recording || this.isAnalyzing;
    this.addRedactBtn.disabled = !hasVideo || recording;
    this.recordBtn.disabled = recording;
    this.sampleBtn.disabled = recording;
    this.emptyOverlay.classList.toggle('is-hidden', hasVideo || recording);
  }

  private syncPlayButton(): void {
    this.playBtn.textContent = this.isPlaying ? 'Pause [Space]' : 'Play [Space]';
  }

  private loadProjectClip(params: {
    url: string;
    name: string;
    duration: number;
    width: number;
    height: number;
    keyframes?: ZoomKeyframe[];
    redactions?: RedactMask[];
    clickMarkers?: ProjectState['clickMarkers'];
  }): void {
    const prevUrl = this.state.videoUrl;
    if (prevUrl && prevUrl.startsWith('blob:') && prevUrl !== params.url) {
      URL.revokeObjectURL(prevUrl);
    }

    this.videoEl.pause();
    this.isPlaying = false;
    this.currentTime = 0;
    this.selection = null;
    this.draftMask = null;

    this.state = {
      ...this.state,
      videoUrl: params.url,
      videoName: params.name,
      duration: Math.max(0.1, params.duration),
      videoWidth: params.width || 1280,
      videoHeight: params.height || 720,
      trimStart: 0,
      trimEnd: Math.max(0.1, params.duration),
      keyframes: params.keyframes ? [...params.keyframes] : [],
      redactions: params.redactions ? [...params.redactions] : [],
      clickMarkers: params.clickMarkers ? [...params.clickMarkers] : [],
    };

    this.videoEl.src = params.url;
    this.videoEl.currentTime = 0;
    this.videoEl.load();

    this.timecodeDurEl.textContent = formatTimecode(this.state.duration);
    this.timecodeCurrEl.textContent = formatTimecode(0);
    this.syncPlayButton();
    this.syncActionButtons();
    this.renderInspectorItem();
    this.renderTimeline();
  }

  private async handleLoadSample(): Promise<void> {
    if (this.captureSession) return;
    const origText = this.sampleBtn.textContent;
    this.sampleBtn.disabled = true;
    this.sampleBtn.textContent = 'Generating...';
    try {
      const sample = await generateSampleDemoVideo();
      this.loadProjectClip({
        url: sample.url,
        name: sample.name,
        duration: sample.duration,
        width: sample.width,
        height: sample.height,
        keyframes: sample.keyframes,
        redactions: sample.redactions,
        clickMarkers: sample.clickMarkers,
      });
      this.showToast('Sample clip loaded with 2 zoom keyframes & 2 locked secret masks');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.showToast(`Sample generation failed: ${msg}`, true);
    } finally {
      this.sampleBtn.textContent = origText ?? 'Load Sample Clip';
      this.syncActionButtons();
    }
  }

  private async handleImportFile(file: File): Promise<void> {
    if (this.captureSession) return;
    try {
      const imported = await importVideoFile(file);
      this.loadProjectClip({
        url: imported.url,
        name: imported.name,
        duration: imported.duration,
        width: imported.width,
        height: imported.height,
      });
      this.showToast(`Loaded ${imported.name} (${imported.width}x${imported.height})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.showToast(msg, true);
    }
  }

  private async handleStartRecording(): Promise<void> {
    if (this.captureSession) return;
    this.videoEl.pause();
    this.recordingMarkers = 0;
    this.recMarkerCountEl.textContent = '0 zoom markers';
    this.recTimerEl.textContent = '00:00.00';

    try {
      const session = await startScreenCapture({
        frameRate: 60,
        hotkey: 'z',
        onElapsed: (sec) => {
          this.recTimerEl.textContent = formatTimecode(sec);
        },
        onMarkerDropped: () => {
          this.recordingMarkers += 1;
          this.recMarkerCountEl.textContent = `${this.recordingMarkers} zoom ${this.recordingMarkers === 1 ? 'marker' : 'markers'}`;
          this.showToast(`Zoom marker #${this.recordingMarkers} stamped`);
        },
        onStopped: (result) => {
          this.finishRecordingUI();
          this.loadProjectClip({
            url: result.url,
            name: result.name,
            duration: result.duration,
            width: result.width,
            height: result.height,
            keyframes: result.keyframes,
            clickMarkers: result.clickMarkers,
          });
          this.showToast(
            `Recording ready (${result.duration.toFixed(1)}s, ${result.keyframes.length} zoom markers)`
          );
        },
        onError: (err) => {
          this.finishRecordingUI();
          this.showToast(err.message, true);
        },
      });

      this.captureSession = session;
      this.liveVideoEl.srcObject = session.stream;
      void this.liveVideoEl.play().catch(() => undefined);
      this.recBanner.classList.add('is-visible');
      this.syncActionButtons();
    } catch (err) {
      this.finishRecordingUI();
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('denied') && !msg.toLowerCase().includes('cancel')) {
        this.showToast(msg, true);
      }
    }
  }

  private async handleStopRecording(): Promise<void> {
    if (!this.captureSession) return;
    try {
      await this.captureSession.stop();
    } catch (err) {
      this.finishRecordingUI();
      const msg = err instanceof Error ? err.message : String(err);
      this.showToast(msg, true);
    }
  }

  private handleCancelRecording(): void {
    if (!this.captureSession) return;
    this.captureSession.cancel();
    this.finishRecordingUI();
    this.showToast('Screen recording cancelled');
  }

  private finishRecordingUI(): void {
    this.captureSession = null;
    this.liveVideoEl.pause();
    this.liveVideoEl.srcObject = null;
    this.recBanner.classList.remove('is-visible');
    this.syncActionButtons();
  }

  private async handleAutoDetect(): Promise<void> {
    if (!this.state.videoUrl || this.isAnalyzing) return;
    this.isAnalyzing = true;
    this.autoDetectBtn.disabled = true;
    this.autoDetectBtn.textContent = 'Analyzing 0%...';
    try {
      const result = await detectActivityKeyframes(
        this.state.videoUrl,
        {
          trimStart: this.state.trimStart,
          trimEnd: this.state.trimEnd,
        },
        (p) => {
          this.autoDetectBtn.textContent = `Analyzing ${Math.round(p * 100)}%...`;
        }
      );

      if (result.keyframes.length === 0) {
        this.showToast('No localized UI activity hotspots detected');
      } else {
        this.state.keyframes = result.keyframes;
        this.state.clickMarkers = result.clickMarkers;
        this.selectItem({ type: 'zoom', id: result.keyframes[0].id });
        this.showToast(`Detected ${result.keyframes.length} auto-zoom keyframes`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.showToast(`Auto-detect failed: ${msg}`, true);
    } finally {
      this.isAnalyzing = false;
      this.autoDetectBtn.textContent = 'Auto-Detect Zooms';
      this.syncActionButtons();
      this.renderTimeline();
    }
  }

  private togglePlay(): void {
    if (!this.state.videoUrl || this.state.duration <= 0) return;
    if (this.isPlaying) {
      this.videoEl.pause();
      return;
    }
    if (this.currentTime >= this.state.duration - 0.05) {
      this.seekTo(0);
    }
    void this.videoEl.play().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.showToast(`Playback blocked: ${msg}`, true);
    });
  }

  private seekTo(time: number): void {
    if (!this.state.videoUrl || this.state.duration <= 0) return;
    const clamped = clamp(time, 0, this.state.duration);
    this.currentTime = clamped;
    try {
      this.videoEl.currentTime = clamped;
    } catch {
      // Video may still be buffering metadata
    }
    this.updatePlayheadVisuals();
  }

  private scrubToClientX(clientX: number): void {
    const rect = this.trackLanes.getBoundingClientRect();
    const ratio = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    this.seekTo(ratio * this.state.duration);
  }

  private addZoomKeyframeAtPlayhead(targetX: number, targetY: number): void {
    if (!this.state.videoUrl || this.state.duration <= 0) return;
    const dur = this.state.duration;
    const start = clamp(Number(this.currentTime.toFixed(2)), 0, Math.max(0, dur - 0.35));
    const end = clamp(Number((start + Math.min(2.4, dur * 0.35)).toFixed(2)), start + 0.35, dur);

    const kf: ZoomKeyframe = {
      id: createId('zf'),
      start,
      end,
      targetX: Number(clamp(targetX, 0.02, 0.98).toFixed(3)),
      targetY: Number(clamp(targetY, 0.02, 0.98).toFixed(3)),
      scale: 2.0,
      easing: 'spring',
    };

    this.state.keyframes.push(kf);
    this.state.keyframes.sort((a, b) => a.start - b.start);
    this.state.clickMarkers.push({
      id: createId('clk'),
      time: start,
      x: kf.targetX,
      y: kf.targetY,
      color: '#38bdf8',
    });

    this.selectItem({ type: 'zoom', id: kf.id });
    this.showToast(`Zoom keyframe added at ${formatTimecode(start)}`);
  }

  private addQuickMask(x: number, y: number, w: number, h: number, label: string): void {
    if (!this.state.videoUrl || this.state.duration <= 0) {
      this.showToast('Load or record a clip before adding masks', true);
      return;
    }
    const mask: RedactMask = {
      id: createId('rd'),
      start: 0,
      end: Number(this.state.duration.toFixed(2)),
      x,
      y,
      w,
      h,
      style: 'blur',
      label,
    };
    this.state.redactions.push(mask);
    this.selectItem({ type: 'redact', id: mask.id });
    this.showToast(`Added ${label} redaction mask`);
  }

  private getCanvasCoords(ev: PointerEvent): { cx: number; cy: number } {
    const rect = this.canvas.getBoundingClientRect();
    return {
      cx: ((ev.clientX - rect.left) / Math.max(1, rect.width)) * this.canvas.width,
      cy: ((ev.clientY - rect.top) / Math.max(1, rect.height)) * this.canvas.height,
    };
  }

  private handleCanvasPointerDown(ev: PointerEvent): void {
    if (ev.button !== 0 || !this.state.videoUrl || this.captureSession) return;
    const { cx, cy } = this.getCanvasCoords(ev);
    const pt = canvasPointToVideoPoint(cx, cy, this.lastCard, this.lastCamera);

    if (this.tool === 'zoom') {
      // If a zoom keyframe is selected and currently active at playhead, update its target.
      if (this.selection?.type === 'zoom') {
        const selectedKf = this.state.keyframes.find((k) => k.id === this.selection?.id);
        if (selectedKf && this.currentTime >= selectedKf.start && this.currentTime <= selectedKf.end) {
          selectedKf.targetX = Number(pt.x.toFixed(3));
          selectedKf.targetY = Number(pt.y.toFixed(3));
          this.renderInspectorItem();
          this.showToast(
            `Updated zoom target (${Math.round(pt.x * 100)}%, ${Math.round(pt.y * 100)}%)`
          );
          return;
        }
      }
      this.addZoomKeyframeAtPlayhead(pt.x, pt.y);
      return;
    }

    if (this.tool === 'redact') {
      const clampedCx = clamp(cx, this.lastCard.x, this.lastCard.x + this.lastCard.w);
      const clampedCy = clamp(cy, this.lastCard.y, this.lastCard.y + this.lastCard.h);
      const clampedPt = canvasPointToVideoPoint(
        clampedCx,
        clampedCy,
        this.lastCard,
        this.lastCamera
      );
      this.draftMask = {
        startCx: clampedCx,
        startCy: clampedCy,
        currCx: clampedCx,
        currCy: clampedCy,
        startVx: clampedPt.x,
        startVy: clampedPt.y,
        currVx: clampedPt.x,
        currVy: clampedPt.y,
      };
      return;
    }

    // Select mode: hit-test active redaction masks in video space
    for (let i = this.state.redactions.length - 1; i >= 0; i--) {
      const m = this.state.redactions[i];
      if (
        this.currentTime >= m.start &&
        this.currentTime <= m.end &&
        pt.x >= m.x &&
        pt.x <= m.x + m.w &&
        pt.y >= m.y &&
        pt.y <= m.y + m.h
      ) {
        this.selectItem({ type: 'redact', id: m.id });
        return;
      }
    }

    // Hit-test active zoom keyframe at playhead
    const activeKf = this.state.keyframes.find(
      (k) => this.currentTime >= k.start && this.currentTime <= k.end
    );
    if (activeKf) {
      this.selectItem({ type: 'zoom', id: activeKf.id });
    }
  }

  private handleWindowPointerMove(ev: PointerEvent): void {
    if (this.isScrubbing) {
      this.scrubToClientX(ev.clientX);
      return;
    }

    if (this.draftMask) {
      const { cx, cy } = this.getCanvasCoords(ev);
      const clampedCx = clamp(cx, this.lastCard.x, this.lastCard.x + this.lastCard.w);
      const clampedCy = clamp(cy, this.lastCard.y, this.lastCard.y + this.lastCard.h);
      const clampedPt = canvasPointToVideoPoint(
        clampedCx,
        clampedCy,
        this.lastCard,
        this.lastCamera
      );
      this.draftMask.currCx = clampedCx;
      this.draftMask.currCy = clampedCy;
      this.draftMask.currVx = clampedPt.x;
      this.draftMask.currVy = clampedPt.y;
      return;
    }

    if (this.tlDrag && this.state.duration > 0) {
      const rect = this.trackLanes.getBoundingClientRect();
      const deltaSec = ((ev.clientX - this.tlDrag.originClientX) / Math.max(1, rect.width)) * this.state.duration;
      const minLen = 0.25;
      const dur = this.state.duration;

      const list = this.tlDrag.kind === 'zoom' ? this.state.keyframes : this.state.redactions;
      const item = list.find((it) => it.id === this.tlDrag?.id);
      if (!item) return;

      if (this.tlDrag.mode === 'move') {
        const span = this.tlDrag.origEnd - this.tlDrag.origStart;
        const newStart = clamp(this.tlDrag.origStart + deltaSec, 0, Math.max(0, dur - span));
        item.start = Number(newStart.toFixed(2));
        item.end = Number((newStart + span).toFixed(2));
      } else if (this.tlDrag.mode === 'resize-left') {
        item.start = Number(clamp(this.tlDrag.origStart + deltaSec, 0, item.end - minLen).toFixed(2));
      } else {
        item.end = Number(clamp(this.tlDrag.origEnd + deltaSec, item.start + minLen, dur).toFixed(2));
      }

      this.renderTimeline();
      if (this.selection?.id === item.id) {
        this.renderInspectorItem();
      }
    }
  }

  private handleWindowPointerUp(_ev: PointerEvent): void {
    if (this.isScrubbing) {
      this.isScrubbing = false;
    }

    if (this.tlDrag) {
      if (this.tlDrag.kind === 'zoom') {
        this.state.keyframes.sort((a, b) => a.start - b.start);
      }
      this.tlDrag = null;
      this.renderTimeline();
    }

    if (this.draftMask) {
      const draft = this.draftMask;
      this.draftMask = null;
      const dxPx = Math.abs(draft.currCx - draft.startCx);
      const dyPx = Math.abs(draft.currCy - draft.startCy);
      if (dxPx >= 8 && dyPx >= 8) {
        const x = Number(Math.min(draft.startVx, draft.currVx).toFixed(4));
        const y = Number(Math.min(draft.startVy, draft.currVy).toFixed(4));
        const w = Number(Math.max(0.015, Math.abs(draft.currVx - draft.startVx)).toFixed(4));
        const h = Number(Math.max(0.015, Math.abs(draft.currVy - draft.startVy)).toFixed(4));

        const mask: RedactMask = {
          id: createId('rd'),
          start: 0,
          end: Number(this.state.duration.toFixed(2)),
          x,
          y,
          w: Math.min(w, 1 - x),
          h: Math.min(h, 1 - y),
          style: 'blur',
          label: `SECRET ${this.state.redactions.length + 1}`,
        };
        this.state.redactions.push(mask);
        this.selectItem({ type: 'redact', id: mask.id });
        this.showToast('Locked redaction mask created in video coordinates');
      }
    }
  }

  private handleKeyDown(ev: KeyboardEvent): void {
    if (this.exportModal.classList.contains('is-open')) {
      if (ev.key === 'Escape' && !this.isExporting) {
        this.closeExportModal();
      }
      return;
    }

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

    if (this.captureSession) {
      // Recorder handles 'z' hotkey while recording
      return;
    }

    if (ev.code === 'Space') {
      ev.preventDefault();
      this.togglePlay();
      return;
    }

    const key = ev.key.toLowerCase();
    if (key === 'v') {
      this.setTool('select');
    } else if (key === 'z' && !ev.ctrlKey && !ev.metaKey) {
      ev.preventDefault();
      if (this.state.videoUrl) {
        this.addZoomKeyframeAtPlayhead(0.5, 0.5);
      }
    } else if (key === 'r' && !ev.ctrlKey && !ev.metaKey) {
      ev.preventDefault();
      this.setTool('redact');
    } else if ((ev.key === 'Delete' || ev.key === 'Backspace') && this.selection) {
      ev.preventDefault();
      this.deleteSelectedItem();
    } else if (ev.key === 'ArrowLeft' && this.state.videoUrl) {
      ev.preventDefault();
      this.seekTo(this.currentTime - (ev.shiftKey ? 0.5 : 0.1));
    } else if (ev.key === 'ArrowRight' && this.state.videoUrl) {
      ev.preventDefault();
      this.seekTo(this.currentTime + (ev.shiftKey ? 0.5 : 0.1));
    }
  }

  private deleteSelectedItem(): void {
    if (!this.selection) return;
    if (this.selection.type === 'zoom') {
      this.state.keyframes = this.state.keyframes.filter((k) => k.id !== this.selection?.id);
    } else {
      this.state.redactions = this.state.redactions.filter((m) => m.id !== this.selection?.id);
    }
    this.selection = null;
    this.renderInspectorItem();
    this.renderTimeline();
  }

  /* ---------------- Inspector Rendering ---------------- */

  private renderInspectorStyle(): void {
    const s = this.state.style;
    const swatchesHtml = BACKGROUND_PRESETS.map(
      (p) => `
        <button
          type="button"
          class="swatch-btn ${s.background === p.id ? 'is-active' : ''}"
          data-bg="${p.id}"
          title="${escapeHtml(p.name)}"
          style="background: ${presetToCssBackground(p)};"
        ></button>
      `
    ).join('');

    const aspectHtml = ASPECT_OPTIONS.map(
      (a) => `
        <button type="button" class="seg-btn ${s.aspect === a ? 'is-active' : ''}" data-aspect="${a}">${a}</button>
      `
    ).join('');

    this.styleSection.innerHTML = `
      <div class="section-header">
        <span class="section-title">Background</span>
        <span class="section-badge">${escapeHtml(s.background)}</span>
      </div>
      <div class="swatch-grid">${swatchesHtml}</div>

      <div class="section-header">
        <span class="section-title">Aspect Ratio</span>
      </div>
      <div class="seg-group cols-4">${aspectHtml}</div>

      <div class="control-row">
        <div class="control-label">
          <span>Padding</span>
          <span class="control-val" id="val-padding">${Math.round(s.padding * 100)}%</span>
        </div>
        <input class="range-input" id="ctrl-padding" type="range" min="0" max="0.22" step="0.01" value="${s.padding}" />
      </div>

      <div class="control-row">
        <div class="control-label">
          <span>Corner Radius</span>
          <span class="control-val" id="val-radius">${s.radius}px</span>
        </div>
        <input class="range-input" id="ctrl-radius" type="range" min="0" max="40" step="1" value="${s.radius}" />
      </div>

      <div class="control-row">
        <div class="control-label">
          <span>Drop Shadow</span>
          <span class="control-val" id="val-shadow">${Math.round(s.shadow * 100)}%</span>
        </div>
        <input class="range-input" id="ctrl-shadow" type="range" min="0" max="1" step="0.02" value="${s.shadow}" />
      </div>

      <div class="control-row">
        <div class="control-label">
          <span>Spring Stiffness</span>
          <span class="control-val" id="val-stiffness">${this.state.cameraStiffness}</span>
        </div>
        <input class="range-input" id="ctrl-stiffness" type="range" min="40" max="420" step="10" value="${this.state.cameraStiffness}" />
      </div>
    `;

    this.styleSection.querySelectorAll<HTMLButtonElement>('.swatch-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const bg = btn.dataset.bg;
        if (!bg) return;
        this.state.style.background = bg;
        this.renderInspectorStyle();
      });
    });

    this.styleSection.querySelectorAll<HTMLButtonElement>('[data-aspect]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const aspect = btn.dataset.aspect as AspectRatio | undefined;
        if (!aspect) return;
        this.state.style.aspect = aspect;
        this.syncCanvasResolution();
        this.renderInspectorStyle();
      });
    });

    const padInput = this.styleSection.querySelector<HTMLInputElement>('#ctrl-padding');
    const padVal = this.styleSection.querySelector<HTMLElement>('#val-padding');
    padInput?.addEventListener('input', () => {
      const v = Number(padInput.value);
      this.state.style.padding = v;
      if (padVal) padVal.textContent = `${Math.round(v * 100)}%`;
    });

    const radInput = this.styleSection.querySelector<HTMLInputElement>('#ctrl-radius');
    const radVal = this.styleSection.querySelector<HTMLElement>('#val-radius');
    radInput?.addEventListener('input', () => {
      const v = Number(radInput.value);
      this.state.style.radius = v;
      if (radVal) radVal.textContent = `${v}px`;
    });

    const shdInput = this.styleSection.querySelector<HTMLInputElement>('#ctrl-shadow');
    const shdVal = this.styleSection.querySelector<HTMLElement>('#val-shadow');
    shdInput?.addEventListener('input', () => {
      const v = Number(shdInput.value);
      this.state.style.shadow = v;
      if (shdVal) shdVal.textContent = `${Math.round(v * 100)}%`;
    });

    const stifInput = this.styleSection.querySelector<HTMLInputElement>('#ctrl-stiffness');
    const stifVal = this.styleSection.querySelector<HTMLElement>('#val-stiffness');
    stifInput?.addEventListener('input', () => {
      const v = Number(stifInput.value);
      this.state.cameraStiffness = v;
      if (stifVal) stifVal.textContent = String(v);
    });
  }

  private renderInspectorItem(): void {
    if (!this.selection) {
      this.itemSection.innerHTML = `
        <div class="section-header">
          <span class="section-title">Selected Item</span>
          <span class="section-badge">NONE</span>
        </div>
        <div class="selection-empty">
          Click a Zoom keyframe or Redact mask on the timeline or canvas to inspect and edit its timing, target, or mask style.
        </div>
      `;
      return;
    }

    if (this.selection.type === 'zoom') {
      const kf = this.state.keyframes.find((k) => k.id === this.selection?.id);
      if (!kf) {
        this.selection = null;
        this.renderInspectorItem();
        return;
      }

      const easingOpts = EASING_MODES.map(
        (m) => `<option value="${m}" ${kf.easing === m ? 'selected' : ''}>${m}</option>`
      ).join('');

      this.itemSection.innerHTML = `
        <div class="section-header">
          <span class="section-title">Zoom Keyframe</span>
          <span class="section-badge badge-zoom">${kf.scale.toFixed(2)}x</span>
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Scale</span>
            <span class="control-val" id="val-kf-scale">${kf.scale.toFixed(2)}x</span>
          </div>
          <input class="range-input" id="ctrl-kf-scale" type="range" min="1.15" max="3.5" step="0.05" value="${kf.scale}" />
        </div>

        <div class="field-grid-2">
          <div>
            <div class="control-label"><span>Start (s)</span></div>
            <input class="text-input" id="ctrl-kf-start" type="number" min="0" max="${this.state.duration.toFixed(2)}" step="0.05" value="${kf.start.toFixed(2)}" />
          </div>
          <div>
            <div class="control-label"><span>End (s)</span></div>
            <input class="text-input" id="ctrl-kf-end" type="number" min="0.1" max="${this.state.duration.toFixed(2)}" step="0.05" value="${kf.end.toFixed(2)}" />
          </div>
        </div>

        <div class="control-row">
          <div class="control-label"><span>Easing Curve</span></div>
          <select class="select-input" id="ctrl-kf-easing">${easingOpts}</select>
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Focus X / Y</span>
            <span class="control-val">${Math.round(kf.targetX * 100)}% , ${Math.round(kf.targetY * 100)}%</span>
          </div>
        </div>

        <div class="inspector-actions">
          <button type="button" class="btn btn-compact" id="btn-kf-seek">Jump to Start</button>
          <button type="button" class="btn btn-compact btn-danger" id="btn-kf-delete">Delete</button>
        </div>
      `;

      const scaleInput = this.itemSection.querySelector<HTMLInputElement>('#ctrl-kf-scale');
      const scaleVal = this.itemSection.querySelector<HTMLElement>('#val-kf-scale');
      scaleInput?.addEventListener('input', () => {
        kf.scale = Number(scaleInput.value);
        if (scaleVal) scaleVal.textContent = `${kf.scale.toFixed(2)}x`;
        this.renderTimeline();
      });

      const startInput = this.itemSection.querySelector<HTMLInputElement>('#ctrl-kf-start');
      startInput?.addEventListener('change', () => {
        const v = Number(startInput.value);
        if (Number.isFinite(v)) {
          kf.start = Number(clamp(v, 0, kf.end - 0.2).toFixed(2));
          this.state.keyframes.sort((a, b) => a.start - b.start);
          this.renderInspectorItem();
          this.renderTimeline();
        }
      });

      const endInput = this.itemSection.querySelector<HTMLInputElement>('#ctrl-kf-end');
      endInput?.addEventListener('change', () => {
        const v = Number(endInput.value);
        if (Number.isFinite(v)) {
          kf.end = Number(clamp(v, kf.start + 0.2, this.state.duration).toFixed(2));
          this.renderInspectorItem();
          this.renderTimeline();
        }
      });

      const easingSelect = this.itemSection.querySelector<HTMLSelectElement>('#ctrl-kf-easing');
      easingSelect?.addEventListener('change', () => {
        kf.easing = easingSelect.value as EasingMode;
      });

      this.itemSection.querySelector('#btn-kf-seek')?.addEventListener('click', () => {
        this.seekTo(kf.start + Math.min(0.35, (kf.end - kf.start) * 0.3));
      });
      this.itemSection.querySelector('#btn-kf-delete')?.addEventListener('click', () => {
        this.deleteSelectedItem();
      });
      return;
    }

    // Selected RedactMask
    const mask = this.state.redactions.find((m) => m.id === this.selection?.id);
    if (!mask) {
      this.selection = null;
      this.renderInspectorItem();
      return;
    }

    const styleBtns = REDACT_STYLES.map(
      (st) => `
        <button
          type="button"
          class="seg-btn ${mask.style === st ? 'is-active-redact' : ''}"
          data-mask-style="${st}"
        >${st.toUpperCase()}</button>
      `
    ).join('');

    this.itemSection.innerHTML = `
      <div class="section-header">
        <span class="section-title">Redact Mask</span>
        <span class="section-badge badge-redact">${mask.style.toUpperCase()}</span>
      </div>

      <div class="control-row">
        <div class="control-label"><span>Mask Style</span></div>
        <div class="seg-group cols-3">${styleBtns}</div>
      </div>

      <div class="control-row">
        <div class="control-label"><span>Label</span></div>
        <input class="text-input" id="ctrl-mask-label" type="text" maxlength="28" value="${escapeHtml(mask.label)}" placeholder="Optional badge text" />
      </div>

      <div class="field-grid-2">
        <div>
          <div class="control-label"><span>Start (s)</span></div>
          <input class="text-input" id="ctrl-mask-start" type="number" min="0" max="${this.state.duration.toFixed(2)}" step="0.05" value="${mask.start.toFixed(2)}" />
        </div>
        <div>
          <div class="control-label"><span>End (s)</span></div>
          <input class="text-input" id="ctrl-mask-end" type="number" min="0.1" max="${this.state.duration.toFixed(2)}" step="0.05" value="${mask.end.toFixed(2)}" />
        </div>
      </div>

      <div class="control-row">
        <div class="control-label">
          <span>Video Region</span>
          <span class="control-val">${Math.round(mask.w * 100)}% x ${Math.round(mask.h * 100)}%</span>
        </div>
      </div>

      <div class="inspector-actions">
        <button type="button" class="btn btn-compact" id="btn-mask-full">Full Clip</button>
        <button type="button" class="btn btn-compact btn-danger" id="btn-mask-delete">Delete</button>
      </div>
    `;

    this.itemSection.querySelectorAll<HTMLButtonElement>('[data-mask-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const st = btn.dataset.maskStyle as RedactStyle | undefined;
        if (!st) return;
        mask.style = st;
        this.renderInspectorItem();
        this.renderTimeline();
      });
    });

    const labelInput = this.itemSection.querySelector<HTMLInputElement>('#ctrl-mask-label');
    labelInput?.addEventListener('input', () => {
      mask.label = labelInput.value;
      this.renderTimeline();
    });

    const startInput = this.itemSection.querySelector<HTMLInputElement>('#ctrl-mask-start');
    startInput?.addEventListener('change', () => {
      const v = Number(startInput.value);
      if (Number.isFinite(v)) {
        mask.start = Number(clamp(v, 0, mask.end - 0.1).toFixed(2));
        this.renderInspectorItem();
        this.renderTimeline();
      }
    });

    const endInput = this.itemSection.querySelector<HTMLInputElement>('#ctrl-mask-end');
    endInput?.addEventListener('change', () => {
      const v = Number(endInput.value);
      if (Number.isFinite(v)) {
        mask.end = Number(clamp(v, mask.start + 0.1, this.state.duration).toFixed(2));
        this.renderInspectorItem();
        this.renderTimeline();
      }
    });

    this.itemSection.querySelector('#btn-mask-full')?.addEventListener('click', () => {
      mask.start = 0;
      mask.end = Number(this.state.duration.toFixed(2));
      this.renderInspectorItem();
      this.renderTimeline();
    });

    this.itemSection.querySelector('#btn-mask-delete')?.addEventListener('click', () => {
      this.deleteSelectedItem();
    });
  }

  /* ---------------- Timeline Rendering ---------------- */

  private renderTimeline(): void {
    const dur = this.state.duration;
    this.zoomCountEl.textContent = String(this.state.keyframes.length);
    this.redactCountEl.textContent = String(this.state.redactions.length);

    // Ruler ticks + click marker dots
    if (dur <= 0) {
      this.rulerLane.innerHTML = '';
      this.zoomLane.innerHTML = '<span class="track-empty-label">No zoom keyframes</span>';
      this.redactLane.innerHTML = '<span class="track-empty-label">No redaction masks</span>';
      this.updatePlayheadVisuals();
      return;
    }

    const step = dur <= 10 ? 1 : dur <= 30 ? 2 : dur <= 90 ? 5 : 10;
    const ticks: string[] = [];
    for (let t = 0; t <= dur + 0.001; t += step) {
      const pct = clamp((t / dur) * 100, 0, 100);
      ticks.push(`<div class="ruler-tick" style="left:${pct.toFixed(2)}%">${t.toFixed(0)}s</div>`);
    }
    for (const clk of this.state.clickMarkers) {
      const pct = clamp((clk.time / dur) * 100, 0, 100);
      ticks.push(`<div class="click-dot" style="left:${pct.toFixed(2)}%" title="Click at ${clk.time.toFixed(2)}s"></div>`);
    }
    this.rulerLane.innerHTML = ticks.join('');

    // Zoom track
    if (this.state.keyframes.length === 0) {
      this.zoomLane.innerHTML = '<span class="track-empty-label">Click + Zoom Here [Z] or use Click to Zoom on stage</span>';
    } else {
      this.zoomLane.innerHTML = this.state.keyframes
        .map((kf) => {
          const left = clamp((kf.start / dur) * 100, 0, 100);
          const width = clamp(((kf.end - kf.start) / dur) * 100, 1.2, 100 - left);
          const selected = this.selection?.type === 'zoom' && this.selection.id === kf.id;
          return `
            <div
              class="tl-block tl-block-zoom ${selected ? 'is-selected' : ''}"
              data-kind="zoom"
              data-id="${kf.id}"
              style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%;"
              title="Zoom ${kf.scale.toFixed(2)}x (${kf.start.toFixed(2)}s - ${kf.end.toFixed(2)}s)"
            >
              <span class="tl-handle tl-handle-left" data-edge="left"></span>
              <span class="tl-block-label">${kf.scale.toFixed(2)}x · ${kf.easing}</span>
              <span class="tl-handle tl-handle-right" data-edge="right"></span>
            </div>
          `;
        })
        .join('');
    }

    // Redact track (sub-row stack when multiple masks overlap in time)
    if (this.state.redactions.length === 0) {
      this.redactLane.innerHTML = '<span class="track-empty-label">Select Draw Redact Mask [R] and drag over sensitive regions</span>';
    } else {
      const rowEnds: number[] = [];
      const assignedRows = this.state.redactions.map((m) => {
        let rowIdx = rowEnds.findIndex((endT) => endT <= m.start + 0.01);
        if (rowIdx === -1) {
          rowIdx = rowEnds.length;
          rowEnds.push(m.end);
        } else {
          rowEnds[rowIdx] = m.end;
        }
        return rowIdx;
      });
      const totalRows = Math.max(1, rowEnds.length);
      this.redactLane.innerHTML = this.state.redactions
        .map((m, idx) => {
          const left = clamp((m.start / dur) * 100, 0, 100);
          const width = clamp(((m.end - m.start) / dur) * 100, 1.2, 100 - left);
          const selected = this.selection?.type === 'redact' && this.selection.id === m.id;
          const label = m.label.trim() || 'MASK';
          const row = assignedRows[idx];
          const topPct = (row / totalRows) * 100;
          const heightPct = 100 / totalRows;
          return `
            <div
              class="tl-block tl-block-redact style-${m.style} ${selected ? 'is-selected' : ''}"
              data-kind="redact"
              data-id="${m.id}"
              style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%;top:calc(${topPct.toFixed(2)}% + 2px);height:calc(${heightPct.toFixed(2)}% - 4px);bottom:auto;"
              title="${escapeHtml(label)} [${m.style}] (${m.start.toFixed(2)}s - ${m.end.toFixed(2)}s)"
            >
              <span class="tl-handle tl-handle-left" data-edge="left"></span>
              <span class="tl-block-label">${escapeHtml(label)} · ${m.style.toUpperCase()}</span>
              <span class="tl-handle tl-handle-right" data-edge="right"></span>
            </div>
          `;
        })
        .join('');
    }

    // Bind block interactions
    this.trackLanes.querySelectorAll<HTMLElement>('.tl-block').forEach((el) => {
      el.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
        const kind = el.dataset.kind as 'zoom' | 'redact' | undefined;
        const id = el.dataset.id;
        if (!kind || !id) return;

        this.selectItem({ type: kind, id });
        const list = kind === 'zoom' ? this.state.keyframes : this.state.redactions;
        const item = list.find((it) => it.id === id);
        if (!item) return;

        const targetEl = ev.target as HTMLElement;
        const edge = targetEl.dataset.edge;
        const mode: TimelineDrag['mode'] =
          edge === 'left' ? 'resize-left' : edge === 'right' ? 'resize-right' : 'move';

        this.tlDrag = {
          kind,
          id,
          mode,
          originClientX: ev.clientX,
          origStart: item.start,
          origEnd: item.end,
        };
      });
    });

    this.updatePlayheadVisuals();
  }

  private updatePlayheadVisuals(): void {
    const dur = this.state.duration;
    const pct = dur > 0 ? clamp((this.currentTime / dur) * 100, 0, 100) : 0;
    this.playheadEl.style.left = `${pct.toFixed(3)}%`;
    const formatted = formatTimecode(this.currentTime);
    this.timecodeCurrEl.textContent = formatted;
    this.readoutTimeEl.textContent = formatted;
  }

  /* ---------------- Live 60fps Compositor Loop ---------------- */

  private animationLoop(): void {
    this.renderStageFrame();
    window.requestAnimationFrame(() => this.animationLoop());
  }

  private renderStageFrame(): void {
    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;

    if (this.captureSession && this.liveVideoEl.readyState >= 2) {
      const liveState: ProjectState = {
        ...this.state,
        keyframes: [],
        redactions: [],
        clickMarkers: [],
      };
      const res = renderCompositeFrame(ctx, this.liveVideoEl, liveState, 0, this.scratch);
      this.lastCard = res.card;
      this.lastCamera = res.camera;
      this.readoutScaleEl.textContent = '1.00x';
      return;
    }

    if (!this.state.videoUrl || this.videoEl.readyState < 2) {
      ctx.fillStyle = '#08090c';
      ctx.fillRect(0, 0, w, h);
      return;
    }

    if (this.isPlaying && !this.isScrubbing) {
      this.currentTime = clamp(this.videoEl.currentTime, 0, this.state.duration);
      this.updatePlayheadVisuals();
    }

    const { card, camera } = renderCompositeFrame(
      ctx,
      this.videoEl,
      this.state,
      this.currentTime,
      this.scratch
    );
    this.lastCard = card;
    this.lastCamera = camera;
    this.readoutScaleEl.textContent = `${camera.scale.toFixed(2)}x`;

    this.drawPreviewOverlays(ctx, card, camera);
  }

  private drawPreviewOverlays(
    ctx: CanvasRenderingContext2D,
    card: VideoCardRect,
    camera: CameraState
  ): void {
    const view = getVisibleVideoRect(camera);

    // Selected RedactMask highlight box
    if (this.selection?.type === 'redact') {
      const m = this.state.redactions.find((r) => r.id === this.selection?.id);
      if (m && this.currentTime >= m.start && this.currentTime <= m.end) {
        const rx = card.x + ((m.x - view.x) / view.w) * card.w;
        const ry = card.y + ((m.y - view.y) / view.h) * card.h;
        const rw = (m.w / view.w) * card.w;
        const rh = (m.h / view.h) * card.h;
        ctx.save();
        ctx.strokeStyle = '#fb7185';
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.restore();
      }
    }

    // Selected ZoomKeyframe focus reticle
    if (this.selection?.type === 'zoom') {
      const kf = this.state.keyframes.find((k) => k.id === this.selection?.id);
      if (kf && this.currentTime >= kf.start && this.currentTime <= kf.end) {
        const pt = videoPointToCanvasPoint(kf.targetX, kf.targetY, card, camera);
        if (
          pt.x >= card.x &&
          pt.x <= card.x + card.w &&
          pt.y >= card.y &&
          pt.y <= card.y + card.h
        ) {
          ctx.save();
          ctx.strokeStyle = '#38bdf8';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 14, 0, Math.PI * 2);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(pt.x - 20, pt.y);
          ctx.lineTo(pt.x - 8, pt.y);
          ctx.moveTo(pt.x + 8, pt.y);
          ctx.lineTo(pt.x + 20, pt.y);
          ctx.moveTo(pt.x, pt.y - 20);
          ctx.lineTo(pt.x, pt.y - 8);
          ctx.moveTo(pt.x, pt.y + 8);
          ctx.lineTo(pt.x, pt.y + 20);
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    // Live dashed box while drawing a new RedactMask
    if (this.draftMask) {
      const x = Math.min(this.draftMask.startCx, this.draftMask.currCx);
      const y = Math.min(this.draftMask.startCy, this.draftMask.currCy);
      const rw = Math.abs(this.draftMask.currCx - this.draftMask.startCx);
      const rh = Math.abs(this.draftMask.currCy - this.draftMask.startCy);

      ctx.save();
      ctx.fillStyle = 'rgba(225, 29, 72, 0.2)';
      ctx.fillRect(x, y, rw, rh);
      ctx.strokeStyle = '#fb7185';
      ctx.lineWidth = 2;
      ctx.setLineDash([7, 4]);
      ctx.strokeRect(x, y, rw, rh);
      ctx.restore();
    }
  }

  /* ---------------- Export Modal ---------------- */

  private openExportModal(): void {
    if (!this.state.videoUrl) return;
    if (this.isPlaying) this.videoEl.pause();
    this.exportModal.classList.add('is-open');
    this.renderExportModalIdle();
  }

  private closeExportModal(): void {
    if (this.isExporting) {
      this.exportAbort?.abort();
      return;
    }
    this.exportModal.classList.remove('is-open');
  }

  private renderExportModalIdle(errorMsg?: string): void {
    const dims = getOutputDimensions(this.state.style.aspect, this.exportResolution);
    const encoderLabel =
      this.exportFormat === 'webm' || !this.webCodecsInfo.supported
        ? 'MediaRecorder WebM'
        : 'WebCodecs H.264 MP4';

    this.exportModalBody.innerHTML = `
      <div class="export-summary-grid">
        <div class="stat-cell">
          <div class="stat-label">Output</div>
          <div class="stat-value">${dims.width}x${dims.height}</div>
        </div>
        <div class="stat-cell">
          <div class="stat-label">Duration</div>
          <div class="stat-value">${this.state.duration.toFixed(1)}s</div>
        </div>
        <div class="stat-cell">
          <div class="stat-label">Pipeline</div>
          <div class="stat-value">${this.exportFormat === 'webm' || !this.webCodecsInfo.supported ? 'WebM' : 'MP4'}</div>
        </div>
      </div>

      <div class="control-row">
        <div class="control-label"><span>Frame Rate</span></div>
        <div class="seg-group cols-3" style="grid-template-columns: 1fr 1fr;">
          <button type="button" class="seg-btn ${this.exportFps === 30 ? 'is-active' : ''}" data-exp-fps="30">30 FPS</button>
          <button type="button" class="seg-btn ${this.exportFps === 60 ? 'is-active' : ''}" data-exp-fps="60">60 FPS</button>
        </div>
      </div>

      <div class="control-row">
        <div class="control-label"><span>Resolution</span></div>
        <div class="seg-group cols-3" style="grid-template-columns: 1fr 1fr;">
          <button type="button" class="seg-btn ${this.exportResolution === '720p' ? 'is-active' : ''}" data-exp-res="720p">720p</button>
          <button type="button" class="seg-btn ${this.exportResolution === '1080p' ? 'is-active' : ''}" data-exp-res="1080p">1080p</button>
        </div>
      </div>

      <div class="control-row">
        <div class="control-label">
          <span>Container Format</span>
          <span class="control-val">${encoderLabel}</span>
        </div>
        <div class="seg-group cols-3">
          <button type="button" class="seg-btn ${this.exportFormat === 'auto' ? 'is-active' : ''}" data-exp-fmt="auto">AUTO</button>
          <button type="button" class="seg-btn ${this.exportFormat === 'mp4' ? 'is-active' : ''}" data-exp-fmt="mp4">MP4</button>
          <button type="button" class="seg-btn ${this.exportFormat === 'webm' ? 'is-active' : ''}" data-exp-fmt="webm">WEBM</button>
        </div>
      </div>

      <label class="checkbox-row">
        <input type="checkbox" id="exp-audio" ${this.exportIncludeAudio ? 'checked' : ''} />
        <span>Include source audio track (if present)</span>
      </label>

      ${errorMsg ? `<div class="export-error-banner">${escapeHtml(errorMsg)}</div>` : ''}
    `;

    this.exportModalFooter.innerHTML = `
      <button type="button" class="btn" id="exp-btn-cancel">Cancel</button>
      <button type="button" class="btn btn-primary" id="exp-btn-start">Start Local Export</button>
    `;

    this.exportModalBody.querySelectorAll<HTMLButtonElement>('[data-exp-fps]').forEach((b) => {
      b.addEventListener('click', () => {
        this.exportFps = Number(b.dataset.expFps) === 60 ? 60 : 30;
        this.renderExportModalIdle();
      });
    });

    this.exportModalBody.querySelectorAll<HTMLButtonElement>('[data-exp-res]').forEach((b) => {
      b.addEventListener('click', () => {
        this.exportResolution = b.dataset.expRes === '720p' ? '720p' : '1080p';
        this.renderExportModalIdle();
      });
    });

    this.exportModalBody.querySelectorAll<HTMLButtonElement>('[data-exp-fmt]').forEach((b) => {
      b.addEventListener('click', () => {
        const fmt = b.dataset.expFmt as ExportFormat | undefined;
        if (fmt) {
          this.exportFormat = fmt;
          this.renderExportModalIdle();
        }
      });
    });

    const audioChk = this.exportModalBody.querySelector<HTMLInputElement>('#exp-audio');
    audioChk?.addEventListener('change', () => {
      this.exportIncludeAudio = audioChk.checked;
    });

    this.exportModalFooter.querySelector('#exp-btn-cancel')?.addEventListener('click', () => {
      this.closeExportModal();
    });
    this.exportModalFooter.querySelector('#exp-btn-start')?.addEventListener('click', () => {
      void this.runLocalExport();
    });
  }

  private async runLocalExport(): Promise<void> {
    if (this.isExporting || !this.state.videoUrl) return;
    this.isExporting = true;
    this.exportAbort = new AbortController();
    this.exportStartedAt = performance.now();

    if (this.lastExportResult?.url) {
      URL.revokeObjectURL(this.lastExportResult.url);
      this.lastExportResult = null;
    }

    this.exportModalBody.innerHTML = `
      <div class="progress-box">
        <div class="progress-meta">
          <span class="progress-phase" id="exp-phase">PREPARING</span>
          <span id="exp-pct">0%</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill" id="exp-fill"></div>
        </div>
        <div class="progress-detail">
          <span id="exp-frames">Frame 0 / 0</span>
          <span id="exp-eta">ETA --</span>
        </div>
      </div>
      <div class="control-label" style="margin-top:10px;">
        <span id="exp-msg">Initializing local encoder...</span>
        <span class="control-val">${this.exportResolution} · ${this.exportFps}fps</span>
      </div>
    `;

    this.exportModalFooter.innerHTML = `
      <button type="button" class="btn btn-danger" id="exp-btn-abort">Abort Export</button>
    `;
    this.exportModalFooter.querySelector('#exp-btn-abort')?.addEventListener('click', () => {
      this.exportAbort?.abort();
    });

    const phaseEl = this.exportModalBody.querySelector<HTMLElement>('#exp-phase');
    const pctEl = this.exportModalBody.querySelector<HTMLElement>('#exp-pct');
    const fillEl = this.exportModalBody.querySelector<HTMLElement>('#exp-fill');
    const framesEl = this.exportModalBody.querySelector<HTMLElement>('#exp-frames');
    const etaEl = this.exportModalBody.querySelector<HTMLElement>('#exp-eta');
    const msgEl = this.exportModalBody.querySelector<HTMLElement>('#exp-msg');

    const updateProgress = (p: ExportProgress) => {
      const pct = Math.round(clamp(p.progress, 0, 1) * 100);
      if (phaseEl) phaseEl.textContent = p.phase.toUpperCase();
      if (pctEl) pctEl.textContent = `${pct}%`;
      if (fillEl) fillEl.style.width = `${pct}%`;
      if (framesEl) framesEl.textContent = `Frame ${p.currentFrame} / ${p.totalFrames}`;
      if (etaEl) etaEl.textContent = p.etaSeconds !== null ? `ETA ${p.etaSeconds}s` : 'ETA --';
      if (msgEl && p.message) msgEl.textContent = p.message;
    };

    try {
      const result = await exportVideo(this.videoEl, this.state, updateProgress, {
        fps: this.exportFps,
        resolution: this.exportResolution,
        format: this.exportFormat,
        includeAudio: this.exportIncludeAudio,
        signal: this.exportAbort.signal,
      });

      const elapsedSec = ((performance.now() - this.exportStartedAt) / 1000).toFixed(2);
      this.lastExportResult = result;
      this.isExporting = false;
      this.exportAbort = null;

      this.exportModalBody.innerHTML = `
        <div class="export-summary-grid">
          <div class="stat-cell">
            <div class="stat-label">File Size</div>
            <div class="stat-value">${formatBytes(result.sizeBytes)}</div>
          </div>
          <div class="stat-cell">
            <div class="stat-label">Elapsed</div>
            <div class="stat-value">${elapsedSec}s</div>
          </div>
          <div class="stat-cell">
            <div class="stat-label">Format</div>
            <div class="stat-value">${result.extension.toUpperCase()}</div>
          </div>
        </div>
        <div class="export-done-banner">
          <div class="export-done-title">EXPORT READY — ${escapeHtml(result.filename)}</div>
          <div class="export-done-meta">
            ${result.width}x${result.height} · ${result.duration.toFixed(1)}s · ${result.encoder}
          </div>
        </div>
      `;

      this.exportModalFooter.innerHTML = `
        <button type="button" class="btn" id="exp-btn-again">Export Again</button>
        <button type="button" class="btn btn-primary" id="exp-btn-download">Download .${result.extension}</button>
      `;

      const triggerDownload = () => {
        const a = document.createElement('a');
        a.href = result.url;
        a.download = result.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      };

      this.exportModalFooter.querySelector('#exp-btn-again')?.addEventListener('click', () => {
        this.renderExportModalIdle();
      });
      this.exportModalFooter.querySelector('#exp-btn-download')?.addEventListener('click', triggerDownload);
      triggerDownload();
    } catch (err) {
      this.isExporting = false;
      this.exportAbort = null;
      const isAbort = err instanceof DOMException && err.name === 'AbortError';
      const msg = isAbort
        ? 'Export cancelled.'
        : err instanceof Error
          ? err.message
          : String(err);
      this.renderExportModalIdle(msg);
    }
  }
}

const appRoot = document.getElementById('app');
if (appRoot) {
  new ZoomCutStudio(appRoot);
}
