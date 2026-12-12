import type { HttpClient } from "./api";
import type { ChatEvent } from "./types";

/** Pulses carry no draft. Silence, disconnects and missed stop events expire locally. */
export class ChannelTyping {
  #last = -Infinity;
  #listeners = new Set<(channel: string, person: string, active: boolean) => void>();

  constructor(private readonly http: HttpClient, private readonly owner: () => string | null,
    private readonly channel: () => string | null) {}

  pulse(channel: string) {
    const owner = this.owner();
    const current = () => owner === this.owner() && channel === this.channel();
    const now = performance.now();
    if (!owner || !current() || now - this.#last < 1500) return;
    this.#last = now;
    void this.http.request(`/api/v1/channels/${encodeURIComponent(channel)}/typing`, {
      method: "POST", headers: { "x-sproyt-account": owner }, signal: AbortSignal.timeout(2000)
    }, current).catch(() => { /* Presence never blocks sending. */ });
  }

  receive(event: ChatEvent) {
    const message = event.type === "message_accepted" ? event.message : null;
    const pulse = event.type === "participant_typing" || event.type === "participant_left" ? event : null;
    const person = pulse?.participant_id ?? message?.sender_id;
    const channel = pulse?.channel_id ?? message?.channel_id;
    if (!channel || !person || channel !== this.channel() || !this.owner() || person === this.owner()) return;
    for (const listener of this.#listeners) listener(channel, person, event.type === "participant_typing");
  }

  listen(channel: string, changed: (count: number) => void) {
    const writers = new Map<string, number>();
    const update = (source: string, person: string, active: boolean) => {
      if (source !== channel) return;
      const existing = writers.get(person);
      if (existing !== undefined) window.clearTimeout(existing);
      if (active) writers.set(person, window.setTimeout(() => update(channel, person, false), 4000));
      else writers.delete(person);
      changed(writers.size);
    };
    this.#listeners.add(update);
    return () => {
      this.#listeners.delete(update);
      for (const timer of writers.values()) window.clearTimeout(timer);
    };
  }
}
