import React, { useState, useRef, useEffect } from 'react';
import { Upload, Film, Mic, Play, Download, Loader2, Image as ImageIcon, ChevronRight, Wand2, X, Eye } from 'lucide-react';
import JSZip from 'jszip';
import { AppStep, MangaPage, MangaPanel, VoiceStyle } from './types';
import { analyzeMangaPage, generateSpeech, AnalyzedPanelData } from './services/gemini';
import { cropPanel } from './services/imageProcessing';
import { generateMangaVideo, playPanelsOnCanvas } from './services/videoGenerator';

const App: React.FC = () => {
  const [step, setStep] = useState<AppStep>('upload');
  const [pages, setPages] = useState<MangaPage[]>([]);
  const [processedPanels, setProcessedPanels] = useState<MangaPanel[]>([]);
  const [videoBlob, setVideoBlob] = useState<Blob | null>(null);
  const [processingProgress, setProcessingProgress] = useState<string>("");
  const [isProcessing, setIsProcessing] = useState(false);
  
  // Preview State
  const [isPreviewing, setIsPreviewing] = useState(false);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Handle File Upload
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files?.length) return;
    
    // Explicitly type files as File[] to resolve TS errors with implicit unknown/any
    const files: File[] = Array.from(e.target.files);
    const newPages: MangaPage[] = [];

    setIsProcessing(true);
    setProcessingProgress("Reading files...");

    for (const file of files) {
      if (file.type === "application/zip" || file.name.endsWith(".zip")) {
        try {
          const zip = await JSZip.loadAsync(file);
          for (const filename of Object.keys(zip.files)) {
            if (!filename.match(/\.(jpg|jpeg|png)$/i)) continue;
            // Get blob from zip
            const blob = await zip.files[filename].async("blob");
            // create File from blob
            const imgFile = new File([blob], filename, { type: blob.type || 'image/jpeg' });
            newPages.push({
              id: Math.random().toString(36).substr(2, 9),
              file: imgFile,
              previewUrl: URL.createObjectURL(imgFile),
              panels: [],
              status: 'pending'
            });
          }
        } catch (err) {
          console.error("Error unzipping", err);
        }
      } else if (file.type.startsWith("image/")) {
        newPages.push({
          id: Math.random().toString(36).substr(2, 9),
          file,
          previewUrl: URL.createObjectURL(file),
          panels: [],
          status: 'pending'
        });
      }
    }
    
    // Sort roughly by name to keep page order
    newPages.sort((a, b) => a.file.name.localeCompare(b.file.name));
    
    setPages(newPages);
    setStep('processing');
    setIsProcessing(false);
  };

  // Helper to process items in batches to avoid rate limits
  const processInBatches = async <T, R>(
    items: T[], 
    batchSize: number, 
    fn: (item: T, index: number) => Promise<R>
  ): Promise<R[]> => {
    const results: R[] = [];
    for (let i = 0; i < items.length; i += batchSize) {
      const batch = items.slice(i, i + batchSize);
      const batchResults = await Promise.all(
        batch.map((item, idx) => fn(item, i + idx))
      );
      results.push(...batchResults);
      // Small delay between batches to be nice to the API
      if (i + batchSize < items.length) {
        await new Promise(r => setTimeout(r, 500));
      }
    }
    return results;
  };

  // Main Processing Pipeline
  const processPages = async () => {
    setIsProcessing(true);
    const allPanels: MangaPanel[] = [];
    
    try {
      for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        setProcessingProgress(`Analyzing Page ${i + 1} / ${pages.length}...`);
        
        // 1. Analyze with Gemini
        // (Image resizing inside analyzeMangaPage speeds this up)
        const analysisData = await analyzeMangaPage(page.file);
        
        // 2. Crop Panels & Generate Audio in BATCHES
        setProcessingProgress(`Page ${i + 1}: Generating audio and cropping ${analysisData.length} panels...`);
        
        // Process 3 panels at a time to prevent 429 Rate Limits
        const pagePanels = await processInBatches(analysisData, 3, async (item: AnalyzedPanelData, j: number) => {
          // Run these concurrently for the batch
          const [cropUrl, speechResult] = await Promise.all([
            cropPanel(page.file, item.box),
            generateSpeech(item.text, 'neutral') // Default to neutral
          ]);
          
          const audioUrl = URL.createObjectURL(speechResult.audioBlob);

          return {
            id: `${page.id}_p${j}`,
            pageIndex: i,
            panelIndex: j,
            imageUrl: cropUrl,
            boundingBox: item.box,
            text: item.text,
            audioUrl,
            audioDuration: speechResult.duration,
            voiceStyle: 'neutral'
          } as MangaPanel;
        });

        // Ensure they are strictly ordered by panel index (though map/batch preserves order, this is safe)
        pagePanels.sort((a, b) => a.panelIndex - b.panelIndex);
        
        allPanels.push(...pagePanels);
        
        // Update state progressively
        setPages(prev => prev.map(p => p.id === page.id ? { ...p, status: 'done', panels: pagePanels } : p));
      }
      
      setProcessedPanels(allPanels);
      setStep('editor');
    } catch (err) {
      console.error(err);
      alert("Error processing manga pages. Check console.");
    } finally {
      setIsProcessing(false);
    }
  };

  // Start Preview
  const handleStartPreview = () => {
    setIsPreviewing(true);
  };

  const handleStopPreview = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    setIsPreviewing(false);
  };

  // Effect to run preview when modal opens
  useEffect(() => {
    if (isPreviewing && previewCanvasRef.current && processedPanels.length > 0) {
      const ac = new AbortController();
      abortControllerRef.current = ac;
      
      // Set resolution for preview
      previewCanvasRef.current.width = 1280;
      previewCanvasRef.current.height = 720;

      playPanelsOnCanvas(previewCanvasRef.current, processedPanels, {
        signal: ac.signal,
        // Optional: you could add a progress bar in the modal using this callback
        onProgress: (p) => {} 
      }).catch(e => {
        // Ignore abort errors
        if (!ac.signal.aborted) console.error(e);
      }).finally(() => {
        if (!ac.signal.aborted) {
           // Auto-close or just let it stay on the last frame
           // setIsPreviewing(false); 
        }
      });

      return () => {
        ac.abort();
      };
    }
  }, [isPreviewing, processedPanels]);

  // Video Generation
  const handleGenerateVideo = async () => {
    setIsProcessing(true);
    setStep('generating');
    try {
      const blob = await generateMangaVideo(processedPanels, (pct) => {
        setProcessingProgress(`Rendering Video: ${Math.round(pct)}%`);
      });
      setVideoBlob(blob);
      setStep('result');
    } catch (e) {
      console.error(e);
      alert("Video generation failed.");
      setStep('editor');
    } finally {
      setIsProcessing(false);
    }
  };

  // --- UI COMPONENTS ---

  const renderUpload = () => (
    <div className="flex flex-col items-center justify-center h-[60vh] border-2 border-dashed border-indigo-500/30 rounded-3xl bg-slate-800/20 hover:bg-slate-800/40 transition-all p-10">
      <div className="bg-indigo-500/10 p-6 rounded-full mb-6 animate-pulse">
        <Upload className="w-12 h-12 text-indigo-400" />
      </div>
      <h2 className="text-3xl font-bold mb-3 text-white">Upload Manga</h2>
      <p className="text-slate-400 text-center max-w-md mb-8">
        Drag & drop ZIP file or multiple Images.<br/>
        Supported: PNG, JPG, ZIP.
      </p>
      <label className="relative cursor-pointer group">
        <div className="absolute -inset-1 bg-gradient-to-r from-indigo-500 to-purple-600 rounded-lg blur opacity-40 group-hover:opacity-100 transition duration-200"></div>
        <input 
          type="file" 
          multiple 
          accept="image/*,.zip" 
          onChange={handleFileUpload} 
          className="hidden" 
        />
        <span className="relative flex items-center gap-2 bg-slate-900 text-white px-8 py-4 rounded-lg font-semibold border border-slate-700 hover:border-indigo-500 transition-colors">
          Select Files <ChevronRight className="w-4 h-4" />
        </span>
      </label>
    </div>
  );

  const renderProcessing = () => (
    <div className="flex flex-col items-center max-w-4xl mx-auto w-full">
      <h2 className="text-2xl font-bold mb-6 text-white flex items-center gap-2">
        <Wand2 className="w-6 h-6 text-indigo-400" /> AI Analysis
      </h2>
      
      {/* Page Previews Grid */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 w-full mb-8">
        {pages.map((page, idx) => (
          <div key={page.id} className="relative aspect-[2/3] bg-slate-800 rounded-lg overflow-hidden border border-slate-700">
            <img src={page.previewUrl} alt={`Page ${idx}`} className="w-full h-full object-cover opacity-60" />
            <div className="absolute inset-0 flex items-center justify-center">
              {page.status === 'done' ? (
                <div className="bg-green-500/20 text-green-400 p-2 rounded-full border border-green-500/50">
                   <ImageIcon className="w-5 h-5" />
                </div>
              ) : (
                <span className="text-xs font-mono bg-black/50 px-2 py-1 rounded">Page {idx + 1}</span>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="w-full bg-slate-800 rounded-xl p-8 border border-slate-700 text-center">
        {isProcessing ? (
          <>
            <Loader2 className="w-8 h-8 text-indigo-500 animate-spin mx-auto mb-4" />
            <h3 className="text-xl font-semibold text-white mb-2">Processing...</h3>
            <p className="text-indigo-300 font-mono">{processingProgress}</p>
          </>
        ) : (
           <div className="text-center">
             <p className="text-slate-300 mb-6">{pages.length} pages loaded. Ready to extract panels and generate voiceovers.</p>
             <button 
                onClick={processPages}
                className="bg-indigo-600 hover:bg-indigo-500 text-white px-8 py-3 rounded-lg font-bold transition-all transform hover:scale-105 shadow-lg shadow-indigo-900/50"
             >
               Start AI Processing
             </button>
           </div>
        )}
      </div>
    </div>
  );

  const renderEditor = () => (
    <div className="flex flex-col h-[80vh]">
      <div className="flex justify-between items-center mb-6">
        <h2 className="text-2xl font-bold text-white">Storyboard Editor</h2>
        <div className="flex gap-3">
          <button 
            onClick={handleStartPreview}
            className="flex items-center gap-2 bg-slate-700 hover:bg-slate-600 text-white px-5 py-2 rounded-lg font-bold shadow transition-colors border border-slate-600"
          >
            <Eye className="w-4 h-4" /> Preview
          </button>
          <button 
            onClick={handleGenerateVideo}
            className="flex items-center gap-2 bg-gradient-to-r from-green-500 to-emerald-600 hover:from-green-400 hover:to-emerald-500 text-white px-6 py-2 rounded-lg font-bold shadow-lg"
          >
            <Film className="w-4 h-4" /> Export Video
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto pr-2 space-y-4">
        {processedPanels.map((panel, idx) => (
          <div key={panel.id} className="flex gap-6 bg-slate-800/50 p-6 rounded-xl border border-slate-700 shadow-sm transition-all hover:bg-slate-800/80">
            {/* Larger Image Focus: 256px box with object-contain */}
            <div className="w-64 h-64 flex-shrink-0 bg-slate-950 rounded-lg border border-slate-600 flex items-center justify-center p-2 relative">
              <img 
                src={panel.imageUrl} 
                alt="Panel" 
                className="w-full h-full object-contain" 
              />
              <span className="absolute bottom-2 right-2 bg-black/60 text-xs px-2 py-1 rounded text-white font-mono">
                {panel.pageIndex + 1}-{panel.panelIndex + 1}
              </span>
            </div>
            
            <div className="flex-1 flex flex-col justify-between py-2">
              <div className="flex flex-col gap-2 h-full">
                <div className="flex justify-between items-center">
                  <span className="text-sm font-semibold text-indigo-400">Dialogue & Narrations</span>
                  <span className="text-xs font-mono text-slate-500 flex items-center gap-1">
                    <Loader2 className="w-3 h-3 inline" /> Duration: {panel.audioDuration?.toFixed(1)}s
                  </span>
                </div>
                <textarea 
                  className="w-full flex-1 bg-slate-900/50 border border-slate-700 rounded-lg p-3 text-base text-slate-200 focus:border-indigo-500 outline-none resize-none leading-relaxed"
                  value={panel.text}
                  onChange={(e) => {
                    const newText = e.target.value;
                    setProcessedPanels(prev => prev.map(p => p.id === panel.id ? {...p, text: newText} : p));
                  }}
                />
              </div>
              
              <div className="flex items-center gap-4 mt-4 pt-4 border-t border-slate-700/50">
                 <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-slate-400 uppercase tracking-wider">Voice Style</span>
                    <select
                      value={panel.voiceStyle || 'neutral'}
                      onChange={(e) => {
                         const style = e.target.value as VoiceStyle;
                         setProcessedPanels(prev => prev.map(p => p.id === panel.id ? {...p, voiceStyle: style} : p));
                      }}
                      className="bg-slate-900 text-sm text-slate-200 border border-slate-700 rounded px-3 py-1.5 outline-none focus:border-indigo-500"
                    >
                      <option value="neutral">Neutral</option>
                      <option value="dramatic">Dramatic</option>
                      <option value="cheerful">Cheerful</option>
                      <option value="energetic">Energetic</option>
                      <option value="soft">Soft</option>
                    </select>
                 </div>

                <div className="flex gap-2 ml-auto">
                  <button 
                    onClick={() => {
                       const audio = new Audio(panel.audioUrl);
                       audio.play();
                    }}
                    className="flex items-center gap-1.5 text-xs font-bold bg-slate-700 hover:bg-slate-600 px-4 py-2 rounded-lg text-slate-300 transition-colors"
                  >
                    <Play className="w-3.5 h-3.5" /> Play Audio
                  </button>
                  <button 
                    onClick={async () => {
                      // Regenerate Audio for this panel
                      const style = panel.voiceStyle || 'neutral';
                      const { audioBlob, duration } = await generateSpeech(panel.text, style);
                      const newUrl = URL.createObjectURL(audioBlob);
                      setProcessedPanels(prev => prev.map(p => p.id === panel.id ? {...p, audioUrl: newUrl, audioDuration: duration > 0 ? duration : 2} : p));
                    }}
                    className="flex items-center gap-1.5 text-xs font-bold bg-indigo-500/10 hover:bg-indigo-500/20 px-4 py-2 rounded-lg text-indigo-400 transition-colors border border-indigo-500/20"
                  >
                    <Mic className="w-3.5 h-3.5" /> Regenerate
                  </button>
                  <button 
                    onClick={() => {
                      setProcessedPanels(prev => prev.filter(p => p.id !== panel.id));
                    }}
                    className="text-slate-600 hover:text-red-400 px-3 py-2 transition-colors ml-2"
                    title="Remove Panel"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Preview Modal */}
      {isPreviewing && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="relative bg-slate-900 p-2 rounded-xl shadow-2xl border border-slate-700 max-w-5xl w-full mx-4">
             <button 
                onClick={handleStopPreview}
                className="absolute -top-12 right-0 text-white hover:text-indigo-400 transition-colors"
             >
               <X className="w-8 h-8" />
             </button>
             <div className="aspect-video w-full bg-black rounded-lg overflow-hidden">
                <canvas 
                  ref={previewCanvasRef} 
                  className="w-full h-full object-contain"
                />
             </div>
             <div className="mt-4 flex justify-between items-center px-2">
               <span className="text-slate-400 text-sm">Real-time Preview</span>
               <button 
                 onClick={handleStopPreview} 
                 className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-white rounded-lg text-sm font-medium transition-colors"
               >
                 Close Preview
               </button>
             </div>
          </div>
        </div>
      )}
    </div>
  );

  const renderResult = () => (
    <div className="flex flex-col items-center justify-center h-[70vh] animate-in fade-in duration-700">
      <div className="bg-slate-800 p-2 rounded-2xl shadow-2xl shadow-black/50 mb-8 border border-slate-700">
        {videoBlob && (
          <video 
            controls 
            className="rounded-xl max-h-[50vh] w-auto" 
            src={URL.createObjectURL(videoBlob)} 
          />
        )}
      </div>
      
      <div className="flex gap-4">
        <button 
          onClick={() => setStep('editor')}
          className="px-6 py-3 rounded-lg text-slate-400 hover:text-white font-semibold transition-colors"
        >
          Back to Editor
        </button>
        <a 
          href={videoBlob ? URL.createObjectURL(videoBlob) : '#'} 
          download="manga_motion.webm"
          className="flex items-center gap-2 bg-indigo-600 hover:bg-indigo-500 text-white px-8 py-3 rounded-lg font-bold shadow-lg shadow-indigo-900/50 transform hover:-translate-y-1 transition-all"
        >
          <Download className="w-5 h-5" /> Download Video
        </a>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-slate-950 text-slate-200">
      <header className="border-b border-slate-800 bg-slate-900/50 backdrop-blur sticky top-0 z-50">
        <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Film className="w-6 h-6 text-indigo-500" />
            <h1 className="text-xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-indigo-400 to-purple-400">
              MangaMotion AI
            </h1>
          </div>
          
          <div className="flex gap-2 text-sm">
             {['Upload', 'Process', 'Edit', 'Export'].map((label, i) => {
               const steps = ['upload', 'processing', 'editor', 'result'];
               const currentIdx = steps.indexOf(step === 'generating' ? 'result' : step);
               const isActive = i <= currentIdx;
               return (
                 <div key={label} className={`flex items-center ${isActive ? 'text-indigo-400' : 'text-slate-600'}`}>
                    <span className={`w-6 h-6 rounded-full flex items-center justify-center text-xs mr-2 border ${isActive ? 'border-indigo-500 bg-indigo-500/10' : 'border-slate-700'}`}>
                      {i + 1}
                    </span>
                    <span className="hidden sm:inline">{label}</span>
                    {i < 3 && <div className="w-8 h-px bg-slate-800 mx-2" />}
                 </div>
               )
             })}
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-6 py-8">
        {step === 'upload' && renderUpload()}
        {step === 'processing' && renderProcessing()}
        {step === 'editor' && renderEditor()}
        {(step === 'generating' || step === 'result') && (
           step === 'generating' ? (
             <div className="flex flex-col items-center justify-center h-[60vh]">
                <Loader2 className="w-16 h-16 text-indigo-500 animate-spin mb-6" />
                <h2 className="text-2xl font-bold text-white mb-2">Rendering Video</h2>
                <p className="text-indigo-300 font-mono">{processingProgress}</p>
                <p className="text-slate-500 mt-4 text-sm max-w-md text-center">We are recording the canvas in real-time. Please do not switch tabs.</p>
             </div>
           ) : renderResult()
        )}
      </main>
    </div>
  );
};

export default App;