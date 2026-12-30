# Emoji-smia

Ein krets kan lage sine eigne emojiar frå ein logo. Dei blir brukte i meldingar og reaksjonar i kanalane til kretsen, side om side med dei vanlege.

## Frå logo til emoji

1. Personen vel, slepp eller limer inn ein logo (PNG, JPEG, WebP, GIF eller SVG, høgst 8 MiB).
2. Nettlesaren teiknar han om med få, flate fargar (`frontend/src/emoji-trace.ts`). Bakgrunnen blir fjerna. Har logoen eit namn ved sida av symbolet, blir berre symbolet brukt. Forsvinn kanten på lys eller mørk botn, får emojien ein kant rundt. Logoen forlèt ikkje eininga.
3. Personen kan justere fargar, detaljar og kant, og ser resultatet stort og i bruksstorleik på lys og mørk botn.
4. Er ein modell sett opp, kan personen be Santorini teikne logoen eller føreslå namn og søkjeord. Då, og berre då, blir biletet sendt til tenaren og vidare til modellen. Det blir ikkje lagra.
5. Namnet er 2–24 små bokstavar, tal, `-` eller `_`, og byrjar med ein bokstav. Det er unikt i kretsen.

## Kva tenaren slepp gjennom

Tenaren stolar korkje på nettlesaren eller modellen. `src/emoji_svg.rs` les teikninga med ei fast liste over lovlege element og attributt og skriv ho på nytt. Alt ukjent blir avvist: stil, skript, tekst, bilete, lenkjer, tilvisingar og einingar. Resultatet har alltid `width="64" height="64"` og `viewBox`, høgst 64 former og 16 KiB.

Klienten viser teikninga berre som `<img>` med `data:`-adresse og eigen storleik på elementet. Ho blir aldri sett inn som markup i sida. Ein emoji kan difor ikkje bli stor, sjølv utan stilark.

## API

Alle rutene krev innlogga konto, `x-sproyt-account` og medlemskap i kretsen.

| Rute | Verknad |
| --- | --- |
| `GET /api/v1/circles/{id}/emojis` | `emojis` og `assistant` (om Santorini kan brukast). |
| `POST /api/v1/circles/{id}/emojis` | `{name, words, svg}` → 201. 409 når namnet er teke eller kretsen har 100. |
| `DELETE /api/v1/circles/{id}/emojis/{emoji_id}` | Eigar og moderator, eller den som laga emojien. |
| `POST /api/v1/circles/{id}/emojis/drawing` | Bilete inn, `{svg}` ut. |
| `POST /api/v1/circles/{id}/emojis/suggestion` | Bilete inn, `{name, words}` ut. |

Dei to siste bruker `SPROYT_VLLM_URL` og, når han er sett, `SPROYT_VLLM_API_KEY`. Utan adressa er knappane borte, og resten verkar som før. Høgst to førespurnader går samstundes, og kvar har 50 sekund. Eit avvist svar får eitt nytt forsøk med grunnen til avvisinga.

Ein reaksjon med `:namn:` blir teken imot berre når kretsen til kanalen har emojien. Å ta bort ein reaksjon er alltid lov.

## Data

Tabellen `circle_emojis` kjem med migrasjon 0086. Han følgjer kretsen når kretsen blir sletta. Kontoeksporten har eigne teikningar i `emojis_created`. Når ein konto blir sletta, står emojien att utan namnet på den som laga han. Oppretting og fjerning blir loggførte som `circle.emoji_created` og `circle.emoji_removed`.

Migrasjonane 0085 og 0086 legg berre til kvar sin tabell. Oppgraderinga er prøvd isolert mot PostgreSQL 16 med produksjonsversjonen `7c73e3a` og den nye versjonen på same database: den gamle heldt fram medan skjemaet vart endra, las meldingar og reaksjonar frå den nye, og tålte omstart mot skjema 86. Han viser ein kretsemoji som `:namn:`. Den gamle migreringsjobben stoppar derimot mot skjema 86. Den prøva brukte ein database der 0071 alt var køyrd, og fanga difor ikkje at 0071 stod att i den delte databasen (sjå [familieappar](family-app-integrations-plan.md)). Flytt migreringsversjonen i både canary og produksjon, og behald han når appen går tilbake til ein eldre versjon.

## Ikkje med

Emojiar frå ein krets gjeld ikkje i direktemeldingar, Felles eller andre kretsar. Foto eignar seg dårleg til sporing; smia seier frå når teikninga er forenkla. Varsel, søk og innboks viser `:namn:` som tekst.
