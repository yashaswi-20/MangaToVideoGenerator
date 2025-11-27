import { GoogleGenAI, Type, Modality } from "@google/genai";
import { BoundingBox } from "../types";

// Helper to resize image for faster API analysis without losing too much detail
// We use the resized version for detection/OCR, but the original file for the final crop.
const resizeImageForAnalysis = async (file: File, maxDim: number = 3072): Promise<string> => {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      let w = img.width;
      let h = img.height;
      
      // Calculate new dimensions if resizing is needed
      if (w > maxDim || h > maxDim) {
        if (w > h) {
          h = Math.round((h * maxDim) / w);
          w = maxDim;
        } else {
          w = Math.round((w * maxDim) / h);
          h = maxDim;
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) { reject("Canvas error"); return; }
      
      ctx.drawImage(img, 0, 0, w, h);
      // specific jpeg quality to reduce size payload
      const dataUrl = canvas.toDataURL('image/jpeg', 0.90);
      resolve(dataUrl.split(',')[1]);
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
};

const getClient = () => {
  const apiKey = process.env.API_KEY;
  if (!apiKey) throw new Error("API Key not found");
  return new GoogleGenAI({ apiKey });
};

// Retry helper for API calls
const retryOperation = async <T>(operation: () => Promise<T>, retries: number = 3, delay: number = 1000): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    if (retries <= 0) throw error;
    // Wait for delay
    await new Promise(resolve => setTimeout(resolve, delay));
    // Retry with exponential backoff
    return retryOperation(operation, retries - 1, delay * 2);
  }
};

// Helper to write WAV header for raw PCM data
// Gemini TTS returns 24kHz, 1 channel, 16-bit PCM (Little Endian)
const pcmToWav = (pcmData: Uint8Array, sampleRate: number = 24000): Blob => {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = pcmData.length;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  // RIFF chunk
  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true); // File size - 8
  writeString(view, 8, 'WAVE');

  // fmt sub-chunk
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // Subchunk1Size (16 for PCM)
  view.setUint16(20, 1, true); // AudioFormat (1 = PCM)
  view.setUint16(22, numChannels, true); // NumChannels
  view.setUint32(24, sampleRate, true); // SampleRate
  view.setUint32(28, byteRate, true); // ByteRate
  view.setUint16(32, blockAlign, true); // BlockAlign
  view.setUint16(34, bitsPerSample, true); // BitsPerSample

  // data sub-chunk
  writeString(view, 36, 'data');
  view.setUint32(40, dataSize, true); // Subchunk2Size

  // Write PCM data
  const bytes = new Uint8Array(buffer);
  bytes.set(pcmData, 44);

  return new Blob([buffer], { type: 'audio/wav' });
};

const writeString = (view: DataView, offset: number, string: string) => {
  for (let i = 0; i < string.length; i++) {
    view.setUint8(offset + i, string.charCodeAt(i));
  }
};

export interface AnalyzedPanelData {
  text: string;
  box: BoundingBox;
}

export const analyzeMangaPage = async (file: File): Promise<AnalyzedPanelData[]> => {
  const ai = getClient();
  
  // Use resized image for faster transmission and analysis, but high enough for OCR
  const base64Data = await resizeImageForAnalysis(file, 3072);

  // Use the stronger model for complex manga layouts
  const model = "gemini-3-pro-preview"; 
  
  const systemInstruction = `
    You are a specialized Manga OCR and Layout Analysis system.
    Your objective is to perfectly digitize manga pages into structured panels with accurate text.

    ### TEXT EXTRACTION RULES (Manga Specialized):
    1. **Complex Layouts**: Handle vertical text (tategaki) correctly, converting it to horizontal text. Read columns within a bubble from right to left.
    2. **Font Styles**: Accurately recognize text regardless of font style (e.g., handwritten, bold shouting, jagged horror fonts, distorted speech).
    3. **Furigana/Ruby**: Ignore small reading aid characters (furigana) next to Kanji; extract only the main text.
    4. **Bubbles**: Prioritize speech bubbles and square narration boxes.
    5. **Verbatim**: Extract text EXACTLY as written. Do not correct grammar. Do not summarize. Do not "fix" slang.
    6. **Ordering**: Ensure text is ordered logically within the panel (Speaker A -> Speaker B, Right -> Left).
    7. **Broken Words**: Join words split by newlines/hyphens correctly (e.g., "to- morrow" -> "tomorrow").
    8. **Panel Context**: Aggregate ALL text within a single visual panel into one text block.

    ### PANEL DETECTION RULES:
    1. Detect the VISUAL BOUNDARIES of the panel (the frame lines), NOT just the text bubbles.
    2. Order them by Manga reading direction (Right-to-Left, Top-to-Bottom).
    3. Normalize coordinates to 0-1000.
    
    If a panel has no text, provide a brief visual description in brackets: [Character A looks surprised].
  `;

  try {
    const response = await retryOperation(async () => {
      return ai.models.generateContent({
        model,
        contents: [
          {
            role: "user",
            parts: [
              {
                inlineData: {
                  mimeType: 'image/jpeg',
                  data: base64Data,
                },
              },
              {
                text: "Analyze this manga page. Return a JSON array of panels.",
              },
            ],
          },
        ],
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                box: {
                  type: Type.OBJECT,
                  properties: {
                    ymin: { type: Type.NUMBER },
                    xmin: { type: Type.NUMBER },
                    ymax: { type: Type.NUMBER },
                    xmax: { type: Type.NUMBER },
                  },
                  required: ["ymin", "xmin", "ymax", "xmax"],
                },
                text: { type: Type.STRING },
              },
              required: ["box", "text"],
            },
          },
        },
      });
    });

    if (response.text) {
      const data = JSON.parse(response.text);
      // Normalize 1000 scale to 0-1
      return data.map((item: any) => ({
        text: item.text,
        box: {
          ymin: item.box.ymin / 1000,
          xmin: item.box.xmin / 1000,
          ymax: item.box.ymax / 1000,
          xmax: item.box.xmax / 1000,
        }
      }));
    }
    return [];
  } catch (error) {
    console.error("Gemini Analysis Error:", error);
    // Fallback: Return whole page as one panel if detection fails
    return [{
      text: "Analysis failed or no text detected.",
      box: { ymin: 0, xmin: 0, ymax: 1, xmax: 1 }
    }];
  }
};

const VOICE_MAP: Record<string, string> = {
  neutral: 'Puck',
  dramatic: 'Charon',
  cheerful: 'Kore',
  energetic: 'Fenrir',
  soft: 'Zephyr'
};

// Helper to translate text to Hindi
const translateToHindi = async (text: string): Promise<string> => {
  const ai = getClient();
  try {
    const response = await retryOperation(async () => {
      return ai.models.generateContent({
        model: "gemini-2.5-flash",
        config: {
           systemInstruction: "You are a professional Hindi dubbing artist translator. Translate the input text to natural, spoken Hindi suitable for anime/manga. Maintain the original emotion (anger, joy, shock). Return ONLY the translated Hindi text.",
        },
        contents: [
          {
            role: "user",
            parts: [{ text: text }],
          },
        ],
      });
    });
    return response.text?.trim() || text;
  } catch (error) {
    console.warn("Translation failed, using original text:", error);
    return text;
  }
};

export const generateSpeech = async (text: string, style: string = 'neutral'): Promise<{ audioBlob: Blob; duration: number }> => {
  const ai = getClient();
  
  // Clean text for more human-like TTS:
  let cleanText = text
    // Remove text inside brackets [] or parentheses () which often denote sound effects or descriptions in OCR.
    .replace(/\[.*?\]/g, '') 
    .replace(/\(.*?\)/g, '')
    // Normalize ellipses: 2 or more dots -> "..." to encourage natural pauses
    .replace(/\.{2,}/g, '... ')
    // Replace multiple dashes/em-dashes with a comma for a short breathy pause
    .replace(/--|—/g, ', ')
    // Ensure space after punctuation if followed by a letter (e.g., "Wait!What?" -> "Wait! What?")
    .replace(/([.!?,:;])([A-Za-z])/g, '$1 $2')
    // Collapse multiple spaces/newlines into a single space
    .replace(/\s+/g, ' ')    
    .trim();
  
  // Skip generation if text is effectively empty after cleaning
  if (!cleanText || cleanText.length < 2) {
    // Return silent blob for empty/description-only panels (1.5 second silence)
    const silentPcm = new Uint8Array(24000 * 2 * 1.5); // 1.5 sec, 24k, 2 bytes/sample
    return { audioBlob: pcmToWav(silentPcm), duration: 1.5 };
  }

  // TRANSLATE TO HINDI
  const textToSpeak = await translateToHindi(cleanText);

  // If translation returned empty string (edge case), use silence
  if (!textToSpeak || textToSpeak.length === 0) {
    const silentPcm = new Uint8Array(24000 * 2 * 1.5);
    return { audioBlob: pcmToWav(silentPcm), duration: 1.5 };
  }

  const voiceName = VOICE_MAP[style] || 'Puck';

  try {
    const response = await retryOperation(async () => {
      return ai.models.generateContent({
        model: "gemini-2.5-flash-preview-tts",
        contents: [
          {
            parts: [{ text: textToSpeak }],
          },
        ],
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName }, 
            },
          },
        },
      });
    }, 3, 1500); // Retry up to 3 times with 1.5s initial delay

    const candidate = response.candidates?.[0];
    
    // Check for explicit safety blocks
    if (candidate?.finishReason === 'SAFETY') {
      console.warn("TTS Safety Block detected for text:", textToSpeak);
      // Return silence instead of throwing error to prevent crashing the loop
      const silentPcm = new Uint8Array(24000 * 2 * 1);
      return { audioBlob: pcmToWav(silentPcm), duration: 1 };
    }

    // Check for other non-success finish reasons (like OTHER) without data
    const base64Audio = candidate?.content?.parts?.[0]?.inlineData?.data;
    
    if (!base64Audio) {
      console.warn("No audio data in response (FinishReason: " + candidate?.finishReason + ")", JSON.stringify(response, null, 2));
      // Graceful fallback to silence
      const silentPcm = new Uint8Array(24000 * 2 * 1);
      return { audioBlob: pcmToWav(silentPcm), duration: 1 };
    }

    // Decode base64 to binary string
    const binaryString = atob(base64Audio);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }
    
    // Calculate duration from PCM size
    // Duration = TotalBytes / (SampleRate * NumChannels * BytesPerSample)
    // SampleRate=24000, Channels=1, BytesPerSample=2 (16-bit)
    const duration = bytes.length / (24000 * 1 * 2);

    // Convert Raw PCM to WAV
    const wavBlob = pcmToWav(bytes, 24000);
    
    return { audioBlob: wavBlob, duration }; 

  } catch (error) {
    console.error("TTS Error:", error);
    // Fallback silence
    const silentPcm = new Uint8Array(24000 * 2 * 1);
    return { audioBlob: pcmToWav(silentPcm), duration: 2 };
  }
};