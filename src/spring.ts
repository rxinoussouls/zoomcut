import type { CameraState, EasingMode, VideoCardRect, ZoomKeyframe } from './types';

export interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface TargetEvent {
  time: number;
  scale: number;
  panX: number;
  panY: number;
  easing: EasingMode;
  keyframeId: string | null;
}

interface SpringAxis {
  pos: number;
  vel: number;
}

export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * Clamps normalized viewport center (panX, panY) strictly inside valid [0..1]
 * bounds for a given zoom scale so zoomed views never reveal black void edges.
 */
export function clampCameraPan(
  panX: number,
  panY: number,
  scale: number
): { panX: number; panY: number } {
  const safeScale = Math.max(1, scale);
  const halfSpan = 0.5 / safeScale;
  return {
    panX: clamp(panX, halfSpan, 1 - halfSpan),
    panY: clamp(panY, halfSpan, 1 - halfSpan),
  };
}

/**
 * Exact analytical solution to a critically damped spring:
 *   x'' + 2*omega*x' + omega^2*(x - target) = 0
 */
function advanceCriticallyDamped(
  axis: SpringAxis,
  target: number,
  omega: number,
  dt: number
): SpringAxis {
  if (dt <= 0) return axis;
  const x0 = axis.pos - target;
  const v0 = axis.vel;
  if (Math.abs(x0) < 1e-6 && Math.abs(v0) < 1e-6) {
    return { pos: target, vel: 0 };
  }
  const expTerm = Math.exp(-omega * dt);
  const c2 = v0 + omega * x0;
  const pos = target + (x0 + c2 * dt) * expTerm;
  const vel = (v0 - omega * c2 * dt) * expTerm;
  return { pos, vel };
}

function evaluateEasing(u: number, mode: Exclude<EasingMode, 'spring'>): {
  value: number;
  derivative: number;
} {
  const t = clamp(u, 0, 1);
  if (mode === 'linear') {
    return { value: t, derivative: t < 1 ? 1 : 0 };
  }
  if (mode === 'easeOut') {
    const inv = 1 - t;
    return {
      value: 1 - inv * inv * inv,
      derivative: 3 * inv * inv,
    };
  }
  // smoothstep: 3t^2 - 2t^3
  return {
    value: t * t * (3 - 2 * t),
    derivative: 6 * t * (1 - t),
  };
}

function buildTargetTimeline(
  keyframes: readonly ZoomKeyframe[],
  rampDuration: number
): TargetEvent[] {
  const valid = keyframes
    .filter((kf) => Number.isFinite(kf.start) && Number.isFinite(kf.end) && kf.end > kf.start)
    .map((kf) => ({
      ...kf,
      scale: clamp(kf.scale, 1, 5),
      targetX: clamp(kf.targetX, 0, 1),
      targetY: clamp(kf.targetY, 0, 1),
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (valid.length === 0) return [];

  // Build effective intervals where solo keyframes begin their zoom-out ramp
  // slightly before `end` so the camera settles back to 1.0x cleanly at `end`.
  const effectiveIntervals = valid.map((kf, idx) => {
    const hasSuccessor = valid.some(
      (other, otherIdx) =>
        otherIdx !== idx &&
        other.start <= kf.end + 0.04 &&
        other.end > kf.end + 0.01
    );
    const dur = kf.end - kf.start;
    const releaseTime = hasSuccessor
      ? kf.end
      : Math.max(kf.start + dur * 0.52, kf.end - rampDuration);
    return {
      kf,
      start: kf.start,
      release: Math.max(kf.start + 0.01, releaseTime),
    };
  });

  // Collect all unique boundary timestamps.
  const boundariesSet = new Set<number>();
  for (const item of effectiveIntervals) {
    boundariesSet.add(item.start);
    boundariesSet.add(item.release);
  }
  const boundaries = Array.from(boundariesSet).sort((a, b) => a - b);

  const events: TargetEvent[] = [];
  let lastEasing: EasingMode = 'spring';

  for (const t of boundaries) {
    // Active interval at t + epsilon: latest-starting interval wins overlaps.
    const probe = t + 1e-6;
    let active: (typeof effectiveIntervals)[number] | null = null;
    for (const item of effectiveIntervals) {
      if (item.start <= probe && probe < item.release) {
        if (!active || item.start >= active.start) {
          active = item;
        }
      }
    }

    if (active) {
      const clampedTarget = clampCameraPan(
        active.kf.targetX,
        active.kf.targetY,
        active.kf.scale
      );
      lastEasing = active.kf.easing;
      const prev = events[events.length - 1];
      if (
        !prev ||
        prev.keyframeId !== active.kf.id ||
        Math.abs(prev.scale - active.kf.scale) > 1e-4 ||
        Math.abs(prev.panX - clampedTarget.panX) > 1e-4 ||
        Math.abs(prev.panY - clampedTarget.panY) > 1e-4
      ) {
        events.push({
          time: t,
          scale: active.kf.scale,
          panX: clampedTarget.panX,
          panY: clampedTarget.panY,
          easing: active.kf.easing,
          keyframeId: active.kf.id,
        });
      }
    } else {
      const prev = events[events.length - 1];
      if (!prev || prev.keyframeId !== null || prev.scale !== 1) {
        events.push({
          time: t,
          scale: 1,
          panX: 0.5,
          panY: 0.5,
          easing: lastEasing,
          keyframeId: null,
        });
      }
    }
  }

  return events;
}

/**
 * Evaluates the virtual camera at an arbitrary timestamp `time` (seconds)
 * using an exact analytical critically-damped spring (or smoothstep/easeOut/linear)
 * across overlapping and sequential ZoomKeyframes.
 */
export function evaluateCamera(
  time: number,
  keyframes: readonly ZoomKeyframe[],
  stiffness = 160
): CameraState {
  if (!Number.isFinite(time) || keyframes.length === 0) {
    return { scale: 1, panX: 0.5, panY: 0.5, activeKeyframeId: null };
  }

  const safeStiffness = clamp(stiffness, 25, 600);
  const omega = Math.sqrt(safeStiffness);
  // 98.5% settling window for critically-damped spring (~4.2 / omega)
  const rampDuration = clamp(4.2 / omega, 0.16, 0.85);

  const events = buildTargetTimeline(keyframes, rampDuration);
  if (events.length === 0 || time <= events[0].time) {
    return { scale: 1, panX: 0.5, panY: 0.5, activeKeyframeId: null };
  }

  let scaleAxis: SpringAxis = { pos: 1, vel: 0 };
  let panXAxis: SpringAxis = { pos: 0.5, vel: 0 };
  let panYAxis: SpringAxis = { pos: 0.5, vel: 0 };
  let activeKeyframeId: string | null = null;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.time >= time) break;

    const nextTime = i + 1 < events.length ? Math.min(time, events[i + 1].time) : time;
    const dt = nextTime - ev.time;
    if (dt <= 0) continue;

    activeKeyframeId = ev.keyframeId;

    if (ev.easing === 'spring') {
      scaleAxis = advanceCriticallyDamped(scaleAxis, ev.scale, omega, dt);
      panXAxis = advanceCriticallyDamped(panXAxis, ev.panX, omega, dt);
      panYAxis = advanceCriticallyDamped(panYAxis, ev.panY, omega, dt);
    } else {
      const startScale = scaleAxis.pos;
      const startX = panXAxis.pos;
      const startY = panYAxis.pos;
      const u = clamp(dt / rampDuration, 0, 1);
      const { value, derivative } = evaluateEasing(u, ev.easing);
      const invDur = 1 / rampDuration;
      scaleAxis = {
        pos: startScale + (ev.scale - startScale) * value,
        vel: (ev.scale - startScale) * derivative * invDur,
      };
      panXAxis = {
        pos: startX + (ev.panX - startX) * value,
        vel: (ev.panX - startX) * derivative * invDur,
      };
      panYAxis = {
        pos: startY + (ev.panY - startY) * value,
        vel: (ev.panY - startY) * derivative * invDur,
      };
    }
  }

  const finalScale = Math.abs(scaleAxis.pos - 1) < 1e-4 ? 1 : Math.max(1, scaleAxis.pos);
  const clamped = clampCameraPan(panXAxis.pos, panYAxis.pos, finalScale);

  // Determine the true visual active keyframe at `time` (including ramp-out tail).
  let visualKeyframeId = activeKeyframeId;
  if (!visualKeyframeId) {
    for (let i = keyframes.length - 1; i >= 0; i--) {
      const kf = keyframes[i];
      if (time >= kf.start && time <= kf.end) {
        visualKeyframeId = kf.id;
        break;
      }
    }
  }

  return {
    scale: finalScale,
    panX: clamped.panX,
    panY: clamped.panY,
    activeKeyframeId: visualKeyframeId,
  };
}

/**
 * Returns the normalized [0..1] visible sub-rectangle of the source video
 * for the given camera state. Guaranteed to stay inside [0, 1] x [0, 1].
 */
export function getVisibleVideoRect(camera: CameraState): NormalizedRect {
  const safeScale = Math.max(1, camera.scale);
  const w = 1 / safeScale;
  const h = 1 / safeScale;
  const clamped = clampCameraPan(camera.panX, camera.panY, safeScale);
  return {
    x: clamp(clamped.panX - w * 0.5, 0, 1 - w),
    y: clamp(clamped.panY - h * 0.5, 0, 1 - h),
    w,
    h,
  };
}

/**
 * Maps a normalized point in source video space [0..1] to pixel coordinates
 * on the composite canvas (respecting card rect and active camera zoom/pan).
 */
export function videoPointToCanvasPoint(
  vx: number,
  vy: number,
  card: VideoCardRect,
  camera: CameraState
): { x: number; y: number } {
  const view = getVisibleVideoRect(camera);
  return {
    x: card.x + ((vx - view.x) / view.w) * card.w,
    y: card.y + ((vy - view.y) / view.h) * card.h,
  };
}

/**
 * Maps a pixel point on the composite canvas back to normalized source video
 * coordinates [0..1], accounting for card rect and active camera zoom/pan.
 */
export function canvasPointToVideoPoint(
  cx: number,
  cy: number,
  card: VideoCardRect,
  camera: CameraState
): { x: number; y: number } {
  const view = getVisibleVideoRect(camera);
  const u = (cx - card.x) / Math.max(1, card.w);
  const v = (cy - card.y) / Math.max(1, card.h);
  return {
    x: clamp(view.x + u * view.w, 0, 1),
    y: clamp(view.y + v * view.h, 0, 1),
  };
}
