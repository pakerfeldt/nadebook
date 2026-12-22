// CS2's crosshair codes (Settings, Game, Crosshair, Share): "CS" and 44 characters since the update of
// 30 September 2026. The older CSGO-xxxxx-... codes no longer work in CS2 either.

/** A crosshair as the server stores it: whole numbers (alphas and ratio in percent) and on/off. */
export interface Crosshair {
  r: number; g: number; b: number; a: number;
  gap: number; length: number; thickness: number;
  dot: boolean;
  /** 0 none, 1 all around, 2 only at the top and left */
  outline: number;
  /** 0 dynamic cross, 1 dynamic circle, 2 dynamic cross (legacy), 3 static circle, 4 static cross, 5 static cross with shot feedback, 6 dot only, 7 dynamic quad, 8 static square, 9 static quad */
  style: number;
  outlineR: number; outlineG: number; outlineB: number; outlineA: number;
  tShape: boolean; recoil: boolean;
  spreadLimit: number; splitDistance: number; splitInner: number; splitOuter: number; splitRatio: number;
  /** The sizes are pixels on a screen this high. */
  screenHeight: number;
}

const CHARS = 'ABCDEFGHJKLMNOPQRSTUVWXYZabcdefhijkmnopqrstuvwxyz23456789';

/** Throws an error with a short message for the user when the code is no good. */
export function readCrosshairCode(text: string): Crosshair {
  const code = text.trim();
  if (/^CSGO-/i.test(code)) throw new Error('Old code. Copy a new one from CS2.');
  if (!new RegExp(`^CS[${CHARS}]{44}$`).test(code)) throw new Error('Not a crosshair code.');
  let n = 0n;
  for (const c of [...code.slice(2)].reverse()) n = n * 57n + BigInt(CHARS.indexOf(c));
  const x = n.toString(16).padStart(64, '0');
  const y = Array.from({ length: x.length / 2 }, (_, i) => parseInt(x.slice(2 * i, 2 * i + 2), 16));
  const height = y[2] | (y[3] << 8);
  if (y.length !== 32 || y[0] !== y.slice(1).reduce((s, v) => s + v, 0) % 256 || !height) throw new Error('Not a crosshair code.');
  if (y[1] !== 1) throw new Error('This kind of code is not supported yet.');
  const bits = y[18] | (y[19] << 8) | (y[20] << 16) | (y[21] << 24);
  return {
    r: y[5], g: y[6], b: y[7], a: y[8],
    gap: Math.max(-3840, Math.min(3840, ((y[14] | (y[15] << 8)) << 16) >> 16)),
    length: y[16], thickness: Math.min(y[13] & 63, 32),
    dot: !!(y[4] & 64), outline: Math.min(y[13] >> 6, 2), style: Math.min(y[4] & 31, 9),
    outlineR: y[9], outlineG: y[10], outlineB: y[11], outlineA: y[12],
    tShape: !!(y[4] & 128), recoil: !!(y[4] & 32),
    spreadLimit: y[17], splitDistance: bits & 127,
    splitInner: Math.min((bits >> 7) & 127, 100), splitOuter: Math.min((bits >> 14) & 127, 70) + 30, splitRatio: Math.min((bits >> 21) & 127, 100),
    screenHeight: Math.max(height, 240),
  };
}
