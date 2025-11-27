import { MangaPanel } from "../types";
import { Muxer, ArrayBufferTarget } from "webm-muxer";

// Fix for missing WebCodecs types in TypeScript environment
declare global {
  class AudioEncoder {
    constructor(init: {
      output: (chunk: any, meta?: any) => void;
      error: (e: any) => void;
    });
    configure(config: {
      codec: string;
      sampleRate: number;
      numberOfChannels: number;
      bitrate?: number;
    }): void;
    encode(data: AudioData): void;
    flush(): Promise<void>;
    close(): void;
    readonly state: string;
  }

  class AudioData {
    constructor(init: {
      format: string;
      sampleRate: number;
      numberOfFrames: number;
      numberOfChannels: number;
      timestamp: number;
      data: BufferSource;
    });
    close(): void;
    clone(): AudioData;
  }
}

interface PlaybackOptions {
  onProgress?: (progress: number) => void;
  signal?: AbortSignal;
  audioDestination?: AudioNode; 
  audioContext?: AudioContext;
}

interface LoadedResource {
  img: HTMLImageElement;
  audioBuffer: AudioBuffer | null;
  text: string;
  width: number;
  height: number;
  scale: number;
  virtualY: number; // Center Y position
}

interface TimelineEvent {
  type: 'scroll' | 'hold';
  startTime: number;
  endTime: number;
  duration: number;
  // State
  fromY?: number;
  toY: number;
  panelIndex?: number;
}

// Ease out cubic
const easeInOutCubic = (t: number): number => {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
};

// --- PRELOADER & TIMELINE BUILDER ---

const loadResources = async (panels: MangaPanel[], audioCtx: BaseAudioContext, canvasWidth: number, canvasHeight: number): Promise<LoadedResource[]> => {
  const resources: LoadedResource[] = [];
  let currentY = 0;
  const GAP = canvasHeight * 0.15; 

  for (let i = 0; i < panels.length; i++) {
    const p = panels[i];
    const img = new Image();
    
    // For offline rendering, we need to ensure images are fully loaded.
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      // Use setAttribute to allow cross-origin if needed (though blobs are local)
      img.src = p.imageUrl;
    });

    let audioBuffer: AudioBuffer | null = null;
    if (p.audioUrl) {
      try {
        const response = await fetch(p.audioUrl);
        const arrayBuffer = await response.arrayBuffer();
        audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
      } catch (e) {
        console.warn("Audio decode failed for panel", p.id, e);
      }
    }

    const maxWidth = canvasWidth;
    const maxHeight = canvasHeight; 
    const scale = Math.min(maxWidth / img.width, maxHeight / img.height);
    
    const renderedWidth = img.width * scale;
    const renderedHeight = img.height * scale;

    if (i > 0) {
      const prev = resources[i - 1];
      currentY += (prev.height / 2) + GAP + (renderedHeight / 2);
    }

    resources.push({
      img,
      audioBuffer,
      text: p.text,
      width: renderedWidth,
      height: renderedHeight,
      scale,
      virtualY: currentY
    });
  }
  return resources;
};

const buildTimeline = (resources: LoadedResource[]): TimelineEvent[] => {
  const events: TimelineEvent[] = [];
  let currentTime = 0;
  let currentCameraY = 0;

  for (let i = 0; i < resources.length; i++) {
    const res = resources[i];
    
    // 1. Scroll Event (Transition to this panel)
    if (i > 0) {
      const scrollDuration = 1.0; // 1 second smooth scroll
      events.push({
        type: 'scroll',
        startTime: currentTime,
        endTime: currentTime + scrollDuration,
        duration: scrollDuration,
        fromY: currentCameraY,
        toY: res.virtualY,
        panelIndex: -1 // Transition state
      });
      currentTime += scrollDuration;
    }

    // Update Camera to target
    currentCameraY = res.virtualY;

    // 2. Hold Event (Reading/Audio)
    // Default duration if no audio
    let holdDuration = 2.5; 
    if (res.audioBuffer) {
      holdDuration = res.audioBuffer.duration;
    }
    // Add small buffer at end?
    holdDuration += 0.2; 

    events.push({
      type: 'hold',
      startTime: currentTime,
      endTime: currentTime + holdDuration,
      duration: holdDuration,
      fromY: currentCameraY, // Static
      toY: currentCameraY,
      panelIndex: i
    });
    
    currentTime += holdDuration;
  }
  return events;
};

// --- RENDERER (Pure Function) ---

const renderFrame = (
  ctx: CanvasRenderingContext2D, 
  width: number, 
  height: number, 
  time: number, 
  timeline: TimelineEvent[], 
  resources: LoadedResource[]
) => {
  // 1. Determine Camera State
  let cameraY = 0;
  let activeIndex = -1;
  let scaleMultiplier = 1.0;

  // Find current event
  const event = timeline.find(e => time >= e.startTime && time < e.endTime);
  
  if (event) {
    const elapsed = time - event.startTime;
    
    if (event.type === 'scroll') {
      const progress = Math.min(elapsed / event.duration, 1);
      const eased = easeInOutCubic(progress);
      cameraY = (event.fromY || 0) + (event.toY - (event.fromY || 0)) * eased;
      activeIndex = -1;
    } else {
      cameraY = event.toY;
      activeIndex = event.panelIndex !== undefined ? event.panelIndex : -1;
      // Breathing effect
      scaleMultiplier = 1 + (elapsed / event.duration) * 0.03;
    }
  } else if (timeline.length > 0 && time >= timeline[timeline.length - 1].endTime) {
    // End state
    const last = timeline[timeline.length - 1];
    cameraY = last.toY;
    activeIndex = last.panelIndex || -1;
  }

  // 2. Draw
  ctx.fillStyle = "#1e293b"; 
  ctx.fillRect(0, 0, width, height);

  const margin = height; 
  
  for (let i = 0; i < resources.length; i++) {
    const res = resources[i];
    
    if (res.virtualY + res.height/2 < cameraY - height/2 - margin) continue;
    if (res.virtualY - res.height/2 > cameraY + height/2 + margin) continue;

    const screenCenterX = width / 2;
    const screenCenterY = (height / 2) + (res.virtualY - cameraY);

    const activeScale = i === activeIndex ? scaleMultiplier : 1.0;
    const dw = res.width * activeScale;
    const dh = res.height * activeScale;
    
    const dx = screenCenterX - dw / 2;
    const dy = screenCenterY - dh / 2;

    ctx.drawImage(res.img, dx, dy, dw, dh);
  }

  // Subtitles
  if (activeIndex >= 0 && activeIndex < resources.length) {
    const activeRes = resources[activeIndex];
    const text = activeRes.text;
    
    if (text && text.trim().length > 0) {
      const fontSize = Math.floor(height * 0.035);
      ctx.font = `600 ${fontSize}px Inter, sans-serif`;
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.shadowColor = "rgba(0,0,0,0.8)";
      ctx.shadowBlur = 4;
      ctx.shadowOffsetX = 2;
      ctx.shadowOffsetY = 2;

      const maxWidth = width * 0.8;
      const centerX = width / 2;
      const bottomMargin = 50;

      const words = text.split(' ');
      let line = '';
      const lines: string[] = [];

      for (let n = 0; n < words.length; n++) {
        const testLine = line + words[n] + ' ';
        const metrics = ctx.measureText(testLine);
        if (metrics.width > maxWidth && n > 0) {
          lines.push(line);
          line = words[n] + ' ';
        } else {
          line = testLine;
        }
      }
      lines.push(line);

      const lineHeight = fontSize * 1.4;
      for (let l = lines.length - 1; l >= 0; l--) {
        const yPos = height - bottomMargin - ((lines.length - 1 - l) * lineHeight);
        ctx.fillText(lines[l], centerX, yPos);
      }
    }
  }
};

// --- PREVIEW MODE (Real-time) ---

export const playPanelsOnCanvas = async (
  canvas: HTMLCanvasElement,
  panels: MangaPanel[],
  options: PlaybackOptions = {}
) => {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not create canvas context");

  const width = canvas.width;
  const height = canvas.height;
  const audioCtx = options.audioContext || new (window.AudioContext || (window as any).webkitAudioContext)();
  const dest = options.audioDestination || audioCtx.destination;

  try {
    const resources = await loadResources(panels, audioCtx, width, height);
    const timeline = buildTimeline(resources);
    const totalDuration = timeline[timeline.length - 1].endTime;

    // Trigger audio playback for specific events
    const scheduledAudio = new Set<number>();

    const startTime = audioCtx.currentTime;
    let animateId: number;

    const tick = () => {
      if (options.signal?.aborted) {
        audioCtx.suspend();
        return;
      }

      const currentTime = audioCtx.currentTime - startTime;
      
      // Loop or stop at end? Let's stop at end for preview.
      if (currentTime > totalDuration + 0.5) {
        options.onProgress?.(100);
        return; // End
      }

      // Check for audio triggers
      const currentEvent = timeline.find(e => currentTime >= e.startTime && currentTime < e.endTime);
      if (currentEvent && currentEvent.type === 'hold' && currentEvent.panelIndex !== undefined) {
         if (!scheduledAudio.has(currentEvent.panelIndex)) {
            scheduledAudio.add(currentEvent.panelIndex);
            const res = resources[currentEvent.panelIndex];
            if (res.audioBuffer) {
              const source = audioCtx.createBufferSource();
              source.buffer = res.audioBuffer;
              source.connect(dest);
              source.start(audioCtx.currentTime);
            }
         }
      }

      renderFrame(ctx, width, height, currentTime, timeline, resources);
      options.onProgress?.((currentTime / totalDuration) * 100);

      animateId = requestAnimationFrame(tick);
    };

    tick();

    // Wait for signal or end manually?
    // Since this is void, we just let the animation run until unmount aborts it.
    await new Promise<void>((resolve) => {
      if (options.signal) {
        options.signal.addEventListener('abort', () => resolve());
      }
    });

  } finally {
    if (!options.audioContext) {
      await audioCtx.close();
    }
  }
};

// --- EXPORT MODE (Offline Fast Rendering) ---

export const generateMangaVideo = async (
  panels: MangaPanel[], 
  onProgress: (percent: number) => void
): Promise<Blob> => {
  const width = 1920;
  const height = 1080;
  const fps = 30;
  
  // 1. Setup Audio & Timeline
  // We use OfflineAudioContext to decode (if needed) and Mixing
  // NOTE: loadResources decodes audio using the passed Context.
  // We'll use a temporary context to load resources first.
  const tempCtx = new AudioContext();
  const resources = await loadResources(panels, tempCtx, width, height);
  const timeline = buildTimeline(resources);
  const totalDuration = timeline[timeline.length - 1].endTime;
  tempCtx.close();

  // 2. Mix Audio using OfflineAudioContext
  // This renders the audio track effectively instantly compared to real-time
  const offlineCtx = new OfflineAudioContext(2, Math.ceil(totalDuration * 44100), 44100);
  
  // Schedule all audio clips on the offline timeline
  for (const event of timeline) {
    if (event.type === 'hold' && event.panelIndex !== undefined) {
      const res = resources[event.panelIndex];
      if (res.audioBuffer) {
        // We need to copy the buffer to the new context??
        // Buffers are reusable across contexts usually, or we can just use the data.
        const source = offlineCtx.createBufferSource();
        source.buffer = res.audioBuffer;
        source.connect(offlineCtx.destination);
        source.start(event.startTime);
      }
    }
  }

  const renderedAudioBuffer = await offlineCtx.startRendering();
  
  // 3. Initialize WebM Muxer
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: {
      codec: 'V_VP9',
      width,
      height,
      frameRate: fps
    },
    audio: {
      codec: 'A_OPUS',
      sampleRate: 44100,
      numberOfChannels: 2
    }
  });

  // 4. Encode Video
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => console.error("Video Encoder Error", e)
  });
  videoEncoder.configure({
    codec: 'vp09.00.10.08',
    width,
    height,
    bitrate: 5_000_000, // 5 Mbps
  });

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error("No canvas");

  const frameDuration = 1 / fps;
  const totalFrames = Math.ceil(totalDuration * fps);

  for (let i = 0; i < totalFrames; i++) {
    const time = i * frameDuration;
    
    // Render to canvas
    renderFrame(ctx, width, height, time, timeline, resources);
    
    // Create VideoFrame
    const frame = new VideoFrame(canvas, { timestamp: time * 1_000_000 }); // microseconds
    
    // Encode
    videoEncoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
    frame.close();

    // Progress
    if (i % 30 === 0) onProgress((i / totalFrames) * 100);
    
    // Yield to event loop to keep UI responsive
    await new Promise(r => setTimeout(r, 0));
  }

  await videoEncoder.flush();
  
  // 5. Encode Audio
  const audioEncoder = new AudioEncoder({
    output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
    error: (e) => console.error("Audio Encoder Error", e)
  });
  audioEncoder.configure({
    codec: 'opus',
    sampleRate: 44100,
    numberOfChannels: 2,
    bitrate: 128_000
  });

  // Convert AudioBuffer to AudioData
  const numberOfChannels = renderedAudioBuffer.numberOfChannels;
  const length = renderedAudioBuffer.length;
  const sampleRate = renderedAudioBuffer.sampleRate;
  
  // We have to interleave the planar data for AudioData
  const planarData = new Float32Array(length * numberOfChannels);
  for (let c = 0; c < numberOfChannels; c++) {
    const channelData = renderedAudioBuffer.getChannelData(c);
    for (let i = 0; i < length; i++) {
      planarData[i * numberOfChannels + c] = channelData[i];
    }
  }

  const audioData = new AudioData({
    format: 'f32',
    sampleRate,
    numberOfFrames: length,
    numberOfChannels,
    timestamp: 0,
    data: planarData
  });

  audioEncoder.encode(audioData);
  audioData.close();
  await audioEncoder.flush();

  // Fin
  muxer.finalize();
  
  const { buffer } = muxer.target;
  return new Blob([buffer], { type: 'video/webm' });
};