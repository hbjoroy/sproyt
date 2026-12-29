import type { HttpClient } from "./api";
import type { SavedEmojiApi } from "./saved-emojis";

/** The same four for everyone, so the place can be learned. */
export const steadyEmoji = ["👍", "❤️", "🔥", "😂"] as const;
const starters = ["🎉", "😮", "🙏"] as const;
const halfLife = 14 * 86_400_000;
/** A new favourite must lead by half a use, so two equally used emojis never trade places. */
const lead = .5;

interface Use { readonly emoji: string; readonly points: number; readonly usedAt: number }
interface Memory { uses: readonly Use[]; pins: readonly string[]; places: readonly string[] }
const storedAt = (owner: string) => `sproyt.account.v1.${encodeURIComponent(owner)}.emoji`;
const nothing: Memory = { uses: [], pins: [], places: [] };

const texts = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
function decodeUses(value: unknown): readonly Use[] {
  if (!Array.isArray(value)) throw new Error("Ugyldig emoji-bruk frå tenaren.");
  return value.map(item => {
    const usedAt = Date.parse(item?.used_at);
    if (typeof item?.emoji !== "string" || typeof item.points !== "number" || !Number.isFinite(usedAt)) throw new Error("Ugyldig emoji-bruk frå tenaren.");
    return { emoji: item.emoji, points: item.points, usedAt };
  });
}

/**
 * What one account uses most. The account keeps it, so phone and computer agree; this browser keeps
 * a copy, so the picker never has to wait or move something after it has opened.
 */
export class PersonalEmoji {
  private owner: string | null = null;
  private memory: Memory = nothing;
  private turn = 0;
  private fetchedAt = -Infinity;

  constructor(private readonly http: HttpClient, private readonly saved: SavedEmojiApi,
    private readonly currentOwner: () => string | null, private readonly now: () => number = Date.now) {}

  /** Ask the account again. The answer is used the next time a picker opens. */
  refresh(): void {
    const owner = this.current();
    if (!owner || this.now() - this.fetchedAt < 60_000) return;
    this.fetchedAt = this.now();
    void this.fetchUses(owner);
    void this.saved.list().then(pins => this.store(owner, { pins }), () => {});
  }

  remember(emoji: string): void {
    const owner = this.current();
    if (!owner) return;
    const uses = [{ emoji, points: Math.round((this.weight(emoji) + 1) * 1000), usedAt: this.now() }, ...this.memory.uses.filter(use => use.emoji !== emoji)];
    this.store(owner, { uses });
    // Losing one count must never disturb the reaction or the draft.
    void this.fetchUses(owner, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ emoji }) });
  }

  weight(emoji: string): number {
    const use = this.current() && this.memory.uses.find(item => item.emoji === emoji);
    return use ? use.points / 1000 * 2 ** (-Math.max(0, this.now() - use.usedAt) / halfLife) : 0;
  }

  /**
   * Three places of their own. A favourite that stays keeps its place; only the one it replaces changes.
   * A favourite that cannot be used here, such as another circle's emoji, lends its place without losing it.
   */
  own(usable: (emoji: string) => boolean = () => true): readonly string[] {
    const owner = this.current();
    const free = (emoji: string) => !(steadyEmoji as readonly string[]).includes(emoji);
    const pins = this.memory.pins.filter(free).slice(0, 3);
    // A released emoji that was never used gives its place back.
    const kept = (emoji: string) => this.weight(emoji) > 0 || (starters as readonly string[]).includes(emoji);
    const learned = this.memory.places.filter(emoji => free(emoji) && kept(emoji) && !pins.includes(emoji))
      .sort((left, right) => this.weight(right) - this.weight(left)).slice(0, 3 - pins.length);
    for (const emoji of this.ranked()) {
      if (!free(emoji) || pins.includes(emoji) || learned.includes(emoji)) continue;
      if (learned.length < 3 - pins.length) { learned.push(emoji); continue; }
      const weakest = learned.reduce((low, item) => this.weight(item) <= this.weight(low) ? item : low, learned[0]!);
      if (!learned.length || this.weight(emoji) < this.weight(weakest) + lead) break;
      learned[learned.indexOf(weakest)] = emoji;
    }
    const chosen = [...new Set([...pins, ...learned, ...starters])].slice(0, 3);
    const waiting = chosen.filter(emoji => !this.memory.places.includes(emoji));
    const places = [0, 1, 2].map(place => {
      const before = this.memory.places[place];
      return before !== undefined && chosen.includes(before) ? before : waiting.shift()!;
    });
    if (owner && places.join() !== this.memory.places.join()) this.store(owner, { places });
    const spare = [...new Set([...this.ranked(), ...starters])].filter(emoji => free(emoji) && usable(emoji) && !places.includes(emoji));
    // The starters are always enough: a place needs a spare only when it does not hold one of them.
    return places.map(emoji => usable(emoji) ? emoji : spare.shift()!);
  }

  mostUsed(limit = 24, usable: (emoji: string) => boolean = () => true): readonly string[] {
    return [...new Set([...this.pins(), ...this.ranked(), ...steadyEmoji, ...starters])].filter(usable).slice(0, limit);
  }

  pins(): readonly string[] { this.current(); return this.memory.pins; }

  async togglePin(emoji: string): Promise<void> {
    const owner = this.current(), pinned = this.memory.pins.includes(emoji);
    await this.saved.save(emoji, !pinned);
    if (owner) this.store(owner, { pins: pinned ? this.memory.pins.filter(item => item !== emoji) : [...this.memory.pins, emoji] });
  }

  private ranked(): readonly string[] {
    this.current();
    return [...this.memory.uses].sort((left, right) => this.weight(right.emoji) - this.weight(left.emoji)).map(use => use.emoji);
  }

  private async fetchUses(owner: string, init?: RequestInit): Promise<void> {
    const turn = ++this.turn;
    try {
      const uses = await this.http.json("/api/v1/me/emoji-use", decodeUses, init);
      // An answer from before a newer use would take that use away again.
      if (turn === this.turn) this.store(owner, { uses });
    } catch { /* The copy in this browser still works. */ }
  }

  private current(): string | null {
    const owner = this.currentOwner();
    if (owner === this.owner) return owner;
    this.owner = owner; this.memory = nothing; this.fetchedAt = -Infinity;
    if (!owner) return null;
    try {
      const stored = JSON.parse(localStorage.getItem(storedAt(owner)) ?? "{}");
      this.memory = { pins: texts(stored.pins), places: texts(stored.places), uses: (Array.isArray(stored.uses) ? stored.uses : []).filter((use: Partial<Use> | null) =>
        typeof use?.emoji === "string" && Number.isFinite(use.points) && Number.isFinite(use.usedAt)) };
    } catch { /* A blocked or damaged copy is fetched again. */ }
    return owner;
  }

  private store(owner: string, change: Partial<Memory>): void {
    if (owner !== this.owner) return;
    this.memory = { ...this.memory, ...change };
    try { localStorage.setItem(storedAt(owner), JSON.stringify(this.memory)); } catch { /* The account still keeps it. */ }
  }
}
