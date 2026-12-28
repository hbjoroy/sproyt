# Image generation

In a channel, send `/imagegen "your description"`. This queues an image
without posting the command or prompt to channel history.
The private image inbox above the composer shows progress and the completed
preview. It follows the account across refreshes and devices while Sprøyt is
open. It is an in-app whisper; it does not send an OS push notification.
The picture icon in the composer's editing toolbar opens this inbox. The toolbar
appears while the editor has focus. **Skjul** keeps the inbox closed during
background polling until it is reopened or another generation is requested.
The workshop has its own framed surface and a visible header with **Skjul**;
only its content scrolls, so the action remains reachable on a narrow screen.

Attach up to three images to the unsent channel draft before using `/imagegen`
to use them as visual references. They remain in the draft and are not published
by generation. Only the requester's unpublished images in that channel qualify;
videos are not reference inputs. More than three images produces an error.

**Godta** (accept) creates an ordinary image attachment owned by the requester
in the original channel and adds it to the original channel or thread draft.
The workshop hides only after the attachment is in that draft; keyboard focus
returns to the composer. Existing caption text and other attachments are
preserved. Review or attachment failures keep the workshop open for retry.
The requester still presses Send to publish. If the channel changed
while accepting, return to the original channel and choose **Legg i utkast**.
Accepted images remain recoverable in the inbox until posted, dismissed or
expired. **Avslå** (decline) removes the private preview without posting.

The attachment filename comes from a short descriptive title returned alongside
the expanded prompt, normalized to a bounded safe `.png` filename. If absent,
including on older jobs, a name is derived from the original prompt. Previously
accepted attachments retain their existing filenames.

## Maria character

Use `/imagegen "Maria drikk kaffi på ein kafé på Paros"` to depict the
recurring fictional adult Maria. The name is matched as a complete word,
case-insensitively, including `$maria`. Her character instructions are supplied
to prompt interpretation and expansion, and appended to the final image prompt.
They also apply when vLLM is disabled or unavailable.

The eight-panel identity sheet is embedded in the server binary and uploaded to
ComfyUI automatically for each Maria job. No manual copying to Santorini or
connection to a personal Codex skills folder is required. Draft reference images
come first, followed by Maria's identity sheet, then geographic references if
slots remain. Maria requests support at most two draft images; three are rejected
with an explanation before admission. Maria's identity takes priority over
optional ferry/waterfront references. Her outfit, expression, pose and medium
follow the request. The prompt describes the panels as the same woman and asks
the model to avoid reproducing the grid.

The original character package and all ten reference images are preserved under
`assets/imagegen-characters/maria/`. Both ordinary requests and the
`maria-v1` agent use `references/01-expression-and-context-sheet.png` as one
reference. The original grey-shirt photo remains in the collection and appears
in the first panel. Expanded and agent prompts include `identity.txt`. A new server build and deployment
are required to activate this integration on an existing installation.

## Model profiles

Choose a profile per request. The initial profiles use the same Qwen 2.5 VL encoder, Qwen Image
Edit 2511, VAE, reference handling and four-step Lightning acceleration.

- `/imagegen "A blue teapot"` keeps the default workflow.
- `/imagegen cfg uc "A blue teapot"` adds the model-only
  `qwen-image-edit-plus-nsfw-lora.safetensors` at an initial strength of 0.7 before Lightning.
- `/imagegen cfg list` and `/imagegen cfg info uc` display private help from the authenticated catalog.
- For a controlled comparison, run `/imagegen cfg default seed 12345 literal "A blue teapot"`,
  review the result, then repeat with `uc` in place of `default`. Keep draft
  references identical. A seed controls sampling noise. Expanded text may vary.

Use the order `cfg <profile> [seed <integer>] [literal] "prompt"`.
Quote text that starts with a reserved word such as `cfg`. Unknown profile
names fail before queueing. The server accepts only named profiles and optional
seeds from 0 to 9007199254740991. Omitting the seed retains the creation-time
seed. The private prompt details show the profile, settings and effective seed.
Avatar and agent requests continue to use the default workflow.

### Independent catalog delivery

The pure Rust package `sproyt-image-profiles` owns the schema, approved model
mapping and graph construction. Keep `src/legacy.json` in that package frozen
for jobs written before activation. Its two original profiles are required.
The v1 graph permits additional named variants, a reviewed adapter before
Lightning, strength 0.1 to 1, four steps and bounded dimensions. Supporting a
different encoder, a new model file or a new node requires reviewed server
code. Keep older mappings available for jobs still in flight.

`GET /api/v1/imagegen/profiles` returns private, non-cacheable help and hashes.
The client sends `expected_profile_hash` for an explicit selection. A new
request with a stale hash returns 409. Replaying an admitted request ID
with the same input yields the original job even after a catalog change.
The stored snapshot includes all graph settings and a profile hash. The
effective seed is the explicit seed or the stored creation time. Workers
reject invalid snapshots before uploading any references. Repeating an
already completed draft with a new request ID selects the current profile.

Deploy the reader with `imageProfiles.enabled=false` first. Until activation
it keeps writing the existing job format. Check `/versionz` on **every**
canary and production replica for `image_profiles.reader=imagegen-profile/v1`
before enabling a mounted catalog anywhere. Follow the GitOps runbook in
`rocket-applications/docs/sproyt-image-profiles.md`. A missing or invalid
first catalog prevents new workshop jobs while chat stays available.
Subsequent invalid updates keep the last valid catalog. A catalog rollback
only changes new admissions. Before returning to a binary without snapshot
support, stop new admissions and drain all jobs needing v1 readers.

Run `python -I -B tools/test-image-profile-rollout.py PATH_TO_SPROYT` against
a built server for a local temporary SQLite exercise. This checks live
reload, cold startup and rollback without a model download or generation.

## Configuration

Set `SPROYT_COMFYUI_URL` to the private ComfyUI image server, for example
`http://192.168.68.152:8188`. Leave it unset to disable generation. Helm exposes
this as `config.comfyuiUrl`, with `networkPolicy.comfyuiCidrs` and
`networkPolicy.comfyuiPort` for narrowly scoped network access. ComfyUI must
remain a trusted private service: Sprøyt does not expose its API to browsers.

The default server graph uses `qwen_image_edit_2511_fp8mixed.safetensors`,
`qwen_2.5_vl_7b_fp8_scaled.safetensors`, `qwen_image_vae.safetensors`, and
`Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors`. It generates
1024×768 PNG images with four Euler/simple steps, CFG 1 and AuraFlow shift 3.1.
The Lightning LoRA accelerates generation; the previous Heartsync
nudity-oriented LoRA is no longer part of the application graph. Users supply
text and existing draft image IDs; arbitrary graph nodes and image URLs are not accepted.

Copy the two reviewed photos from `assets/imagegen-references/` into
ComfyUI's `input/sproyt-references/`. Their source links, attribution, licence
and checksums are recorded in the adjacent README. Paroikia scenes receive
both the actual Artemis ferry and the real waterfront as image inputs;
unspecified Greek/Paros coastal scenes receive the ferry only. Other explicit
settings receive neither. Each reference is scaled to 0.5 megapixels and
supplied through TextEncodeQwenImageEditPlus for visual and VAE encoding. These are actual image inputs,
not just text descriptions. Draft images take priority in upload order; the
remaining slots, up to three total, use the default ferry and waterfront photos
where appropriate. The prompt expander receives the reference count and leaves
visual interpretation of uploaded photos to Qwen Image Edit.

At admission, draft images are copied into durable private job storage as
JPEG references up to 1024 pixels and 2 MiB each. The worker uploads these to
ComfyUI's private `input/sproyt-private/` directory before queuing the graph,
then removes the temporary database copies. References are not returned in job
list responses. Santorini retains these input files alongside its generated
outputs; declining a preview does not erase ComfyUI's local files.

The private inbox exposes **Sjå referansefoto**, with photo credits and links.
PNG metadata retains the same provenance. Images are generated compositions,
not geographic reconstructions or evidence of a ferry's current position.

Migration 0035 stores durable requests in SQLite or PostgreSQL. Unique indexes
limit each account to one unreviewed request and the shared GPU queue to eight
outstanding requests. A database lease serializes polling across replicas.
Submission IDs prevent duplicate admission on network retries. If the server
loses confirmation during submission, it records a failure instead of risking
a duplicate GPU job. ComfyUI failures and 30-minute timeouts appear privately.

Previews are owner-only authenticated routes, checked against current channel
membership, with `private, no-store` headers. Preview bytes are retained for
seven days in Sprøyt and removed on decline/dismissal. Accepted attachments
follow the existing chat media storage lifecycle. ComfyUI retains its own
outputs on Santorini; declining in Sprøyt does not erase those server files.
Only a fixed-size PNG up to 8 MiB is retrieved from the configured backend.

## Prompt expansion and reference lookups

Set `SPROYT_VLLM_URL` to the OpenAI-compatible base URL (including `/v1`)
and `SPROYT_VLLM_API_KEY` to the existing vLLM credential. Sprøyt discovers
the served model through `/models` for each job. The first inference interprets
the request and chooses cartoon or realistic representation; the second
produces a concise, composed image prompt. Explicit subjects, actions, media
and locations take precedence. When no setting is given or implied, the
default is Paroikia's seafront on Paros one hour before sunset, with the
Artemis passenger ferry small in the distance behind the main subject.
Ordinary scenes use context-appropriate clothing. Explicitly requested adult
naturism and nude figure art retain the requested clothing, bare skin and poses.
Expansion uses concrete visual descriptions rather than adding content-rating
labels, moral judgements or assurances about the image's acceptability.
The prompt interpreter preserves group size and distinguishes an empty coast
from the town waterfront. Explicit locations and artistic media take priority.
Visual reference directions are appended deterministically for the selected
scene so the model receives the correct relationship between text and photos.

`SPROYT_IMAGEGEN_WEB_RESEARCH=true` enables up to two short public-reference
queries through Wikipedia's REST search API. It does not send the full prompt
to Wikipedia or fetch model-provided URLs. Retrieved excerpts are treated as
untrusted context. These are reference lookups, not live ferry tracking or
exhaustive web research. Lookup failure does not stop expansion. If vLLM fails,
times out or returns malformed output, generation uses the original prompt
and explains the fallback in the private prompt details.

The expanded text, style, actual model ID and consulted references are stored
with the private job and shown under **Sjå utvida biletprompt**. They are cleared
with the preview on decline, dismissal or expiry. Expansion has an 80-second
total deadline, leaving time within the worker lease for ComfyUI admission.

Helm equivalents are `config.vllmUrl`, `config.imagegenWebResearch`,
`secret.vllmExistingSecret`, `secret.vllmApiKeyKey`, and the narrowly scoped
`networkPolicy.vllmCidrs` / `networkPolicy.vllmPort`. Do not put API keys in values.

Image and video workflows share Santorini's memory with vLLM. Avoid running
large manual video jobs simultaneously. The integration does not restart
ComfyUI, evict other users' jobs, or stop vLLM.

## Literal requests

Use `/imagegen literal "Keep the background. Add Maria."` to submit the text directly to Qwen without vLLM expansion, research or automatic Paroikia, Artemis or waterfront references. Ordinary `/imagegen "description"` keeps its existing expanded behavior. A quoted prompt beginning with `literal`, such as `/imagegen "literal blue square"`, remains an ordinary expanded request.

The first attached draft image is the edit target. Subsequent draft images are supporting references only. Literal mode appends only deterministic instructions defining these roles and preserving target details except explicitly requested changes. If Maria is mentioned, her identity sheet is appended after the draft images and used only for identity, not its background, clothes, lighting or pose. Maria requires one of the three reference slots, leaving at most two draft images. Without draft images, literal mode generates a new scene; Maria's reference alone does not become an edit target.

The API accepts `mode: "expanded" | "literal"`, defaulting to `expanded` for older clients and queued jobs. Mode is persisted and part of admission retry matching. Private prompt details display the mode and submitted prompt, including deterministic role instructions.

Literal mode preserves prompt intent, not source pixel geometry: draft references are still reduced to fit 1024×1024 and encoded as JPEG, and the workflow generates at the existing 1024×768 output size. It does not guarantee exact pixel preservation or the source aspect ratio.

Mixed-version canary rollout is safe with the shared queue: literal admission persists its deterministic prompt before a worker can claim it. Previous workers already preserve populated expansions and `scene=other`, so they submit the literal text without invoking vLLM. A free-text provenance marker in the existing expansion warning survives previous workers saving JSON; newer readers use it to restore the mode if an older worker dropped that new job field.
