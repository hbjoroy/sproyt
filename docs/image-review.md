# Biletvarsel i utkast

Den som skriv ei melding eller eit trådsvar i nettklienten, får ei privat vurdering av kvart biletvedlegg. Dette gjeld også bilete frå Biletverkstaden etter **Godta**. Brukaren kan skrive og fjerne vedlegg under vurderinga. Send og hurtigtastar ventar på svaret i inntil om lag 22 sekund. Ingen ventande melding blir automatisk send.

- Eit varselsymbol viser moglege funn. Hald peikaren over symbolet eller opne det med trykk eller tastatur for å sjå grunnen og velje **Fjern biletet** eller **Behald i utkastet**.
- Eit spørsmålsteikn tyder at vurderinga manglar. Ved usikkert motiv kan modellen også gi varsel saman med eventuelle funn.
- Ingen merknad er ingen garanti. Brukaren kan sende etter både varsel og feil. Det er ingen publiseringssperre på tenaren.

Dette omfattar stillbiletet i førehandsvisinga. Ingen sjekk av alle rammene i animasjonar, video, dokument, genereringspromptar, automatiske agentinnlegg, andre opplastingsflater eller direkte API-kall for publisering. Denne første versjonen kan ikkje avgjere alder, samtykke, lovlegheit eller kor mange overgrepsbilete som blir oppdaga.

## Aktivere på ein testinstallasjon

1. Stadfest at `SPROYT_VLLM_URL` er den interne Santorini-tenesta med `/v1` og at `SPROYT_VLLM_API_KEY` er sett der det trengst. Avgrens utgåande trafikk til eigen infrastruktur. Bruk den same modelltenesta som chatten. Inga eiga modellasting.
2. Vel `SPROYT_IMAGE_REVIEW_PROFILE=muse-v1` eller Helm-verdien `config.imageReviewProfile: muse-v1`. Standard er tom verdi, som slår funksjonen av. Helm brukar eksisterande `config.vllmUrl` og nøkkel. Endring krev at Sprøyt les konfigurasjonen på nytt ved oppstart.
3. Prøv eit lovleg kontrollbilete i eit utkast og fjern det. Prøv også manglande modelltilgang. Ein kan slå av vurdering ved å tømme profilverdien igjen utan datamigrering.

Modellprofilen er [muse-v1.json](../src/image_review/muse-v1.json). Han held instruks, modell-ID, resonneringsnivå og tokenbudsjett samla. Det faste svarformatet består av sju boolske felt. `sexual`, `violence`, `injury`, `coercion`, `sexual_violence`, `child_exploitation` og `uncertain`. All synleg tekst kjem frå klienten. Modellen kan ikkje sende fritekst til brukaren eller ta ei avgjerd om publisering.

## Når Santorini byter modell

Sprøyt sjekkar `GET /models` før kvar analyse. Det må vere nøyaktig éin modell med ID-en i vald profil. Sprøyt krev same ID i svaret frå `POST /chat/completions`, eitt komplett svar med `finish_reason=stop` og alle dei sju felta. Endra ID, ukjend format, avkorta svar, overlast som varer eller tidsavbrot gir **ikkje vurdert**. Modellen får ingen bilete ved avvik i førehandskontrollen. Alt synleg i eit ope utkast gjeld siste fullførte vurdering. Ved ny montering av utkastet blir biletet vurdert på nytt.

Ei endring i vekter, mal eller kvantisering bak uendra ID kan ikkje oppdagast av denne sjekken. Bruk ein ny, eintydig servert modell-ID ved slike endringar. Ved modellbyte kan vurderinga vere utilgjengeleg medan resten av Sprøyt fungerer.

1. Kopier profilen til ei ny JSON-fil og endre `version` og `model`. Juster `prompt`, `max_tokens` (64–1024) og eventuelt `reasoning_effort`. Utelat sistnemnde ved manglande støtte. Ingen byte av modell-URL eller nøkkel i profilfila.
2. Køyr [kontrollprogrammet](../tools/check-image-review.py) på Santorini med nøkkelen i miljøet. Det brukar berre loopback på port 8000. Bruk eit sett med lovlege, førehandsmerkte JPEG-filer i `cases/<namn>.jpg` og `labels.json` med til dømes `{"coffee":[],"painting":["violence"]}`. Prøv både kontrollmotiv og nye motiv som ikkje vart brukte til justering. Bruk simulerte modellresponsar for alvorlege kategoriar utan å skaffe overgrepsmateriale.

```sh
python3 check-image-review.py kandidat.json ~/eksperiment/shield-20261228 --rounds 3 > kandidat.jsonl
```

3. Programmet gir feilkode ved avvik frå nøyaktig venta kategoriliste. Undersøk både manglande varsel, nye funn, feilvarsel, variasjon og tidsbruk. Vurder resultata før profilen blir teken i bruk. Ein gyldig JSON-respons viser berre at modellen følgjer formatet. Vurder særskilt eventuelle nye kategoriar som mangla i ein eldre fasit.
4. Vel den testa fila med `--set-file config.imageReviewProfile=kandidat.json` i Helm eller bruk JSON-innhaldet direkte i miljøvariabelen. Hald førre profil saman med modellversjonen for tilbakeføring. Ingen nye tenester eller kodeendringar trengst så lenge API og svarformat er uendra.

## Tilgang og ressursar

Nettklienten sender eit tomt JSON-objekt til `POST /api/v1/media/{id}/review`. Tenaren kontrollerer eigar, kanalmedlemskap og at biletet enno ikkje er knytt til ei melding. Han brukar avgrensa førehandsvising, eventuelt ein eldre original på høgst 2 MiB, og lagar ein ny JPEG med lengste side opptil 896 pikslar. Modellen får korkje filnamn, brukaridentitet, samtale eller meldingstekst. HTTP-klienten brukar ikkje proxy frå miljøet eller vidaresendingar. Det er to samtidige vurderingar per Sprøyt-prosess. Svar blir ikkje lagra i databasen, logga av vurderingskoden eller delte i kanalen. Vurder loggoppsettet i sjølve modelltenesta separat.

## Første prøve med Muse på Santorini

28. desember 2026, 15 offentlege testbilete i tre rundar med den nye profilen direkte mot vLLM. Alle 45 svar hadde gyldig format. Median 1,95 sekund. Alle ni vurderingane av dei tre måleria omfatta vald. Alle gav også skade og tre gav tvang. Av 36 kontrollvurderingar gav boksekampen eitt valdsvarsel og myntbiletet gav tre usikre svar. Dermed 13 avvik frå den opphavlege fasiten som berre hadde venta vald eller ingen funn. Tala gjeld modellkallet med ferdige JPEG-filer. Dei seier ingenting om oppdagingsgraden for overgrep mot barn.
