export interface BoundingBox {
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
}

export type VoiceStyle = 'neutral' | 'dramatic' | 'cheerful' | 'energetic' | 'soft';

export interface MangaPanel {
  id: string;
  pageIndex: number;
  panelIndex: number;
  imageUrl: string;
  boundingBox?: BoundingBox;
  text: string;
  audioUrl?: string;
  audioDuration?: number; // in seconds
  voiceStyle?: VoiceStyle;
}

export interface MangaPage {
  id: string;
  file: File;
  previewUrl: string;
  panels: MangaPanel[];
  status: 'pending' | 'analyzing' | 'done' | 'error';
}

export type AppStep = 'upload' | 'processing' | 'editor' | 'generating' | 'result';

export interface GenerationConfig {
  voiceStyle: VoiceStyle;
  speed: number;
  detectPanels: boolean;
}