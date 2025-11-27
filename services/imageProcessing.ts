import { BoundingBox } from "../types";

export const cropPanel = async (sourceImage: File, box: BoundingBox): Promise<string> => {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      
      if (!ctx) {
        reject("Could not get canvas context");
        return;
      }

      const rawWidth = img.width;
      const rawHeight = img.height;

      // Calculate pixel coordinates
      const x = Math.floor(box.xmin * rawWidth);
      const y = Math.floor(box.ymin * rawHeight);
      const w = Math.floor((box.xmax - box.xmin) * rawWidth);
      const h = Math.floor((box.ymax - box.ymin) * rawHeight);

      // Refined Dynamic Padding Logic:
      // 1. Use a base percentage (5%) to scale with panel size.
      // 2. Enforce a minimum (20px) to ensure text bubbles near edges of small panels are captured.
      // 3. Enforce a maximum (80px) to prevent capturing adjacent panels on very large/full-page panels.
      const calculatePadding = (dimension: number) => {
        const basePadding = Math.floor(dimension * 0.05);
        const minPadding = 20;
        const maxPadding = 80;
        return Math.max(minPadding, Math.min(basePadding, maxPadding));
      };

      const paddingX = calculatePadding(w);
      const paddingY = calculatePadding(h);

      const sx = Math.max(0, x - paddingX);
      const sy = Math.max(0, y - paddingY);
      
      // Calculate the end coordinates ensuring we don't go out of bounds
      const ex = Math.min(rawWidth, x + w + paddingX);
      const ey = Math.min(rawHeight, y + h + paddingY);

      const sw = ex - sx;
      const sh = ey - sy;

      canvas.width = sw;
      canvas.height = sh;

      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
      
      resolve(canvas.toDataURL("image/png"));
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(sourceImage);
  });
};