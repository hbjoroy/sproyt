import { findSymbol, type Pixels } from "./emoji-trace";

/** Enough for clean outlines at 64 units, and quick to trace while someone drags a slider. */
const detail = 320;

/** A logo a person has chosen. It stays in this browser until they send it themselves. */
export interface Logo {
  /** The name of the file without its ending, as a first idea for a name. */
  readonly name: string;
  /** Set when the logo has a separate name, so the person can choose with or without it. */
  readonly symbol: boolean;
  pixels(symbolOnly: boolean): Pixels;
  /** The same picture for Santorini, on a plain surface it can be seen against. */
  picture(symbolOnly: boolean): Promise<Blob>;
}

export const logoTypes = "image/png,image/jpeg,image/webp,image/gif,image/svg+xml";
const unreadable = "Kunne ikkje lese logoen. Prøv eit PNG-, JPEG-, WebP- eller SVG-bilete.";

async function asDataUrl(file: Blob): Promise<string> {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(unreadable));
    reader.readAsDataURL(file);
  });
}

export async function readLogo(file: File): Promise<Logo> {
  if (file.size > 8 * 1024 * 1024) throw new Error("Vel ein logo på høgst 8 MiB.");
  // The page's own policy allows data addresses for pictures, and an SVG shown as a picture runs nothing.
  const image = new Image();
  image.src = await asDataUrl(file);
  try { await image.decode(); } catch { throw new Error(unreadable); }
  // A drawing without a stated size has none here.
  const width = image.naturalWidth || 300, height = image.naturalHeight || 300;
  const draw = (box: { left: number; top: number; width: number; height: number }, longest: number, surface?: string) => {
    const scale = longest / Math.max(box.width, box.height), canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(box.width * scale)); canvas.height = Math.max(1, Math.round(box.height * scale));
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error(unreadable);
    if (surface) { context.fillStyle = surface; context.fillRect(0, 0, canvas.width, canvas.height); }
    context.imageSmoothingQuality = "high";
    context.drawImage(image, -box.left * scale, -box.top * scale, width * scale, height * scale);
    return { canvas, pixels: () => context.getImageData(0, 0, canvas.width, canvas.height) };
  };
  const whole = { left: 0, top: 0, width, height };
  const first = draw(whole, detail).pixels(), part = findSymbol(first), scale = Math.max(width, height) / detail;
  // A little of the surface comes along, so the symbol's own background is still recognised.
  const margin = part ? Math.max(part.width, part.height) * .04 : 0;
  const symbol = part && { left: (part.left - margin) * scale, top: (part.top - margin) * scale, width: (part.width + margin * 2) * scale, height: (part.height + margin * 2) * scale };
  const box = (symbolOnly: boolean) => symbolOnly && symbol ? symbol : whole;
  return {
    name: file.name.replace(/\.[^.]*$/u, ""), symbol: Boolean(symbol),
    pixels: symbolOnly => box(symbolOnly) === whole ? first : draw(box(symbolOnly), detail).pixels(),
    async picture(symbolOnly) {
      // A white logo would disappear on white.
      let light = 0, seen = 0;
      for (let index = 0; index < first.data.length; index += 4) if (first.data[index + 3]! > 128) { seen++; light += Number(first.data[index]! + first.data[index + 1]! + first.data[index + 2]! > 640); }
      const { canvas } = draw(box(symbolOnly), 512, light > seen * .8 && seen < first.data.length / 4 * .9 ? "#3a3f45" : "#ffffff");
      return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error(unreadable)), "image/png"));
    }
  };
}
