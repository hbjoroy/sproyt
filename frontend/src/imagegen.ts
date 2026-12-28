import { HttpClient } from "./api";
import { isRecord, mediaFromUpload, type MediaObject } from "./types";

export type ImagePromptMode = "expanded" | "literal";
type ImageRequest = { prompt: string; mode: ImagePromptMode; profile?: string; seed?: number };
type Profile = { id: string; settings: string; hash: string };
const validId = /^[a-z][a-z0-9-]{0,31}$/;

function profileName(value?: string): string {
  const name = value?.toLowerCase();
  if (!name || !validId.test(name) || ["list", "info", "literal", "seed"].includes(name)) throw new Error("Vel ein biletprofil med /imagegen cfg list.");
  return name;
}

function decodeCatalog(value: unknown): Profile[] {
  if (!isRecord(value) || value.schema !== "imagegen-profile/v1" || !Array.isArray(value.profiles) || !value.profiles.length) throw new Error("Ugyldig profilkatalog.");
  return value.profiles.map((p: unknown) => {
    if (!isRecord(p) || typeof p.id !== "string" || !validId.test(p.id) || typeof p.settings !== "string" || typeof p.hash !== "string" || !/^[a-f0-9]{64}$/.test(p.hash)) throw new Error("Ugyldig biletprofil.");
    return { id: p.id, settings: p.settings, hash: p.hash };
  });
}

// Parse locally so the composer can recognise private commands before any network I/O.
export function imageRequest(draft: string): ImageRequest | { help: "list" | "info"; profile?: string } | null {
  if (!/^\/imagegen(?:\s|$)/i.test(draft)) return null;
  let prompt = draft.replace(/^\/imagegen\s*/i, "").trim();
  const options: Pick<ImageRequest, "profile" | "seed"> = {};
  if (/^cfg(?:\s|$)/i.test(prompt)) {
    if (/^cfg\s+list$/i.test(prompt)) return { help: "list" };
    const info = /^cfg\s+info\s+(\S+)$/i.exec(prompt);
    if (info) return { help: "info", profile: profileName(info[1]) };
    const prefix = /^cfg\s+(\S+)\s*/i.exec(prompt);
    options.profile = profileName(prefix?.[1]);
    prompt = prompt.slice(prefix?.[0].length).trim();
    if (/^seed(?:\s|$)/i.test(prompt)) {
      const fixed = /^seed\s+(\d+)(?:\s+|$)/i.exec(prompt);
      if (!fixed || !Number.isSafeInteger(Number(fixed[1]))) throw new Error("Seed må vere eit heiltal frå 0 til 9007199254740991.");
      options.seed = Number(fixed[1]);
      prompt = prompt.slice(fixed[0].length).trim();
    }
  }
  const mode: ImagePromptMode = /^literal(?:\s|$)/i.test(prompt) ? "literal" : "expanded";
  if (mode === "literal") prompt = prompt.replace(/^literal\s*/i, "").trim();
  if (prompt.startsWith('"') && prompt.endsWith('"') && prompt.length >= 2) prompt = prompt.slice(1, -1).trim();
  if (!prompt || [...prompt].length > 2000) throw new Error('Bruk /imagegen [cfg profil [seed tal]] [literal] "skildring av biletet" (1–2000 teikn).');
  return { prompt, mode, ...options };
}
export function imagePrompt(draft: string): string | null {
  const request = imageRequest(draft);
  return request && ("help" in request ? "" : request.prompt);
}

type Expansion = { prompt: string; model: string | null; style: string | null; sources: string[]; warning: string | null };
type VisualReference = { title: string; url: string; credit: string };
export type ImageGenerationJob = { profile?: string; seed?: number; fixedSeed?: boolean; settings?: string; mode: ImagePromptMode; expansion: Expansion | null; visualReferences: VisualReference[]; id: string; channel_id: string; state: string; prompt: string; error: string | null };
type Job = ImageGenerationJob;
/** Older jobs may predate local draft metadata; retain their original prompt mode. */
type DraftOptions = Pick<Job, "prompt" | "mode" | "profile" | "seed" | "fixedSeed">;
export function fallbackImageDraft(job: DraftOptions): string {
  const fixed = job.fixedSeed && job.seed !== undefined ? "seed " + job.seed + " " : "";
  const config = (job.profile && job.profile !== "default") || fixed ? "cfg " + (job.profile ?? "default") + " " + fixed : "";
  return `/imagegen ${config}${job.mode === "literal" ? "literal " : ""}"${job.prompt}"`;
}
export interface ImageGenerationSnapshot {
  readonly jobs: readonly Job[];
  readonly visible: boolean;
  readonly status: string;
  readonly busy: boolean;
  readonly rejectedDraft: string | null;
}
export type ImageGenerationOwner = ReturnType<typeof createImageGeneration>;
function decodeJobs(value: unknown): Job[] {
  if (!isRecord(value) || !Array.isArray(value.jobs)) throw new Error("Ugyldig biletkø");
  return value.jobs.map((job: unknown) => {
    if (!isRecord(job) || typeof job.id !== "string" || typeof job.channel_id !== "string" || typeof job.state !== "string" || typeof job.prompt !== "string") throw new Error("Ugyldig biletjobb");
    const e = job.expansion;
    const expansion: Expansion | null = isRecord(e) && typeof e.prompt === "string" ? {
      prompt: e.prompt, model: typeof e.model === "string" ? e.model : null,
      style: typeof e.style === "string" ? e.style : null,
      sources: Array.isArray(e.sources) ? e.sources.filter((source): source is string => typeof source === "string" && source.startsWith("https://en.wikipedia.org/wiki/")) : [],
      warning: typeof e.warning === "string" ? e.warning : null
    } : null;
    const visualReferences: VisualReference[] = Array.isArray(job.visual_references) ? job.visual_references.filter((r): r is VisualReference => isRecord(r) && typeof r.title === "string" && typeof r.credit === "string" && typeof r.url === "string" && r.url.startsWith("https://commons.wikimedia.org/wiki/File:")) : [];
    const profile = typeof job.profile === "string" && validId.test(job.profile) ? job.profile : "default";
    const seed = typeof job.seed === "number" && Number.isSafeInteger(job.seed) ? job.seed : undefined;
    const settings = typeof job.settings === "string" ? [profile, job.settings, seed === undefined ? "" : "Seed " + seed].filter(Boolean).join(" · ") : undefined;
    return { profile, seed, fixedSeed: job.fixed_seed === true, settings, mode: job.mode === "literal" ? "literal" : "expanded", expansion, visualReferences, id: job.id, channel_id: job.channel_id, state: job.state, prompt: job.prompt, error: typeof job.error === "string" ? job.error : null };
  });
}

export function createImageGeneration(options: {
  http: HttpClient; before: HTMLElement; toolbar: HTMLElement; connected: () => boolean; channel: () => string;
  identity: () => string; channelName: (id: string) => string; attach: (media: MediaObject, rootId?: string) => boolean;
  restorePrompt: (draft: string, channel: string, rootId?: string) => boolean;
}) {
  const panel = document.createElement("section");
  panel.className = "imagegen-inbox";
  panel.setAttribute("aria-label", "Private biletmeldingar");
  panel.hidden = true;
  const launcher = document.createElement("button"); launcher.type = "button"; launcher.textContent = "🖼️";
  launcher.className = "composer-icon"; launcher.title = "Biletverkstad"; launcher.setAttribute("aria-label", "Biletverkstad");
  launcher.addEventListener("click", open);
  options.toolbar.append(launcher);
  options.before.before(panel);
  const heading = document.createElement("strong");
  heading.textContent = "Biletverkstad · berre synleg for deg";
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const cards = document.createElement("div");
  const hide = document.createElement("button"); hide.type = "button"; hide.textContent = "Skjul";
  hide.addEventListener("click", hidePanel);
  panel.append(heading, hide, status, cards);
  let signature = "";
  let polling = false;
  let submitting = false;
  let busy = false;
  let jobs: Job[] = [];
  let dismissed = false;
  let statusMessage = "";
  let rejectedDraft: string | null = null;
  let rejectedDraftIdentity = "";
  let snapshot: ImageGenerationSnapshot = { jobs: [], visible: false, status: "", busy: false, rejectedDraft: null };
  const listeners = new Set<() => void>();
  const jobScopes = new Map<string, string>();
  const jobDrafts = new Map<string, string>();
  function originalDraft(job: DraftOptions & { id: string }, draft?: string): string {
    const key = `sproyt-imagegen-draft:${options.identity()}:${job.id}`;
    if (draft !== undefined) jobDrafts.set(key, draft);
    try {
      if (draft !== undefined) sessionStorage.setItem(key, draft);
      return sessionStorage.getItem(key) ?? jobDrafts.get(key) ?? fallbackImageDraft(job);
    } catch { return jobDrafts.get(key) ?? fallbackImageDraft(job); }
  }
  function publish() {
    snapshot = { jobs: [...jobs], visible: !dismissed && (jobs.length > 0 || Boolean(statusMessage)), status: statusMessage, busy: busy || submitting,
      rejectedDraft: rejectedDraftIdentity === options.identity() ? rejectedDraft : null };
    panel.hidden = !snapshot.visible;
    for (const listener of listeners) listener();
  }
  function setStatus(message: string) { statusMessage = message; status.textContent = message; publish(); }
  function open() {
    dismissed = false;
    if (!jobs.length) setStatus('Skriv /imagegen "skildring av biletet" i meldinga. Opplasta bilete i utkastet blir brukte som referansar (opptil tre).');
    publish();
    void refresh();
  }
  function hidePanel() { dismissed = true; publish(); }
  function jobScope(id: string, rootId?: string): string | undefined {
    const key = `sproyt-imagegen-scope:${options.identity()}:${id}`;
    if (rootId) jobScopes.set(key, rootId);
    try {
      if (rootId) sessionStorage.setItem(key, rootId);
      return sessionStorage.getItem(key) ?? jobScopes.get(key);
    } catch { return jobScopes.get(key); }
  }
  // Reuse the admission id on a network retry, including after a page reload.
  function requestId(channel: string, prompt: string, referenceIds: string[], request: ImageRequest, rootId?: string): string {
    const { mode, profile = "default", seed } = request;
    const key = `sproyt-imagegen-admission:${options.identity()}`;
    try {
      const previous: unknown = JSON.parse(sessionStorage.getItem(key) || "null");
      if (isRecord(previous) && (previous.mode ?? "expanded") === mode && (previous.profile ?? "default") === profile && previous.seed === seed && previous.channel === channel && previous.rootId === rootId && previous.prompt === prompt && JSON.stringify(previous.referenceIds || []) === JSON.stringify(referenceIds) && typeof previous.id === "string") return previous.id;
    } catch { /* Storage is optional; server-side admission still bounds jobs. */ }
    const id = crypto.randomUUID();
    try { sessionStorage.setItem(key, JSON.stringify({ channel, prompt, referenceIds, mode, profile, seed, rootId, id })); } catch { /* optional */ }
    return id;
  }
  async function jsonPost(path: string, body: unknown): Promise<unknown> {
    const response = await options.http.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) throw await HttpClient.error(response);
    return response.json();
  }
  function previewUrl(id: string): string {
    const participant = new URLSearchParams(location.search).get("participant");
    return `/api/v1/imagegen/${encodeURIComponent(id)}/preview${participant ? `?participant=${encodeURIComponent(participant)}` : ""}`;
  }
  function render() {
    publish();
    const next = JSON.stringify([jobs, options.channel(), options.identity(), rejectedDraft]);
    if (next === signature || busy) return;
    signature = next;
    if (jobs.some(job => job.state === "ready") && !statusMessage) setStatus("Biletet er klart til privat gjennomgang.");
    panel.hidden = dismissed || (jobs.length === 0 && !status.textContent);
    cards.replaceChildren();
    if (rejectedDraft !== null && rejectedDraftIdentity === options.identity()) {
      const label = document.createElement("label");
      label.textContent = "Prompt til nytt forsøk";
      const input = document.createElement("textarea");
      input.value = rejectedDraft;
      input.addEventListener("input", () => { rejectedDraft = input.value; publish(); });
      label.append(input); cards.append(label);
    }
    for (const job of jobs) {
      const card = document.createElement("article");
      card.className = "imagegen-card";
      const caption = document.createElement("p");
      caption.textContent = `${options.channelName(job.channel_id)} · ${job.prompt}`;
      card.append(caption);
      if (job.expansion) {
        const details = document.createElement("details");
        const summary = document.createElement("summary"); summary.textContent = `Sjå innsend biletprompt (${job.mode})`;
        const text = document.createElement("p"); text.textContent = job.expansion.prompt;
        const attribution = document.createElement("p"); attribution.textContent = [job.expansion.model, job.expansion.style, job.expansion.warning].filter(Boolean).join(" · ");
        details.append(summary, text, attribution);
        if (job.settings) {
          const settings = document.createElement("p");
          settings.textContent = job.settings;
          details.append(settings);
        }
        for (const source of job.expansion.sources) {
          const link = document.createElement("a"); link.href = source; link.textContent = "Kjelde: " + decodeURIComponent(new URL(source).pathname.slice(6)).replaceAll("_", " ");
          link.target = "_blank"; link.rel = "noopener noreferrer"; details.append(link, document.createElement("br"));
        }
        card.append(details);
      }
      if (job.visualReferences.length) {
        const details = document.createElement("details");
        const summary = document.createElement("summary"); summary.textContent = "Sjå referansefoto";
        details.append(summary);
        for (const reference of job.visualReferences) {
          const line = document.createElement("p");
          const link = document.createElement("a"); link.href = reference.url; link.textContent = reference.title;
          link.target = "_blank"; link.rel = "noopener noreferrer";
          line.append(link, document.createTextNode(" · " + reference.credit)); details.append(line);
        }
        card.append(details);
      }
      if (["ready", "accepted"].includes(job.state)) {
        const preview = document.createElement("img");
        preview.src = previewUrl(job.id);
        preview.alt = "Privat førehandsvising av det genererte biletet";
        preview.loading = "lazy";
        card.append(preview);
      }
      const label = document.createElement("p");
      label.textContent = job.error || ({ queued: "Biletet er i kø.", submitting: "Sender til Santorini …", running: "Lagar biletet …", ready: "Biletet er klart. Vil du bruke det?", accepting: "Gjer klart vedlegget …", accepted: "Godteke. Legg det i utkastet når du er klar." }[job.state] || job.state);
      card.append(label);
      const action = (text: string, decision: string) => {
        const button = document.createElement("button");
        button.type = "button"; button.textContent = text;
        if (decision === "accept" && options.channel() !== job.channel_id) {
          button.disabled = true; label.textContent += " Opne den opphavlege kanalen for å leggje biletet i utkastet.";
        }
        button.addEventListener("click", () => { void review(job.id, decision as "accept" | "decline" | "dismiss"); });
        card.append(button);
      };
      if (job.state === "ready") { action("Godta", "accept"); action("Avslå", "decline"); }
      if (job.state === "accepted") { action("Legg i utkast", "accept"); action("Lukk", "dismiss"); }
      if (job.state === "failed") action("Lukk", "dismiss");
      cards.append(card);
    }
  }
  async function review(id: string, decision: "accept" | "decline" | "dismiss") {
    const job = jobs.find(item => item.id === id);
    if (!job || busy || (decision === "accept" && options.channel() !== job.channel_id)) return;
    const identity = options.identity();
    busy = true;
    cards.querySelectorAll("button").forEach(button => { button.disabled = true; });
    publish();
    try {
      const result = await jsonPost(`/api/v1/imagegen/${encodeURIComponent(job.id)}/review`, { decision });
      if (identity !== options.identity()) return;
      if (decision === "accept") {
        const media = mediaFromUpload(result);
        if (!media || media.channel_id !== job.channel_id) throw new Error("Ugyldig biletvedlegg");
        if (options.channel() === job.channel_id) {
          if (!options.attach(media, jobScope(job.id))) throw new Error("Biletet er godteke, men kunne ikkje leggjast i utkastet. Prøv å leggje det i utkastet igjen.");
          dismissed = true;
          setStatus("Biletet er lagt i utkastet. Skriv ei melding og trykk Send når du vil dele det.");
        } else setStatus("Biletet er godteke. Opne den opphavlege kanalen for å leggje det i utkastet.");
      } else if (decision === "decline") {
        const draft = originalDraft(job);
        const restored = options.restorePrompt(draft, job.channel_id, jobScope(job.id));
        rejectedDraft = restored ? null : draft;
        rejectedDraftIdentity = identity;
        setStatus(restored ? "Biletet er avslått. Prompten er lagd tilbake i det opphavlege utkastet, klar til å endrast."
          : "Biletet er avslått. Det nye utkastet ditt er bevart. Endre eller kopier den opphavlege prompten nedanfor.");
      } else setStatus("Biletmeldinga er lukka.");
    } catch (error) { setStatus(error instanceof Error ? error.message : "Kunne ikkje oppdatere biletet."); }
    finally { busy = false; signature = ""; publish(); await refresh(); }
  }
  async function refresh() {
    if (polling || busy || !options.connected()) return;
    polling = true;
    try {
      const identity = options.identity();
      const response = await options.http.request("/api/v1/imagegen");
      if (identity !== options.identity()) return;
      if (response.ok) { jobs = decodeJobs(await response.json()); render(); }
    } catch { /* Keep the private inbox intact while offline; retry on next tick. */ }
    finally { polling = false; }
  }
  window.setInterval(() => { void refresh(); }, 5_000);
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    open, hide: hidePanel, review, refresh, previewUrl,
    editRejectedDraft(draft: string) { if (rejectedDraftIdentity === options.identity()) { rejectedDraft = draft; publish(); } },
    channelName: options.channelName,
    threadRoot: (id: string) => jobScope(id),
    async submit(draft: string, channel: string, media: MediaObject[] = [], rootId?: string): Promise<boolean> {
      const request = imageRequest(draft);
      if (request === null) return false;
      if (submitting) throw new Error("Biletførespurnaden blir allereie send.");
      const identity = options.identity();
      let expected_profile_hash: string | undefined;
      if ("help" in request || request.profile) {
        submitting = true;
        try {
          const response = await options.http.request("/api/v1/imagegen/profiles", { cache: "no-store" });
          if (!response.ok) throw await HttpClient.error(response);
          const profiles = decodeCatalog(await response.json());
          if (identity !== options.identity() || channel !== options.channel()) return false;
          const selected = profiles.find(p => p.id === request.profile);
          if (request.profile && !selected) throw new Error("Ukjend biletprofil. Skriv /imagegen cfg list for å sjå vala.");
          if ("help" in request) {
            dismissed = false;
            setStatus(selected ? selected.id + " · " + selected.settings + " · literal og opptil tre referansefoto."
              : "Biletprofilar · " + profiles.map(p => p.id).join(", ") + ". Skriv /imagegen cfg info <profil>.");
            return true;
          }
          expected_profile_hash = selected?.hash;
        } finally { submitting = false; publish(); }
      }
      const { prompt } = request;
      const referenceIds = media.filter(item => item.channel_id === channel && item.content_type.startsWith("image/")).map(item => item.id);
      if (referenceIds.length > 3) throw new Error("Bruk høgst tre referansebilete i utkastet når du lagar eit bilete.");
      submitting = true; dismissed = false; panel.hidden = false;
      setStatus("Legg biletet i kø …");
      try {
        const result = await jsonPost("/api/v1/imagegen", { expected_profile_hash, channel_id: channel, request_id: requestId(channel, prompt, referenceIds, request, rootId), ...request, reference_ids: referenceIds });
        if (identity !== options.identity()) return false;
        if (rootId && isRecord(result) && isRecord(result.job) && typeof result.job.id === "string") jobScope(result.job.id, rootId);
        if (isRecord(result) && isRecord(result.job) && typeof result.job.id === "string") {
          originalDraft({ id: result.job.id, ...request }, draft);
        }
        try { sessionStorage.removeItem(`sproyt-imagegen-admission:${options.identity()}`); } catch { /* optional */ }
        setStatus("Biletet er i kø. Førehandsvisinga kjem hit privat; ingenting er posta i kanalen.");
        await refresh();
        return true;
      } finally { submitting = false; publish(); }
    },
  };
}
