/**
 * Turns a logo into a small drawing with flat colours. Everything here is plain arithmetic on
 * pixels, so the picture never leaves the browser, and the same logo always gives the same drawing.
 */

export interface Pixels { readonly width: number; readonly height: number; readonly data: ArrayLike<number> }
export interface TraceOptions {
  /** The most colours to keep, 1–8. Without it, as many as clearly differ. */
  readonly colours?: number;
  /** 0 keeps small parts, 2 leaves only the large ones. */
  readonly calm?: 0 | 1 | 2;
  /** A rim around the motif. Without it, one is added when the motif would vanish on light or dark. */
  readonly rim?: boolean;
}
export interface Trace {
  readonly svg: string;
  readonly colours: number;
  readonly rim: boolean;
  /** The logo is more like a photo, so flat colours describe it poorly. */
  readonly rough: boolean;
}

type Lab = readonly [number, number, number];
type Point = readonly [number, number];
const canvas = 64;
const outside = 0;
const most = 8;
/** Bytes; the server accepts 16 KiB. */
const largest = 12_000;

const linear = Array.from({ length: 256 }, (_, value) => {
  const part = value / 255;
  return part <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4;
});
/** OKLab: equal distances look equally different, which RGB does not promise. */
function lab(red: number, green: number, blue: number): Lab {
  const r = linear[red]!, g = linear[green]!, b = linear[blue]!;
  const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b);
  const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b);
  const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
  return [.2104542553 * l + .793617785 * m - .0040720468 * s, 1.9779984951 * l - 2.428592205 * m + .4505937099 * s, .0259040371 * l + .7827717662 * m - .808675766 * s];
}
const apart = (a: Lab, b: Lab) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const hex = (red: number, green: number, blue: number) => `#${[red, green, blue].map(value => Math.round(value).toString(16).padStart(2, "0")).join("")}`;

interface Colour { readonly lab: Lab; readonly hex: string; readonly share: number }

/** The surfaces an emoji sits on: Sprøyt's light and dark themes. */
const surfaces = [lab(255, 253, 248), lab(29, 27, 26)] as const;

function neighbours(index: number, width: number, height: number): number[] {
  const x = index % width, found: number[] = [];
  if (x > 0) found.push(index - 1);
  if (x < width - 1) found.push(index + 1);
  if (index >= width) found.push(index - width);
  if (index < width * (height - 1)) found.push(index + width);
  return found;
}

/** A plain field behind the motif is not part of it. */
function background(width: number, height: number, colour: readonly Lab[], solid: Uint8Array): Uint8Array {
  const hidden = Uint8Array.from(solid, value => value ? 0 : 1);
  const frame: number[] = [];
  for (let x = 0; x < width; x++) frame.push(x, (height - 1) * width + x);
  for (let y = 1; y < height - 1; y++) frame.push(y * width, y * width + width - 1);
  const drawn = frame.filter(index => solid[index]);
  if (drawn.length < frame.length * .5) return hidden;
  const field = drawn.map(index => colour[index]!).sort((a, b) => a[0] - b[0])[drawn.length >> 1]!;
  if (drawn.filter(index => apart(colour[index]!, field) < .05).length < drawn.length * .85) return hidden;
  const waiting = drawn.filter(index => apart(colour[index]!, field) < .07);
  for (const index of waiting) hidden[index] = 1;
  while (waiting.length) for (const next of neighbours(waiting.pop()!, width, height)) {
    if (hidden[next] || apart(colour[next]!, field) >= .07) continue;
    hidden[next] = 1; waiting.push(next);
  }
  // A cut-out in one colour that reaches the edges is the motif itself. Without a cut-out it is a blank sheet.
  return hidden.every(Boolean) && !solid.every(Boolean) ? Uint8Array.from(solid, value => value ? 0 : 1) : hidden;
}

/** The colours that describe the calm parts of the motif, largest first. */
function palette(inside: readonly number[], data: ArrayLike<number>, colour: readonly Lab[], limit: number): { colours: Colour[]; error: number } {
  interface Bin { count: number; red: number; green: number; blue: number; lab: Lab }
  const bins = new Map<number, Bin>();
  for (const index of inside) {
    const red = data[index * 4]!, green = data[index * 4 + 1]!, blue = data[index * 4 + 2]!;
    const key = red >> 3 << 10 | green >> 3 << 5 | blue >> 3;
    const bin = bins.get(key) ?? { count: 0, red: 0, green: 0, blue: 0, lab: colour[index]! };
    bin.count++; bin.red += red; bin.green += green; bin.blue += blue; bins.set(key, bin);
  }
  const all = [...bins.values()].map(bin => ({ ...bin, lab: lab(Math.round(bin.red / bin.count), Math.round(bin.green / bin.count), Math.round(bin.blue / bin.count)) }))
    .sort((a, b) => b.count - a.count);
  const nearest = (point: Lab, centres: readonly Lab[]) => centres.reduce((best, centre, index) => apart(point, centre) < apart(point, centres[best]!) ? index : best, 0);
  // Start far apart, so a small but distinct colour gets its own place.
  let centres: Lab[] = [all[0]!.lab];
  while (centres.length < Math.min(most, all.length)) {
    const next = all.reduce((best, bin) => bin.count * Math.min(...centres.map(centre => apart(bin.lab, centre))) ** 2
      > best.count * Math.min(...centres.map(centre => apart(best.lab, centre))) ** 2 ? bin : best);
    if (Math.min(...centres.map(centre => apart(next.lab, centre))) < .02) break;
    centres.push(next.lab);
  }
  interface Cluster { bins: Bin[]; count: number; lab: Lab }
  let clusters: Cluster[] = [];
  const gather = () => {
    clusters = centres.map(centre => ({ bins: [], count: 0, lab: centre }));
    for (const bin of all) { const cluster = clusters[nearest(bin.lab, centres)]!; cluster.bins.push(bin); cluster.count += bin.count; }
    clusters = clusters.filter(cluster => cluster.count).map(cluster => ({ ...cluster,
      lab: [0, 1, 2].map(axis => cluster.bins.reduce((sum, bin) => sum + bin.lab[axis]! * bin.count, 0) / cluster.count) as unknown as Lab }));
    centres = clusters.map(cluster => cluster.lab);
  };
  for (let round = 0; round < 10; round++) gather();
  // Near colours are one colour; after that the least useful pair goes until the limit holds.
  for (;;) {
    let first = 0, second = 0, cost = Infinity, distance = Infinity;
    for (let a = 0; a < clusters.length; a++) for (let b = a + 1; b < clusters.length; b++) {
      const left = clusters[a]!, right = clusters[b]!, gap = apart(left.lab, right.lab), price = gap ** 2 * left.count * right.count / (left.count + right.count);
      const near = gap < .06;
      if (near ? gap >= distance : distance < Infinity || price >= cost) continue;
      first = a; second = b; cost = price; if (near) distance = gap;
    }
    if (!second || (distance === Infinity && clusters.length <= limit)) break;
    const left = clusters[first]!, right = clusters[second]!, count = left.count + right.count;
    clusters[first] = { bins: [...left.bins, ...right.bins], count, lab: left.lab.map((value, axis) => (value * left.count + right.lab[axis]! * right.count) / count) as unknown as Lab };
    clusters.splice(second, 1);
  }
  const error = Math.sqrt(clusters.reduce((sum, cluster) => sum + cluster.bins.reduce((part, bin) => part + bin.count * apart(bin.lab, cluster.lab) ** 2, 0), 0) / inside.length);
  return { error, colours: clusters.sort((a, b) => b.count - a.count).map(cluster => {
    // A brand colour stays exact; a shaded area gets its average.
    const main = cluster.bins.reduce((best, bin) => bin.count > best.count ? bin : best);
    const from = main.count > cluster.count * .35 ? [main] : cluster.bins;
    const count = from.reduce((sum, bin) => sum + bin.count, 0);
    const [red, green, blue] = (["red", "green", "blue"] as const).map(part => from.reduce((sum, bin) => sum + bin[part], 0) / count) as [number, number, number];
    return { lab: lab(Math.round(red), Math.round(green), Math.round(blue)), hex: hex(red, green, blue), share: cluster.count / inside.length };
  }) };
}

/** Gives every pixel a colour number. Blurred edges take the side they are nearest. */
function label(width: number, height: number, colour: readonly Lab[], hidden: Uint8Array, calmly: Uint8Array, colours: readonly Colour[]): Uint8Array {
  const labels = new Uint8Array(width * height).fill(255);
  let edge: number[] = [];
  for (let index = 0; index < labels.length; index++) {
    if (hidden[index]) labels[index] = outside;
    else if (calmly[index]) labels[index] = 1 + colours.reduce((best, item, at) => apart(colour[index]!, item.lab) < apart(colour[index]!, colours[best]!.lab) ? at : best, 0);
    else edge.push(index);
  }
  while (edge.length) {
    const found = edge.map(index => {
      let best = 255, distance = Infinity;
      for (const next of neighbours(index, width, height)) {
        if (labels[next] === 255) continue;
        const there = labels[next] === outside ? colour[next]! : colours[labels[next]! - 1]!.lab;
        // Beside nothing at all, a visible pixel belongs to the motif.
        const gap = labels[next] === outside && !Number.isFinite(there[0]) ? 9 : apart(colour[index]!, there);
        if (gap < distance) { distance = gap; best = labels[next]!; }
      }
      return best;
    });
    let changed = false;
    edge.forEach((index, at) => { if (found[at] !== 255) { labels[index] = found[at]!; changed = true; } });
    if (!changed) { for (const index of edge) labels[index] = 1; break; }
    edge = edge.filter((_, at) => found[at] === 255);
  }
  return labels;
}

/** Parts too small to see at reading size give way to what surrounds them. */
function calmDown(labels: Uint8Array, width: number, height: number, smallest: number): void {
  for (let round = 0; round < 2; round++) {
    const seen = new Uint8Array(labels.length);
    for (let start = 0; start < labels.length; start++) {
      if (seen[start]) continue;
      const own = labels[start]!, part = [start], around = new Map<number, number>();
      seen[start] = 1;
      for (let at = 0; at < part.length; at++) for (const next of neighbours(part[at]!, width, height)) {
        if (labels[next] !== own) around.set(labels[next]!, (around.get(labels[next]!) ?? 0) + 1);
        else if (!seen[next]) { seen[next] = 1; part.push(next); }
      }
      if (part.length >= smallest || !around.size) continue;
      const other = [...around].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]![0];
      for (const index of part) labels[index] = other;
    }
  }
}

interface Box { left: number; right: number; top: number; bottom: number }
function extent(labels: Uint8Array, width: number): Box {
  const box = { left: Infinity, right: -1, top: Infinity, bottom: -1 };
  labels.forEach((value, index) => {
    if (value === outside) return;
    const x = index % width, y = Math.floor(index / width);
    box.left = Math.min(box.left, x); box.right = Math.max(box.right, x); box.top = Math.min(box.top, y); box.bottom = Math.max(box.bottom, y);
  });
  return box;
}

/** A name set beside or below a symbol cannot be read at 20 pixels. Finds the symbol when the two are clearly apart. */
function symbolIn(labels: Uint8Array, width: number, box: Box): Box | undefined {
  const proportion = ({ left, right, top, bottom }: Box) => (right - left + 1) / (bottom - top + 1);
  for (const across of [true, false]) {
    const [from, to, low, high] = across ? [box.left, box.right, box.top, box.bottom] : [box.top, box.bottom, box.left, box.right];
    const tall = box.bottom - box.top + 1, gap = Math.max(4, tall * (across ? .12 : .04));
    const filled = (at: number) => { for (let other = low; other <= high; other++) if (labels[across ? other * width + at : at * width + other]) return true; return false; };
    const parts: [number, number][] = [];
    for (let at = from, empty = Infinity; at <= to; at++) {
      if (!filled(at)) { empty++; continue; }
      if (empty >= gap) parts.push([at, at]); else parts.at(-1)![1] = at;
      empty = 0;
    }
    if (parts.length < 2) continue;
    const boxes = parts.map(([start, end]) => {
      const only = new Uint8Array(labels.length);
      for (let at = start; at <= end; at++) for (let other = low; other <= high; other++) { const index = across ? other * width + at : at * width + other; only[index] = labels[index]!; }
      return extent(only, width);
    });
    const symbol = boxes.reduce((best, item) => item.bottom - item.top > best.bottom - best.top ? item : best);
    // Anything but a line of text beside it, such as the sun over a mountain, belongs to the motif.
    if (proportion(symbol) > .5 && proportion(symbol) < 1.8 && boxes.every(item => item === symbol || proportion(item) > 2)) return symbol;
  }
  return undefined;
}

/** Two light passes round the pixel steps without moving the edge. */
function soften(mask: Float32Array, width: number, height: number): Float32Array {
  let from = mask;
  for (const step of [1, width, 1, width]) {
    const into = new Float32Array(from.length);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const index = y * width + x, at = step === 1 ? x : y, end = (step === 1 ? width : height) - 1;
      into[index] = (from[index]! * 2 + (at > 0 ? from[index - step]! : 0) + (at < end ? from[index + step]! : 0)) / 4;
    }
    from = into;
  }
  return from;
}

/** Closed outlines around everything above one half. The mask needs an empty frame. */
function outlines(field: Float32Array, width: number, height: number): Point[][] {
  // Every cell joins the crossings on its sides, keeping the filled side on the same hand.
  const next = new Map<number, number>(), place = new Map<number, Point>();
  const side = (x: number, y: number, down: boolean): number => {
    const key = (y * width + x) * 2 + Number(down);
    if (!place.has(key)) {
      const a = field[y * width + x]!, b = field[down ? (y + 1) * width + x : y * width + x + 1]!, part = (.5 - a) / (b - a);
      place.set(key, down ? [x, y + part] : [x + part, y]);
    }
    return key;
  };
  for (let y = 0; y < height - 1; y++) for (let x = 0; x < width - 1; x++) {
    const a = field[y * width + x]! > .5, b = field[y * width + x + 1]! > .5, c = field[(y + 1) * width + x + 1]! > .5, d = field[(y + 1) * width + x]! > .5;
    if (a === b && b === c && c === d) continue;
    const top = () => side(x, y, false), right = () => side(x + 1, y, true), bottom = () => side(x, y + 1, false), left = () => side(x, y, true);
    // Leaves through the side where filled turns to empty, clockwise.
    if (a && !b) next.set(top(), c ? (d ? right() : left()) : d ? bottom() : left());
    if (b && !c) next.set(right(), d ? (a ? bottom() : top()) : a ? left() : top());
    if (c && !d) next.set(bottom(), a ? (b ? left() : right()) : b ? top() : right());
    if (d && !a) next.set(left(), b ? (c ? top() : bottom()) : c ? right() : bottom());
  }
  const lines: Point[][] = [];
  while (next.size) {
    const start = next.keys().next().value!, line: Point[] = [];
    let at: number | undefined = start;
    while (at !== undefined && next.has(at)) { line.push(place.get(at)!); const to: number = next.get(at)!; next.delete(at); at = to; }
    if (line.length > 2) lines.push(line);
  }
  return lines;
}

/** Keeps the points that matter for the shape. */
function simplify(line: readonly Point[], tolerance: number): Point[] {
  // A closed line is cut at its two points farthest apart, so no corner is lost to the cut.
  const far = (from: Point) => line.reduce((best, point, index) => Math.hypot(point[0] - from[0], point[1] - from[1]) > Math.hypot(line[best]![0] - from[0], line[best]![1] - from[1]) ? index : best, 0);
  const first = far(line[0]!), second = far(line[first]!);
  const turned = [...line.slice(first), ...line.slice(0, first), line[first]!], middle = (second - first + line.length) % line.length;
  const keep = new Uint8Array(turned.length); keep[0] = keep[middle] = keep[turned.length - 1] = 1;
  const parts: [number, number][] = [[0, middle], [middle, turned.length - 1]];
  while (parts.length) {
    const [from, to] = parts.pop()!, a = turned[from]!, b = turned[to]!, length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let worst = 0, distance = tolerance;
    for (let index = from + 1; index < to; index++) {
      const point = turned[index]!;
      const gap = length ? Math.abs((b[0] - a[0]) * (a[1] - point[1]) - (a[0] - point[0]) * (b[1] - a[1])) / length : Math.hypot(point[0] - a[0], point[1] - a[1]);
      if (gap > distance) { distance = gap; worst = index; }
    }
    if (worst) { keep[worst] = 1; parts.push([from, worst], [worst, to]); }
  }
  return turned.filter((_, index) => keep[index] && index < turned.length - 1);
}

const compact = (value: number) => String(Math.round(value * 10) / 10).replace(/^(-?)0\./u, "$1.").replace(/^-0$/u, "0");
function draw(lines: readonly Point[][], fit: (point: Point) => Point): string {
  return lines.map(line => {
    // Steps are measured from the rounded position, so rounding never adds up.
    let at: Point = [0, 0], path = "", steps = 0;
    line.map(fit).forEach((point, index) => {
      const to: Point = [Math.round(point[0] * 10) / 10, Math.round(point[1] * 10) / 10], x = compact(to[0] - at[0]), y = compact(to[1] - at[1]);
      if (index && x === "0" && y === "0") return;
      path += index ? `${!steps++ ? "l" : x.startsWith("-") ? "" : " "}${x}${y.startsWith("-") ? "" : " "}${y}` : `M${compact(to[0])} ${compact(to[1])}`;
      at = to;
    });
    return `${path}z`;
  }).join("");
}

/** An empty frame gives every outline a way around the motif, and room for the rim. */
const pad = 14;
const nothing: Lab = [NaN, NaN, NaN];
function read(pixels: Pixels) {
  const width = pixels.width + pad * 2, height = pixels.height + pad * 2, size = width * height;
  const data = new Uint8ClampedArray(size * 4), known = new Map<number, Lab>();
  const colour = new Array<Lab>(size).fill(nothing), hidden = new Uint8Array(size).fill(1);
  const own = Array.from({ length: pixels.width * pixels.height }, (_, index): Lab => {
    const at = (Math.floor(index / pixels.width) + pad) * width + index % pixels.width + pad;
    const [red, green, blue, alpha] = [0, 1, 2, 3].map(part => data[at * 4 + part] = pixels.data[index * 4 + part]!) as [number, number, number, number];
    if (alpha < 128) return nothing;
    const key = red << 16 | green << 8 | blue;
    if (!known.has(key)) known.set(key, lab(red, green, blue));
    return colour[at] = known.get(key)!;
  });
  background(pixels.width, pixels.height, own, Uint8Array.from(own, value => Number(value !== nothing)))
    .forEach((value, index) => { hidden[(Math.floor(index / pixels.width) + pad) * width + index % pixels.width + pad] = value; });
  return { width, height, size, data, colour, hidden };
}

/** Where the symbol is, in the picture's own pixels, when the logo has a name beside or below it. */
export function findSymbol(pixels: Pixels): { left: number; top: number; width: number; height: number } | undefined {
  const { width, height, size, hidden } = read(pixels), shape = Uint8Array.from(hidden, value => value ? 0 : 1);
  calmDown(shape, width, height, Math.round(size * .0002));
  const whole = extent(shape, width), found = whole.right < 0 ? undefined : symbolIn(shape, width, whole);
  return found && { left: found.left - pad, top: found.top - pad, width: found.right - found.left + 1, height: found.bottom - found.top + 1 };
}

/** `null` when there is nothing to draw, such as an empty picture. */
export function traceEmoji(pixels: Pixels, options: TraceOptions = {}): Trace | null {
  const { width, height, size, data, colour, hidden } = read(pixels);
  const inside: number[] = [];
  for (let index = 0; index < size; index++) if (!hidden[index]) inside.push(index);
  if (inside.length < 24) return null;
  const calmly = new Uint8Array(size);
  for (const index of inside) calmly[index] = Number(neighbours(index, width, height).every(next => !hidden[next] && apart(colour[index]!, colour[next]!) < .045));
  const calmPixels = inside.filter(index => calmly[index]);
  const { colours: every, error } = palette(calmPixels.length > inside.length * .2 ? calmPixels : inside, data, colour, Math.min(most, Math.max(1, options.colours ?? most)));
  const colours = options.colours === undefined && every.some(item => item.share >= .01) ? every.filter(item => item.share >= .01) : every;
  const labels = label(width, height, colour, hidden, calmly, colours);
  calmDown(labels, width, height, Math.round(size * [.00015, .0005, .0016][options.calm ?? 1]!));

  const box = extent(labels, width);
  if (box.right < 0) return null;
  const areas = new Array<number>(colours.length + 1).fill(0);
  for (const value of labels) areas[value]!++;

  // The outer edge decides whether the motif shows on both light and dark.
  const border: Lab[] = [];
  labels.forEach((value, index) => { if (value && neighbours(index, width, height).some(next => !labels[next])) border.push(colours[value - 1]!.lab); });
  const vanishes = surfaces.map(surface => border.filter(item => apart(item, surface) < .22).length / border.length);
  const rim = options.rim ?? Math.max(...vanishes) > .4;

  const span = Math.max(box.right - box.left + 1, box.bottom - box.top + 1), room = canvas - 4 - (rim ? 5 : 0), scale = room / span;
  const centre: Point = [(box.left + box.right) / 2, (box.top + box.bottom) / 2];
  const fit = ([x, y]: Point): Point => [(x - centre[0]) * scale + canvas / 2, (y - centre[1]) * scale + canvas / 2];

  const order = colours.map((_, index) => index + 1).filter(value => areas[value]).sort((a, b) => areas[b]! - areas[a]!);
  const layers = order.map((value, level) => {
    const mask = Float32Array.from(labels, item => Number(item === value));
    // Each colour continues a little under the ones above it, so no gap shows between them.
    const above = new Set(order.slice(level + 1));
    for (let step = 0; step < 2 && above.size; step++) {
      const reach: number[] = [];
      mask.forEach((filled, index) => { if (!filled && above.has(labels[index]!) && neighbours(index, width, height).some(next => mask[next])) reach.push(index); });
      for (const index of reach) mask[index] = 1;
    }
    return { fill: colours[value - 1]!.hex, lines: outlines(soften(mask, width, height), width, height) };
  });
  if (rim) {
    const reach = Math.min(2.4 / scale, pad - 3), distance = new Float32Array(size).fill(1e6);
    labels.forEach((value, index) => { if (value) distance[index] = 0; });
    const near = (index: number, steps: readonly (readonly [number, number])[]) => { for (const [step, cost] of steps) { const from = distance[index + step]; if (from !== undefined && from + cost < distance[index]!) distance[index] = from + cost; } };
    for (let index = 0; index < size; index++) near(index, [[-1, 1], [-width, 1], [-width - 1, 1.414], [-width + 1, 1.414]]);
    for (let index = size - 1; index >= 0; index--) near(index, [[1, 1], [width, 1], [width + 1, 1.414], [width - 1, 1.414]]);
    const light = border.reduce((sum, item) => sum + item[0], 0) / border.length;
    layers.unshift({ fill: light > .62 ? "#2b2723" : "#fffaf0", lines: outlines(soften(Float32Array.from(distance, value => Number(value <= reach)), width, height), width, height) });
  }

  let svg = "";
  for (let tolerance = .12 / scale; ; tolerance *= 1.5) {
    svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${canvas} ${canvas}">${layers.map(({ fill, lines }) => {
      const path = draw(lines.map(line => simplify(line, tolerance)).filter(line => line.length > 2), fit);
      return path && `<path fill="${fill}" fill-rule="evenodd" d="${path}"/>`;
    }).join("")}</svg>`;
    if (svg.length <= largest || tolerance > 2 / scale) break;
  }
  return svg.includes("<path") ? { svg, colours: order.length, rim, rough: error > .06 } : null;
}
