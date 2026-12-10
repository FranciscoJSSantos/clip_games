import {
  Input,
  Output,
  Conversion,
  BlobSource,
  ALL_FORMATS,
  Mp4OutputFormat,
  BufferTarget,
  Quality,
  canEncodeVideo,
} from 'mediabunny';

const OUT_W = 1080;
const OUT_H = 1920;

/** Indica se o navegador suporta encode H.264 via WebCodecs (aceleração de hardware). */
export async function isWebCodecsSupported() {
  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') return false;
  try {
    return await canEncodeVideo('avc', { width: OUT_W, height: OUT_H });
  } catch {
    return false;
  }
}

/**
 * Qualidade constante (quantizer) onde o encoder suporta; senão, bitrate alto conforme o FPS.
 * Os níveis prontos da biblioteca ignoram o FPS e, sem quantizer, caem em ~6 Mbps, insuficiente
 * para gameplay em 1080x1920. O bitrate só é reduzido se o encoder recusar o valor.
 */
async function pickVideoQuality(videoTrack) {
  let fps = 30;
  try {
    const stats = await videoTrack.computePacketStats(120);
    if (stats.averagePacketRate > 0) fps = stats.averagePacketRate;
  } catch {
    // Sem estatísticas: assume 30 fps
  }
  const ideal = fps > 40 ? 24_000_000 : 16_000_000;
  for (const bitrate of [ideal, 12_000_000]) {
    const quality = new Quality({ quantizer: 20, bitrate });
    if (await canEncodeVideo('avc', { width: OUT_W, height: OUT_H, quality })) return quality;
  }
  return new Quality('high');
}

/** Valor de um campo (em %) interpolado linearmente nos keyframes, no tempo da fonte. */
function interpolate(keyframes, field, defaultVal, time) {
  if (!keyframes || keyframes.length === 0) return defaultVal;
  if (keyframes.length === 1) return keyframes[0][field];
  const kf = [...keyframes].sort((a, b) => a.time - b.time);
  if (time <= kf[0].time) return kf[0][field];
  for (let i = 0; i < kf.length - 1; i++) {
    const a = kf[i];
    const b = kf[i + 1];
    if (time < b.time) {
      const dt = b.time - a.time;
      if (dt <= 0.02) return b[field];
      return a[field] + (b[field] - a[field]) * ((time - a.time) / dt);
    }
  }
  return kf[kf.length - 1][field];
}

/** Retângulo de recorte em pixels da fonte, com posição animada e limitado às bordas. */
function cropRect(box, defaults, keyframes, time, srcW, srcH) {
  const w = Math.min(srcW, Math.round(((box?.width ?? defaults.width) / 100) * srcW));
  const h = Math.min(srcH, Math.round(((box?.height ?? defaults.height) / 100) * srcH));
  const xPct = interpolate(keyframes, 'x', box?.x ?? defaults.x, time);
  const yPct = interpolate(keyframes, 'y', box?.y ?? defaults.y, time);
  const x = Math.max(0, Math.min(srcW - w, Math.round((xPct / 100) * srcW)));
  const y = Math.max(0, Math.min(srcH - h, Math.round((yPct / 100) * srcH)));
  return { x, y, w, h };
}

/** Desenha a região da fonte preenchendo o destino (equivalente a scale=increase + crop central). */
function drawCover(ctx, sample, r, dx, dy, dw, dh) {
  const scale = Math.max(dw / r.w, dh / r.h);
  const sw = dw / scale;
  const sh = dh / scale;
  const sx = r.x + (r.w - sw) / 2;
  const sy = r.y + (r.h - sh) / 2;
  sample.draw(ctx, sx, sy, sw, sh, dx, dy, dw, dh);
}

async function toBlob(videoSource) {
  if (videoSource instanceof Blob) return videoSource;
  const res = await fetch(videoSource);
  if (!res.ok) throw new Error(`Falha ao carregar o vídeo (${res.status})`);
  return res.blob();
}

/**
 * Renderiza com WebCodecs (decode/encode por hardware) + composição em canvas.
 * Lança erro com `unsupported = true` quando a conversão não é possível neste navegador.
 */
export async function renderWithWebCodecs({ videoSource, options, onProgress }) {
  const input = new Input({ source: new BlobSource(await toBlob(videoSource)), formats: ALL_FORMATS });
  const videoTrack = await input.getPrimaryVideoTrack();
  if (!videoTrack) throw new Error('O arquivo não contém trilha de vídeo.');
  const hasAudio = !!(await input.getPrimaryAudioTrack());

  const srcW = videoTrack.displayWidth;
  const srcH = videoTrack.displayHeight;
  const start = options.startTime || 0;

  const canvas = new OffscreenCanvas(OUT_W, OUT_H);
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  // Fundo desfocado: reduz para resolução mínima (o próprio downscale já desfoca) e amplia.
  const tiny = new OffscreenCanvas(68, 120);
  const tinyCtx = tiny.getContext('2d', { alpha: false });
  const blurSmall = new OffscreenCanvas(270, 480);
  const blurCtx = blurSmall.getContext('2d', { alpha: false });
  const canFilter = typeof blurCtx.filter === 'string';

  const gameKf = options.gameKeyframes;
  const camKf = options.camKeyframes;
  const mode =
    options.layoutMode === 'split' && options.camEnabled && options.camBox && options.gameBox
      ? 'split'
      : options.layoutMode === 'blur_fit'
        ? 'blur_fit'
        : 'single';

  let hCam = Math.floor(Math.round(OUT_H * ((options.camHeightPercent ?? 35) / 100)) / 2) * 2;
  const hGame = OUT_H - hCam;

  const process = (sample) => {
    // Timestamps chegam deslocados pelo trim; keyframes estão no tempo da fonte.
    const t = sample.timestamp + start;

    if (mode === 'split') {
      const cam = cropRect(options.camBox, { x: 4, y: 5, width: 25, height: 30 }, camKf, t, srcW, srcH);
      const game = cropRect(options.gameBox, { x: 22, y: 10, width: 56, height: 80 }, gameKf, t, srcW, srcH);
      drawCover(ctx, sample, cam, 0, 0, OUT_W, hCam);
      drawCover(ctx, sample, game, 0, hCam, OUT_W, hGame);
      if (options.showDivider) {
        ctx.fillStyle = 'rgba(99, 102, 241, 0.8)';
        ctx.fillRect(0, hCam - 2, OUT_W, 4);
      }
    } else if (mode === 'blur_fit') {
      const box = options.gameBox || { x: 0, y: 0, width: 100, height: 100 };
      const fg = cropRect(box, box, gameKf, t, srcW, srcH);
      if (options.bgStyle === 'black') {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, OUT_W, OUT_H);
      } else {
        drawCover(tinyCtx, sample, { x: 0, y: 0, w: srcW, h: srcH }, 0, 0, tiny.width, tiny.height);
        if (canFilter) blurCtx.filter = 'blur(4px)';
        blurCtx.drawImage(tiny, -12, -12, blurSmall.width + 24, blurSmall.height + 24);
        if (canFilter) blurCtx.filter = 'none';
        ctx.drawImage(blurSmall, 0, 0, OUT_W, OUT_H);
      }
      const fgH = Math.round((fg.h / fg.w) * OUT_W);
      sample.draw(ctx, fg.x, fg.y, fg.w, fg.h, 0, Math.round((OUT_H - fgH) / 2), OUT_W, fgH);
    } else {
      const game = cropRect(options.gameBox, { x: 22, y: 10, width: 56, height: 80 }, gameKf, t, srcW, srcH);
      drawCover(ctx, sample, game, 0, 0, OUT_W, OUT_H);
    }
    return canvas;
  };

  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });

  const trim = {};
  if (start > 0) trim.start = start;
  if (options.endTime && options.endTime > start) trim.end = options.endTime;

  const conversion = await Conversion.init({
    input,
    output,
    tracks: 'primary',
    trim,
    showWarnings: false,
    video: {
      process,
      processedWidth: OUT_W,
      processedHeight: OUT_H,
      codec: 'avc',
      quality: await pickVideoQuality(videoTrack),
      forceTranscode: true,
    },
    // Áudio sem opções: copiado sem reencode quando possível; senão reencodado automaticamente.
  });

  const audioDiscarded = hasAudio && conversion.discardedTracks.some((d) => d.track.type === 'audio');
  if (!conversion.isValid || audioDiscarded) {
    const err = new Error('Conversão WebCodecs não suportada para este arquivo/navegador.');
    err.unsupported = true;
    throw err;
  }

  conversion.onProgress = (p) => {
    if (typeof onProgress === 'function') onProgress(Math.min(99, Math.max(1, Math.round(p * 100))));
  };

  await conversion.execute();

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  if (typeof onProgress === 'function') onProgress(100);
  return { blob, downloadUrl: URL.createObjectURL(blob) };
}
