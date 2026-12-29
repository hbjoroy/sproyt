# Kretsrom

Kretsrom er den nye utgåva av designspråket for Sprøyt. Kretsrom brukar eige oppsett frå `@sproyt/ui` 0.2.0. Sprøyt deler samtaledata, handlingar og kladdar mellom begge visingane. Slå på **Prøv Kretsrom** under **Innstillingar → Utsjånad og bruk**. Valet gjeld denne nettlesaren og kan slåast av medan ein brukar appen.

Målet er at ein ven skal kjenne att gjengen, sjå kven som sa kva og svare med éi hand. Varm papirflate og kolgrått mørkt tema, bølgja og nynorsken er vidareførte kjenneteikn. Kretsen grupperer kanalane. Tekst, fokusmarkeringar og trykkflater skal halde seg lesbare når det vert trongt.

## Prototypen som målestokk

Dei åtte originale skissene ligg i [prototypearkivet](prototypes/kretsrom/). [Kretsrom](prototypes/kretsrom/kretsrom.html) viser samtalen med Hyttegutta. [Mobilprat](prototypes/kretsrom/mobilprat.html) viser navigasjonen på telefon. [Verkstad aktiv](prototypes/kretsrom/verkstad-aktiv.html) viser korleis ein kjem attende til eit bilete som framleis blir laga.

Designsystem 0.2.1 har ei eiga stilfil for referansen. [Bygg og prøv prototypen](../packages/sproyt-ui/README.md#kretsrom-reference). Prøva brukar Sprøyt sin panelkontroll på stor skjerm. Kretsrom brukar den same kontrollen for side- og trådpanel i appen. Samtalevalet ved Vennekretsar opnar søk, direktemeldingar, favorittar og kanalvarsling. Medlemslista frå serveren gir eit kort utdrag frå siste synlege hovudmelding. Ved integrasjon skal vi prøve både kanal- og trådpanelet, også med ei breidd som allereie er lagra. Dei andre funksjonsprøvene står i [designrettleiinga](../packages/sproyt-ui/docs/design.md#kretsrom).

## Kva høyrer til denne utgåva?

| Status | Flater og åtferd |
| --- | --- |
| Innarbeidd | Tydeleg kretsnamn ved sida av kanalnamnet, samanhengande kanalgruppe, samanleggbare kretsar og «Skjulte kanalar». Bølgjesnarveg og synleg retur til kretsane på mobil. Rolegare meldingsrad, dato og ulestmarkør på same rad når dei fell saman. |
| Innarbeidd | Ein skjult bileteverkstad med ei aktiv eller ferdig bestilling kan opnast frå skrivefeltet i opphavssamtalen. Verkstaden opnar som sidepanel på stor skjerm og ark nedst på mobil. Eksisterande privat gjennomgang og godkjenning styrer vedlegget. |
| Innarbeidd | Under meldinga deler reaksjonar, Reager og svar same rad. Reager opnar ei fast rad: 👍 ❤️ 🔥 😂, tre eigne og ＋. ＋ opnar heile emojisettet med norsk søk, kategoriar og Fest reaksjonar. På telefon opnar ⋯ både handlingane og rada, så ein reaksjon tek to trykk. Skrivefeltet brukar same veljar. |
| Innarbeidd | Dei tre eigne er dei festa først, og så dei du brukar mest. Bruken følgjer kontoen (`/api/v1/me/emoji-use`) og tel halvparten etter 14 dagar. Ein emoji som blir ståande, held plassen sin. Ein ny må leie med eit halvt bruk før han tek over ein plass. |
| Innarbeidd | Kvar krets kan ha opptil 100 eigne emojiar. Alle medlemmene kan lage dei, frå «Frå kretsen» i veljaren eller frå kretsinnstillingane. Eigar og moderator kan fjerne alle, andre berre sine eigne. Meldingar og reaksjonar ber `:namn:`, og teksten står att når emojien er fjerna. Sjå [Emoji-smia](emoji-smia.md). |
| Prøvd i prototype | Grupperte meldingar frå same ven, trådsitat ved kladden, og mediefliser. |
| Ope | Korleis finne biletebestillingar frå andre kretsar. Korleis vise direktemeldingar, omtalar og ferdige bilete samstundes.  |
| Importert | Alle andre flater og interaksjonar kjem frå den redaksjonelle utgåva. Det omfattar mellom anna Arbeid, arrangement, agentoppsett, medlemskap, innboks, innstillingar, reaksjonsveljar og handtering av opplastingar. |

**Importert** er status i designarbeidet. Ein importert komponent brukar dei same kjeldetypane, tilgangssjekkane og handlingane som før. Når ei flate vert vurdert, kan ein ta henne inn i Kretsrom slik ho er, eller tilpasse henne. Oppdater rada når endringa kan prøvast i sjølve appen.

Utgåvespesifikke stilreglar ligg i `frontend/src/ui/kretsrom.css` og gjeld berre når React-rota har `data-design="kretsrom"`. Delte komponentar og temafargar har framleis éin eigar i `packages/sproyt-ui`. Prototypedata og simulerte innsendingar høyrer til i skissene.

## Til neste drøfting

Prøv to kretsar som begge har ein kanal kalla #Prat. Byt krets med ein halvskriven kladd, opne ei skjult kanalgruppe og gå tilbake. Prøv også ein tråd med eit bilete på veg og ei omtale frå ein ven. Sjå etter om mottakaren, leseposisjonen og vegen attende er tydelege på telefon.
