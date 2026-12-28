# Mediearkitektur: originalar, blokker og isolert behandling

Dato: 2026-10-11. Design konkretisert og kontrollert av Astra.
Dette dokumentet utdjupar `media-upload-queue-plan.md` (PR #259).

## Kontraktar og leveringsrekkjefølgje

1. **Lesar:** `ChatRepository::media_metadata` og `read_media_slice`, med
   forwarding gjennom ChatEngine og implementasjon i PostgreSQL, SQLite og
   testlageret. Original- og download-rutene brukar HTTP-strømming og ranges.
2. **Lager:** additive tabellar, kvotereservasjon og opplastingslivssyklus.
   Utvid lesaren til å støtte både gamle blobs og nye blokker.
3. **Skrivar:** små HTTP-blokker, retry og same flyt frå begge composerar og
   share-target. Ingen dekoding eller omskriving av originalen ved mottak.
4. **Worker:** separat image/Deployment og varig preview-kø.
5. **Aktivering:** pending-preview, bounded agent-derivat og kvoter for alle
   skrivarar; canary-akseptanse før prod.

Etappe 1 er implementert i `codex/media-streaming-reads`, men ikkje utrulla.
Lager og HTTP-protokoll er implementerte i `codex/media-chunk-storage`,
med nye skrivarar avslått. Den separate workeren, image og Helm-oppsett er
implementerte i `codex/media-preview-worker`, men er framleis deaktiverte.
Klientintegrasjonen er implementert i `codex/media-upload-client`: same
blokkprotokoll for kanal, tråd og share-target; retry med same identitet
inkludert brotne 2xx-responsar; ingen fullfil-buffer i nettlesaren.
Aktiveringsgatane står att. CI kontrollerer stale leases,
publisering som ventar på lås til etter utløp, og at timeout/shutdown
drep og reap-ar kodekprosessen før opprydding. Eit separat kodeksmoke-test
lagar førehandsvising av eit 100-megapikselbilete innanfor 512 MiB.
PR #258 si avviste opplastingsgrense må erstattast før
kodeutrulling. Det gjeld også ein release som inneheld berre den nye lesaren.

`codex/media-database-budget` legg til migrasjon 65 og ein autoritativ
kvotepolicy i databasen. Astra har kontrollert både arkitekturen og dei
kritiske låse-, lease- og retry-kontraktane. PostgreSQL-testane og
kodeksmoke-testane er framleis obligatoriske merge-gatar.

## Felles lagringsbudsjett og aktivering

Canary og prod brukar same database. Policyen i `media_upload_budget`
gjeld derfor alle skrivarar, inkludert eldre multipart-opplastingar og
agentgenererte bilete. Databasetriggarar serialiserer opptak mot same
budsjettlås som nye reservasjonar. Kvar original eller ufullført opplasting
kostar minst 1 MiB. Ved publisering får berre den samsvarande, fullstendige
og forsegla reservasjonen frådrag; ein open sesjon gir aldri kvotekreditt.
Eigarskap, storleik og lagringsnøkkel på publiserte originalar er immutable.
Kvotefeil blir presenterte som HTTP 507, også for genererte bilete.

Migrasjonen opprettar ingen aktiv policy. Operatøren må først velje
filgrense, per-brukar-budsjett og totalbudsjett ut frå faktisk ledig disk,
eksisterande mediebruk, WAL og backup. `sproyt media-policy` initialiserer
ein tom policy eksplisitt. Vanleg serverstart kan berre kontrollere at
konfigurasjonen samsvarer med policyen; han kan ikkje endre henne.
`sproyt migrate-media` kombinerer migrasjon og eksplisitt initialisering.
Helm brukar denne kommandoen berre når `mediaUploads.initializePolicy`
er slått på, med tre eksplisitte bytebudsjett. Å slå av opplastingsrutene
fjernar ikkje den lagra policyen eller kvotehandhevinga.

Aktiveringsrekkjefølgja er:

1. Fullfør PostgreSQL-, backup/restore- og kodektestane; bygg og publiser
   begge immutable ARM64-image gjennom etablert CI/CD.
2. Kontroller delt databasekapasitet og ta normal migrasjonsbackup.
3. Initialiser policyen eksplisitt gjennom migrasjonshooken, aktiver
   canary sin blokkskrivar og éin isolert worker gjennom GitOps.
   Dersom prod framleis er på schema-63-lesaren, må
   `mediaUploads.allowedChannelIds` vere ei uttrykkeleg liste med isolerte
   testkanalar. Prod kan ikkje lese blokkoriginalane enno. Klient og server
   held andre kanalar på legacy-skrivaren; kanalgrensa blir kontrollert ved
   create, status, chunk og complete. Fjern aldri pilotgrensa før alle
   lesande instansar støttar blokkformatet. Gamle prod-lesarar vil gi 404
   for testoriginalane dersom dei blir opna der; testen skal skje i canary.
   Pilotgrensa skjuler ikkje testkanalen frå prod. Ho avgrensar skrivaren;
   deltakarane må vite at nye vedlegg der berre blir prøvde i canary.
   Utanfor pilotlista går canary gjennom den mellombelse, avgrensa
   legacy-dekodaren frå #258. Store opplastingar er ikkje løyste der enno;
   canary skal i denne etappen brukast til den avgrensa medieprøva.
4. Prøv originalar over 30 MiB og video, kontroller identisk nedlasta hash,
   range-avspeling, preview, retry, avbroten worker og eigarskapsgrenser.
5. Aktiver prod etter canary-akseptanse. Rollback må behalde dual reader
   og databasens policy; allereie publiserte originalar skal vere lesbare.

Når blokkskrivaren er aktiv, får ein utdatert multipart-klient HTTP 409
med beskjed om å oppdatere. Han går dermed ikkje gjennom den gamle
dekodaren. Oppdatert klient brukar små blokker, medan utkast blir bevarte.
Førehandsvisingar som feilar viser ein tydeleg status; originalen er
framleis tilgjengeleg. Kodeksmoke omfattar JPEG, PNG, WebP, HEIC og
EXIF-rotasjon, utan å omskrive originalen.

## Lesing og kompatibilitet

Metadata blir henta utan blob. Kvar SQL-lesing returnerer høgst 1 MiB og
kontrollerer gjeldande kanalmedlemskap. Ingen SQL-kopling eller transaksjon
blir halden medan klienten tek imot blokka. Response-body held ein av åtte
download-permits per webprosess fram til ferdigstilling eller kansellering.

GET støttar eitt byte-range, inkludert suffix og open slutt, med 206/416.
HEAD les berre metadata og ignorerer Range. SHA-256 er sterk ETag;
If-Range med annan validator gir full respons. Fleire ranges og ukjend
range-eining blir ignorerte. Uventa EOF eller tilgangstap avsluttar straumen.
Attachment-filnamn, autentisering og `nosniff` blir bevarte.

Legacy bruker SQL `substring`/`substr` av eksisterande blob. Dette avgrensar
webserverens filbuffer; PostgreSQL kan framleis måtte dekomprimere ein
TOAST-verdi. Vi aukar derfor ikkje legacy-multipartgrensa som del av lesaren.
Gamle preview-fallbacks bruker òg denne strøymde ruta. For nye, store filer
skal manglande preview gi ein status, aldri automatisk original-fallback.

## Nye tabellar

- `media_uploads`: server-ID, owner, channel, client request-ID, filnamn,
  deklarert type, venta storleik, neste blokkindeks, mottatte byte,
  `open`/`sealed`/`complete`, utløp og endeleg media-ID. Unik owner/request-ID.
- `media_upload_chunks`: upload-ID, indeks, lengd, SHA-256 og innhald.
  Primærnøkkel upload/indeks, hard sjekk på høgst 1 MiB per blokk.
- Singleton budget-lock for atomisk kvoteadmission.
- `media_preview_jobs`: media-ID, status, forsøk, available-at, lease-token,
  lease-utløp, siste feil og derivative-version.

Ferdige sesjonar blir bevarte fordi dei eig filblokkene. Endeleg media-ID
refererer `media_objects` med delete-cascade; blokkene refererer sesjonen
med delete-cascade. `storage_key=chunks:v1:<upload-id>` skil nye filer frå
gamle `db:<media-id>`. Publiser aldri eit uferdig mediaobjekt.

Kvote blir rekna under budget-lock: ferdige originalstorleikar pluss venta
storleik for alle uferdige sesjonar, globalt og per eigar. Kvar fil/sesjon
blir belasta minst 1 MiB for å dekkje rad-/indeks-/preview-overhead.
Høgst åtte aktive sesjonar per eigar og 64 totalt blir godtekne atomisk.
Utgåtte sesjonar
tel til blokkene faktisk er sletta. Dette unngår skjøre kvoteteljarar i
første versjon. Genererte bilete og andre legacy-skrivarar må delta i same
budsjett før store filer blir aktivert.

## Opplastingslivssyklus

Repository-operasjonar: create, status, put-chunk, seal, read-sealed-slice,
complete og abort. Alle kontrollerer eigarskap og gjeldande kanaltilgang.
PostgreSQL bruker row locks; SQLite bruker reell write-transaction før
lesing og validering, slik prosjektets eksisterande atomiske flytar gjer.

Put-chunk låser sesjonen og kontrollerer open status, utløp, indeks, hash
og korrekt lengd (full blokk, bortsett frå siste). Berre neste indeks eller
ein byte-identisk retry av tidlegare indeks blir godteken. Innsetting og
framdrift blir commit-a i ein kort transaksjon.

Complete forseglar sesjonen etter kontroll av lengd og blokktal. Deretter
blir immutable blokker lesne avgrensa for SHA-256 og signaturkontroll,
utan pikseldekoding. Ein kort slutt-transaksjon kontrollerer tilgang og
sealed status på nytt, publiserer mediaobjekt, fullfører sesjonen og
enqueue-ar preview-jobben. Gjentatt complete returnerer same mediaobjekt.
Ein avbroten klient kan etterlate sealed sesjon; retry kan starte hashing
på nytt. Avgrens samtidige finaliseringar; ikkje lagre SHA internals i DB.

## HTTP og klient

```text
POST   /api/v1/channels/{id}/media-uploads
GET    /api/v1/media-uploads/{id}
PUT    /api/v1/media-uploads/{id}/chunks/{index}
POST   /api/v1/media-uploads/{id}/complete
DELETE /api/v1/media-uploads/{id}
```

Autoriser og ta transfer-permit før body blir konsumert. Ein `Bytes`-
extractor som allereie har bufra innhaldet er for seint. JSON og chunk-ruter
har små body-grenser. Klienten sender `File.slice` sekvensielt med backoff
ved mellombels kapasitetssvar. Ikkje krev full browser-hash: WebCrypto digest
er ikkje inkrementell. Per-blokk hash og serverens fullhash er tilstrekkeleg.

Multipart-kompatibilitet kan bruke `field.chunk()` til same blokk-sink,
med gammal liten request-grense. Oppdatert klient bruker blokkprotokollen
for store filer. Etter reload må eventuell revald lokal fil verifiserast
mot lagra blokker før resume.

Nye skrivarar krev `SPROYT_MEDIA_CHUNK_UPLOADS_ENABLED=true` og eksplisitte
bytegrenser i `SPROYT_MEDIA_MAX_FILE_BYTES`, `SPROYT_MEDIA_OWNER_BUDGET_BYTES`
og `SPROYT_MEDIA_TOTAL_BUDGET_BYTES`. Ingen av desse er aktiverte i prod
eller canary. Dette er operatørkonfigurasjon for seinare aktivering, ikkje
ei tilråding om å slå på funksjonen før dei andre gatane er ferdige.

## Separat worker og feilisolering

[Mediearbeidaren](../media-worker/src/main.rs) har eigen Rust-binær, låsefil og
[Dockerfile](../media-worker/Dockerfile). Han treng database, logging, eit
avgrensa arbeidsområde og signal for avslutting. Berre arbeidaren har libvips.
[Den delte køkontrakten](../crates/sproyt-media/src/lib.rs) held filtypekontroll
og lagring uavhengig av web. Produksjon har éin arbeidar med Recreate.

Worker claim-ar jobben med token og utløp, skriv originalen blokkvis til
unik diskfil og køyrer `vipsthumbnail` utan shell, med faste argument og
servervalde stiar. Subprosessen har timeout og skal drepast og reap-ast
ved timeout/shutdown. Cleanup fjernar scratch; startup ryddar gamle
arbeidsfiler. Diskbasert scratch må dimensjonerast; dagens 16 MiB `/tmp`
er ikkje tilstrekkeleg.

Les berre avgrensa derivative-output. Publish sjekkar gjeldande lease-token
og at lease ikkje er utgått; ein gammal worker får aldri overskrive eit
nyare resultat. Preview-status er separat frå `analysis_status`. OOM,
timeout og ugyldig fil gir avgrensa retry/feila preview, men originalen er
framleis tilgjengeleg. Ingen EXIF-rotasjon eller re-encoding av originalen.

Agent-vision og genereringsreferansar må bruke avgrensa derivat eller eiga
køoppgåve før aktivering. Video blir lagra utan transkoding; nettlesaren
spelar av støtta kodekar. Poster-uttrekk er ei seinare worker-oppgåve.

## Akseptanse og drift

Test eksakt hash for store JPEG, motion-photo, PNG, HEIC og video; samtidige
kvotereservasjonar, conflicting retry, dobbel complete, tilgangstap,
slow clients, kansellering, ranges og EOF. Test stale lease, worker-kill,
timeout og full disk. Backup/restore skal bevare originalar og både gamle
og nye lesarar. Aktiver aldri store filer før pending-preview og avgrensa
agentlesing er ferdige.

PostgreSQL hadde om lag 4,6 GiB ledig på 8 GiB PVC ved siste kontroll.
Set eit eksplisitt budsjett for originalar, WAL, backups og scratch før
stor-video-aktivering. Objektlager er neste lagringsalternativ ved vekst,
ikkje eit krav for første protokoll. Canary og prod følgjer CI/CD og GitOps.
Rollback må minst vere til ein release med dual reader for nye blokker.
