import type { HttpClient } from "./api";
import { isRecord } from "./types";

export interface CircleEmoji {
  readonly id: string;
  readonly name: string;
  readonly words: string;
  /** A data address for an image element. The drawing itself is never placed in the page. */
  readonly image: string;
  /** Usable in every circle, in Felles and in direct messages. */
  readonly shared: boolean;
  /** False for one that another circle has shared. */
  readonly own: boolean;
  readonly createdBy: string | null;
  readonly createdByName: string | null;
  readonly createdAt: string;
}
/** Stands for no circle: Felles and direct messages, where only the shared emojis are found. */
export const everywhere = "";
export interface CircleEmojis {
  readonly circleId: string;
  readonly ready: boolean;
  readonly error: string;
  readonly emojis: readonly CircleEmoji[];
  /** Whether Santorini can draw and suggest names here. */
  readonly assistant: boolean;
}

const nameRule = "[\\p{Alphabetic}][\\p{Alphabetic}\\p{N}_-]{1,23}";
/** `:name:` as it stands in a message. A time such as 10:30:45 has no letter in the right place. */
export const emojiNames = new RegExp(`(?<![\\p{Alphabetic}\\p{N}_/]):(${nameRule}):(?![\\p{Alphabetic}\\p{N}_/])`, "gu");
const whole = new RegExp(`^:(${nameRule}):$`, "u");
export const emojiName = (emoji: string): string | undefined => whole.exec(emoji)?.[1];

/** What someone types becomes a name everybody can type back. */
export function tidyEmojiName(text: string): string {
  const name = text.normalize("NFC").toLocaleLowerCase("nn").replace(/[^\p{Alphabetic}\p{N}_-]+/gu, "-").replace(/^[^\p{Alphabetic}]+/u, "");
  return [...name].slice(0, 24).join("");
}
/** The same rule as the server, so a problem is shown before anything is sent. */
export const validEmojiName = (name: string): boolean => new RegExp(`^${nameRule}$`, "u").test(name) && name === name.toLocaleLowerCase("nn")
  && new TextEncoder().encode(name).length <= 30;

export const drawingAddress = (svg: string): string => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

const text = (value: unknown): value is string => typeof value === "string";
function decode(value: unknown): CircleEmoji {
  if (!isRecord(value) || ![value.id, value.name, value.words, value.svg, value.created_at].every(text)) throw new Error("Ugyldig emoji frå tenaren.");
  return { id: value.id as string, name: value.name as string, words: value.words as string, image: drawingAddress(value.svg as string),
    shared: value.shared === true, own: value.own !== false,
    createdBy: text(value.created_by) ? value.created_by : null, createdByName: text(value.created_by_name) ? value.created_by_name : null, createdAt: value.created_at as string };
}

const none: readonly CircleEmoji[] = [];
const byName = (left: CircleEmoji, right: CircleEmoji) => left.name.localeCompare(right.name, "nn");

/** What can be used in each circle: its own emojis and the shared ones. They are fetched when one of the circle's channels is opened, and again when an unknown name appears. */
export class CircleEmojiStore {
  private owner: string | null = null;
  private sets = new Map<string, CircleEmojis>();
  private fetchedAt = new Map<string, number>();
  private loading = new Map<string, Promise<void>>();
  private missed = new Set<string>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly http: HttpClient, private readonly currentOwner: () => string | null, private readonly epoch: () => number,
    private readonly now: () => number = Date.now) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  get(circleId: string): CircleEmojis {
    this.current();
    let set = this.sets.get(circleId);
    if (!set) this.sets.set(circleId, set = { circleId, ready: false, error: "", emojis: none, assistant: false });
    return set;
  }

  /** At most once a minute, unless someone asks. */
  refresh(circleId: string, force = false): Promise<void> {
    const owner = this.current();
    if (!owner) return Promise.resolve();
    const running = this.loading.get(circleId);
    if (running) return running;
    if (!force && this.now() - (this.fetchedAt.get(circleId) ?? -Infinity) < 60_000) return Promise.resolve();
    this.fetchedAt.set(circleId, this.now());
    const load = this.http.json(this.path(circleId), value => {
      if (!isRecord(value) || !Array.isArray(value.emojis)) throw new Error("Ugyldig emojiliste frå tenaren.");
      return { emojis: value.emojis.map(decode).sort(byName), assistant: value.assistant === true };
    }, { headers: this.headers(owner) }, this.fence(owner)).then(
      found => this.change(owner, circleId, { ...found, ready: true, error: "" }),
      () => this.change(owner, circleId, { error: "Kunne ikkje hente emojiane." })
    ).finally(() => { if (this.loading.get(circleId) === load) this.loading.delete(circleId); });
    this.loading.set(circleId, load);
    return load;
  }

  /** Someone may have used an emoji made after the last fetch. Each unknown name asks once. */
  miss(circleId: string, name: string): void {
    this.current();
    const key = `${circleId} ${name}`;
    if (this.missed.has(key) || !this.get(circleId).ready) return;
    this.missed.add(key);
    // An answer already on its way may be from before the emoji was made.
    void (this.loading.get(circleId) ?? Promise.resolve()).then(() => {
      if (!this.get(circleId).emojis.some(item => item.name === name)) return this.refresh(circleId, true);
    });
  }

  async create(circleId: string, name: string, words: string, svg: string, shared: boolean): Promise<CircleEmoji> {
    const owner = this.required();
    const made = await this.http.json(this.path(circleId), decode, { method: "POST", headers: { ...this.headers(owner), "content-type": "application/json" },
      body: JSON.stringify({ name, words, svg, shared }) }, this.fence(owner));
    this.put(owner, circleId, made);
    return made;
  }

  /** Lends an emoji to everyone, or takes it back to its circle. */
  async share(circleId: string, id: string, shared: boolean): Promise<void> {
    const owner = this.required();
    this.put(owner, circleId, await this.http.json(`${this.path(circleId)}/${encodeURIComponent(id)}`, decode, { method: "PATCH",
      headers: { ...this.headers(owner), "content-type": "application/json" }, body: JSON.stringify({ shared }) }, this.fence(owner)));
  }

  async remove(circleId: string, id: string): Promise<void> {
    const owner = this.required();
    await this.http.empty(`${this.path(circleId)}/${encodeURIComponent(id)}`, { method: "DELETE", headers: this.headers(owner) }, this.fence(owner));
    this.outdate(circleId);
    this.change(owner, circleId, { emojis: this.get(circleId).emojis.filter(item => item.id !== id) });
  }

  /** Sends the picture to Santorini, which draws it with a few flat shapes. */
  draw(circleId: string, picture: Blob, signal: AbortSignal): Promise<string> {
    return this.ask(circleId, "drawing", picture, signal, value => {
      if (!isRecord(value) || !text(value.svg)) throw new Error("Ugyldig teikning frå tenaren.");
      return value.svg;
    });
  }

  suggest(circleId: string, picture: Blob, signal: AbortSignal): Promise<{ name: string; words: string }> {
    return this.ask(circleId, "suggestion", picture, signal, value => {
      if (!isRecord(value) || !text(value.name) || !text(value.words)) throw new Error("Ugyldig namneforslag frå tenaren.");
      return { name: value.name, words: value.words };
    });
  }

  private ask<T>(circleId: string, what: string, picture: Blob, signal: AbortSignal, read: (value: unknown) => T): Promise<T> {
    const owner = this.required();
    return this.http.json(`${this.path(circleId)}/${what}`, read, { method: "POST", headers: { ...this.headers(owner), "content-type": "image/png" }, body: picture, signal }, this.fence(owner));
  }

  private put(owner: string, circleId: string, item: CircleEmoji): void {
    this.outdate(circleId);
    this.change(owner, circleId, { emojis: [...this.get(circleId).emojis.filter(other => other.id !== item.id), item].sort(byName) });
  }
  /** A shared emoji is in every other set too. Those are fetched again when they are next opened. */
  private outdate(circleId: string): void {
    for (const other of [...this.fetchedAt.keys()]) if (other !== circleId) this.fetchedAt.delete(other);
    this.missed.clear();
  }

  private path(circleId: string): string { return circleId === everywhere ? "/api/v1/emojis" : `/api/v1/circles/${encodeURIComponent(circleId)}/emojis`; }
  private headers(owner: string) { return { "x-sproyt-account": owner }; }
  private fence(owner: string) { const generation = this.epoch(); return () => this.currentOwner() === owner && this.epoch() === generation; }
  private required(): string {
    const owner = this.current();
    if (!owner) throw new Error("Logg inn på nytt.");
    return owner;
  }

  private current(): string | null {
    const owner = this.currentOwner();
    if (owner !== this.owner) { this.owner = owner; this.sets = new Map(); this.fetchedAt = new Map(); this.loading = new Map(); this.missed = new Set(); }
    return owner;
  }

  private change(owner: string, circleId: string, change: Partial<CircleEmojis>): void {
    if (this.current() !== owner) return;
    this.sets.set(circleId, { ...this.get(circleId), ...change });
    for (const listener of [...this.listeners]) listener();
  }
}
