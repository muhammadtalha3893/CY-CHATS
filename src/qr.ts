// Pure client-side ISO/IEC 18004 QR Code SVG generator (Versions 1–10, Byte mode, ECC Level L)
// Zero external QR services or network requests.

interface VersionSpec {
  ver: number;
  totalData: number;
  ecPerBlock: number;
  blocks: number[];
  align: number[];
  verInfo?: number;
}

const VERSION_SPECS: VersionSpec[] = [
  { ver: 1, totalData: 19, ecPerBlock: 7, blocks: [19], align: [] },
  { ver: 2, totalData: 34, ecPerBlock: 10, blocks: [34], align: [6, 18] },
  { ver: 3, totalData: 55, ecPerBlock: 15, blocks: [55], align: [6, 22] },
  { ver: 4, totalData: 80, ecPerBlock: 20, blocks: [80], align: [6, 26] },
  { ver: 5, totalData: 108, ecPerBlock: 26, blocks: [108], align: [6, 30] },
  { ver: 6, totalData: 136, ecPerBlock: 18, blocks: [68, 68], align: [6, 34] },
  { ver: 7, totalData: 156, ecPerBlock: 20, blocks: [78, 78], align: [6, 22, 38], verInfo: 0x07c94 },
  { ver: 8, totalData: 194, ecPerBlock: 24, blocks: [97, 97], align: [6, 24, 42], verInfo: 0x085bc },
  { ver: 9, totalData: 232, ecPerBlock: 30, blocks: [116, 116], align: [6, 26, 46], verInfo: 0x09a99 },
  { ver: 10, totalData: 274, ecPerBlock: 18, blocks: [68, 68, 69, 69], align: [6, 28, 50], verInfo: 0x0a4d3 },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function computeFormatBits(eccLevelBits: number, mask: number): number {
  const data = ((eccLevelBits & 0x03) << 3) | (mask & 0x07);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function scorePenalty(grid: boolean[][]): number {
  const n = grid.length;
  let score = 0;

  for (let r = 0; r < n; r++) {
    let runLen = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r][c] === grid[r][c - 1]) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c++) {
    let runLen = 1;
    for (let r = 1; r < n; r++) {
      if (grid[r][c] === grid[r - 1][c]) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r][c];
      if (grid[r][c + 1] === v && grid[r + 1][c] === v && grid[r + 1][c + 1] === v) {
        score += 3;
      }
    }
  }

  let dark = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (grid[r][c]) dark++;
    }
  }
  const total = n * n;
  const k = Math.floor(Math.abs(dark * 20 - total * 10) / total);
  score += k * 10;

  return score;
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);

  let spec: VersionSpec | null = null;
  for (const candidate of VERSION_SPECS) {
    const countBits = candidate.ver <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + bytes.length * 8;
    if (neededBits <= candidate.totalData * 8) {
      spec = candidate;
      break;
    }
  }
  if (!spec) {
    throw new Error('QR payload exceeds supported Version 10 capacity.');
  }

  const countBits = spec.ver <= 9 ? 8 : 16;
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  pushBits(0b0100, 4);
  pushBits(bytes.length, countBits);
  for (const b of bytes) pushBits(b, 8);

  const capacityBits = spec.totalData * 8;
  const terminator = Math.min(4, capacityBits - bits.length);
  pushBits(0, terminator);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = new Uint8Array(spec.totalData);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    dataBytes[byteIdx++] = v;
  }
  let padToggle = true;
  while (byteIdx < spec.totalData) {
    dataBytes[byteIdx++] = padToggle ? 0xec : 0x11;
    padToggle = !padToggle;
  }

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (const blockLen of spec.blocks) {
    const slice = dataBytes.slice(offset, offset + blockLen);
    offset += blockLen;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeRemainder(slice, spec.ecPerBlock));
  }

  const interleaved: number[] = [];
  const maxDataLen = Math.max(...spec.blocks);
  for (let col = 0; col < maxDataLen; col++) {
    for (const blk of dataBlocks) {
      if (col < blk.length) interleaved.push(blk[col]);
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (const ec of ecBlocks) {
      interleaved.push(ec[col]);
    }
  }

  const size = 17 + 4 * spec.ver;
  const modules: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));

  const setFunction = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark;
    isFunc[r][c] = true;
  };

  const placeFinder = (topR: number, leftC: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = topR + dr;
        const c = leftC + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunction(r, c, inOuter && (onBorder || inCenter));
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  for (const ar of spec.align) {
    for (const ac of spec.align) {
      const overlapsFinder =
        (ar < 9 && ac < 9) || (ar < 9 && ac > size - 10) || (ar > size - 10 && ac < 9);
      if (overlapsFinder) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunction(ar + dr, ac + dc, dist !== 1);
        }
      }
    }
  }

  for (let i = 8; i < size - 8; i++) {
    if (!isFunc[6][i]) setFunction(6, i, i % 2 === 0);
    if (!isFunc[i][6]) setFunction(i, 6, i % 2 === 0);
  }

  setFunction(4 * spec.ver + 9, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8][i]) setFunction(8, i, false);
    if (!isFunc[i][8]) setFunction(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    if (!isFunc[8][size - 1 - i]) setFunction(8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i++) {
    if (!isFunc[size - 1 - i][8]) setFunction(size - 1 - i, 8, false);
  }

  if (spec.ver >= 7 && spec.verInfo !== undefined) {
    for (let i = 0; i < 18; i++) {
      const bit = ((spec.verInfo >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunction(a, b, bit);
      setFunction(b, a, bit);
    }
  }

  const allBits: boolean[] = [];
  for (const byte of interleaved) {
    for (let i = 7; i >= 0; i--) allBits.push(((byte >>> i) & 1) === 1);
  }

  let bitCursor = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = right - dc;
        if (!isFunc[r][c]) {
          modules[r][c] = bitCursor < allBits.length ? allBits[bitCursor++] : false;
        }
      }
    }
    upward = !upward;
  }

  const writeFormatInfo = (target: boolean[][], mask: number) => {
    const fmt = computeFormatBits(0b01, mask);
    for (let i = 0; i <= 5; i++) target[i][8] = ((fmt >>> i) & 1) === 1;
    target[7][8] = ((fmt >>> 6) & 1) === 1;
    target[8][8] = ((fmt >>> 7) & 1) === 1;
    target[8][7] = ((fmt >>> 8) & 1) === 1;
    for (let i = 9; i <= 14; i++) target[8][14 - i] = ((fmt >>> i) & 1) === 1;

    for (let i = 0; i <= 7; i++) target[8][size - 1 - i] = ((fmt >>> i) & 1) === 1;
    for (let i = 8; i <= 14; i++) target[size - 15 + i][8] = ((fmt >>> i) & 1) === 1;
  };

  let bestGrid: boolean[][] | null = null;
  let bestScore = Infinity;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row, r) =>
      row.map((val, c) => (!isFunc[r][c] && maskBit(mask, r, c) ? !val : val))
    );
    writeFormatInfo(candidate, mask);
    const penalty = scorePenalty(candidate);
    if (penalty < bestScore) {
      bestScore = penalty;
      bestGrid = candidate;
    }
  }

  return bestGrid!;
}

export function renderQrSvg(text: string): string {
  const matrix = encodeQrMatrix(text);
  const quiet = 4;
  const n = matrix.length;
  const viewSize = n + quiet * 2;
  let paths = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) {
        paths += `M${c + quiet},${r + quiet}h1v1h-1z`;
      }
    }
  }
  return `<svg class="qr" viewBox="0 0 ${viewSize} ${viewSize}" role="img" aria-label="Scan this QR code with your authenticator app"><rect width="${viewSize}" height="${viewSize}" style="fill:var(--qr-bg)"/><path d="${paths}" style="fill:var(--qr-fg)"/></svg>`;
}
