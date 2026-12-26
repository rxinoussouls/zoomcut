# ZoomCut

Live demo: https://zoomcut.vynx-studio-auth.workers.dev

![ZoomCut Studio](docs/preview.png)

Local browser-based screen recording, spring auto-zoom, and video-locked secret redaction studio. All video decoding, compositing, redaction, and H.264/MP4 encoding happen inside the browser with zero bytes uploaded.

## Features

- **Local Screen Capture & Import**: Record screens via `getDisplayMedia` + `MediaRecorder` with live `[Z]` zoom marker stamping, drag-and-drop local `.mp4`/`.webm`/`.mov` files, or generate the built-in 8-second terminal + `.env` sample clip.
- **Critically-Damped Spring Camera**: Smooth analytical zoom/pan transitions with strict edge clamping so zoomed frames never expose black voids. Supports `spring`, `smoothstep`, `easeOut`, and `linear` curves plus automatic UI-activity hotspot detection (`detectActivityKeyframes`).
- **Video-Space Locked Secret Redaction**: Draw `blur`, `pixelate`, or `solid` redaction masks directly on the canvas (or add quick top-bar / sidebar masks). Masks are stored in normalized source video coordinates `[0..1]`, so they stay locked onto sensitive tokens even as the camera zooms and pans.
- **Dual-Track Timeline**: Independent `ZOOM` and `REDACT` tracks with draggable playhead scrubbing, block movement, edge resizing, and keyboard shortcuts (`Space` play/pause, `Z` add zoom, `R` draw redact mask, `V` select, `Delete` remove selected item).
- **Local WebCodecs MP4 Export**: Frame-accurate Canvas2D compositing encoded locally via `VideoEncoder` (H.264) + `mp4-muxer` at 30/60fps (`720p` or `1080p`), with automatic `MediaRecorder` WebM fallback when WebCodecs H.264 is unavailable.

## Development

```bash
npm install
npm run dev
```

Type-check and production build:

```bash
npx tsc --noEmit
npm run build
```

## Browser Support & Limitations

- **WebCodecs H.264 MP4 export** requires Chromium-based browsers (Chrome, Edge, Brave, Arc) or Safari 16.4+ with H.264 `VideoEncoder` support. Firefox and browsers without H.264 `VideoEncoder` automatically fall back to `MediaRecorder` WebM export.
- **Audio muxing in MP4** depends on browser `AudioEncoder` AAC (`mp4a.40.2`) support. If unavailable, video exports cleanly without an audio track.
- **Screen capture (`getDisplayMedia`)** requires a secure context (`https://` or `http://localhost`).
- **Long 1080p60 clips**: MP4 output is assembled in memory (`ArrayBufferTarget`) before download, so very long high-bitrate recordings are bounded by available browser tab RAM.
