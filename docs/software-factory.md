# Programvarefabrikken: Heart og Mine oppgåver

Denne integrasjonen tek imot den eigne `programvarefabrikk/software-delivery/1.0.0`
definisjonen. Ho er ikkje eit generelt grensesnitt for å starte vilkårlege
Heart-definisjonar. Nye startar er av som standard:
`config.softwareFactoryEnabled: false` / `SPROYT_SOFTWARE_FACTORY_ENABLED=false`.

## Prosess og ansvar

Start → agentarbeid → treng vi mennesket? → Mi oppgåve → tilbake til agentarbeid.
Når arbeidet er klart, går det gjennom eit eige agentsteg for verifisering og
sluttføring. Kvar runde brukar same Heart-instans og nye task-/activation-ID-ar.
Agenten kan ikkje sende det menneskelege svaret. Eit fullført prosessløp er ikkje
i seg sjølv prov på at ei GitHub-sak eller intern sak er levert.

Heart eig aktiveringar, tildeling, historikk og idempotens. Fabrikkapplikasjonen
eig definisjonen og agentkontraktane. Sprøyt eig autentisering, kanaltilgang og
skjemaet. Fast koordineringskanal er Rocket-admins → Programvarefabrikk.

## Opptak, gjenoppretting og tilgang

Ein administrator må konfigurere ein aktiv `programvarefabrikk`-applikasjon,
kanalbinding `software-delivery` til den eksakte definisjonsversjonen og
applikasjonsbindinga gjennom dei eksisterande autoriserte domenekommandoane.
Den menneskelege mottakaren må vere faktisk medlem. MCP `start_factory_case`
krev den autentiserte agenten si `start_processes`-rett i akkurat kanalen og
avleier mottakar frå den stadfesta eigaren. Ingen rettar blir lagde til automatisk.
`get_factory_case` krev `read_history` og kontrollerer at saka høyrer til kanalen.

Før eit startkall blir ein kanonisk intensjon lagra atomisk i `process_links`
og `factory.intent`. Ho festar binding-ID/revisjon, applikasjon, definisjon-ID/
digest, motoradresse, mottakar og uendra startmetadata. Same request-ID med
anna innhald blir avvist. Replay brukar opphavleg intensjon også om nytt opptak
er slått av eller bindinga seinare blir endra. Berre den konfigurerte motoren
kan brukast. Kvittert instans blir festa i `factory.admitted`.

Bakgrunnsavstemming les høgst to uavklarte intensjonar per runde, med varig
rettferdig rotasjon. Ho kan berre finne ein allereie starta instans, ikkje starte
ein ny. Ei seinare tilbakekalling av initiatoren sperrar ikkje denne interne
gjenopprettinga. Alle interaktive lesingar og handlingar krev gjeldande tilgang.
Ingen v2-jobb blir lagt i den gamle v1-outboxen; generisk inspect/correlate
avviser fabrikksaker.

## Mine oppgåver og uklare svar

Fabrikkoppgåvene ligg i same Mine oppgåver-flate. Dei har ei separat, avgrensa
førespurnad og ein `(process_link_id, task_id)`-cursor. Dette bevarer den eldre
meldingscursoren og held andre oppgåvetypar synlege ved Heart-feil. Éi side
les høgst fire registrerte instansar; brukaren kan laste fleire sider.

Svarjournalen i nettlesaren er avgrensa til konto, sak og konkret aktivering.
Ho lagrar nøkkel og uendra svar før HTTP. Ved uklart utfall blir same kommando
brukt på nytt. Ved omlasting blir journalførte aktiveringar lesne direkte også
om dei har forlate den opne køa. Berre samsvarande autoritativt resultat kan
fjerne journalen; `completed` åleine er ikkje tilstrekkeleg. Eit anna registrert
svar blir vist som konflikt, med det lokale svaret bevart. Lokal lagringsfeil
hindrar innsending og held utkastet i skjemaet.

Fullføring krev innlogga menneske, eksakt `x-sproyt-account`, gjeldande kanalrett,
rett instans/namespace/node og faktisk Heart-assignee. Scope-overstyrte oppgåver
blir avviste. Agentar får ikkje fullføre menneskeoppgåva gjennom HTTP eller MCP.

## Portar før aktivering

1. Heart PR #26 og Sprøyt-integrasjonen skal vere reviewa og CI-grøne.
2. Kartlegg faktisk deling av Heart-databasen og alle schedulerar. Alle må
   støtte sløyfer før første sykliske definisjon/instans blir teken inn.
3. Bruk GitOps for motorimage og konfigurasjon. Om oppgraderinga krev endringar
   i produksjonsverdiane, må det ha eige uttrykkeleg produksjonsløyve.
4. Opprett eit avgrensa eksternt worker-oppsett med trygg transport og
   namespace-/task-type-avgrensa credential. Kanalnøkkelen er ikkje Heart-admin.
5. Registrer den reviewa definisjonen og domenebindingane, slå på opptak i
   Canary og køyr éi reell sak med faktisk menneskeoppgåve. Kontroller readiness,
   køyrande image og Argo Synced/Healthy. Ikkje importer eller lukk backlogg.

Kjelde- og isolerte testresultat er ikkje ei stadfesting av utrulling. Det er
ingen ny migrering i dette adapteret; eksisterande brukarinnhald blir bevart.
