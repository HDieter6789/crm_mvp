# NextGen CRM

Ein eigenständiges, von Grund auf neu geschriebenes CRM-Fundament: Pipelines
(Deals), Kontakt-Timeline, Lead Scoring, ein einfacher Workflow-Automatisierungs-
Engine, eine Power-Dialer-Oberfläche und ein flexibles Custom-Field-System.

Dies ist eine **eigenständige, neue Codebasis** unter
`C:\Users\jan-a\source\repos\nextgen-crm`. Es besteht **keine Code- oder
Datenbankverbindung** zum bestehenden Projekt `crm-service-hub` — dieses wurde
für diese Arbeit nicht angefasst. Die Funktionskonzepte (Pipelines,
Kontakt-Timelines, Workflow-Automatisierung, Outbound-Dialing, Lead Scoring)
sind generische, in der CRM-Branche allgemein bekannte Konzepte; es wurde kein
proprietärer Code oder Branding eines bestimmten Anbieters übernommen oder
reverse-engineered.

## Stack

- **Next.js 16** (App Router, `src/`-Verzeichnis), React 19, TypeScript
- **Tailwind CSS v4** + **shadcn/ui** (neutrale Farbpalette, kein Vendor-Branding)
- **Prisma ORM 6** mit PostgreSQL-Datasource
- **tRPC 11** als typisierte API-Schicht (`src/server/api/routers/*`)
- **lucide-react** Icons, **cmdk** für die Befehlspalette (Strg/Cmd+K)

> **Hinweis zur Next.js-Version:** `create-next-app@latest` hat Next.js 16.4
> installiert — neuer als die vom Auftrag geforderte Mindestversion "14+",
> aber kompatibel dazu. Next 16 bringt ein neues, experimentelles
> "Cache Components"/PPR-Caching-Modell, das standardmäßig aktiviert wird.
> Für dieses Projekt wurde es in `next.config.ts` bewusst **deaktiviert**
> (`cacheComponents: false`), weil es bei einer datenintensiven CRUD-Anwendung
> wie einem CRM fast jede datenladende Komponente in `<Suspense>`/`use cache`
> zwingen würde, nur um die Build-Zeit-Prerendering-Prüfungen zu erfüllen.
> Stattdessen wird klassisches, request-basiertes dynamisches Rendering
> verwendet — das Standardverhalten, das man von Next.js 14/15 kennt.

## Architektur-Entscheidungen (wo der Auftrag Spielraum ließ)

### Auth

Kein NextAuth/Auth.js, sondern ein **minimales, selbst geschriebenes
JWT-Setup** (`src/server/auth/`):

- Passwort-Hashing mit `bcryptjs`.
- Ein mit `jose` signierter JWT wird nach erfolgreichem Login in einem
  `httpOnly`-Cookie (`nextgen_crm_session`) gespeichert.
- `src/proxy.ts` (Next.js-16-Proxy, früher `middleware.ts`) verifiziert das
  Cookie (nur Signatur via `jose`, kein Prisma) und leitet bei
  fehlender/ungültiger Session auf `/login?from=…` um.
- Der tRPC-Context liest die Session serverseitig erneut (`getSession()`)
  und stellt sie als `ctx.session` bereit; `protectedProcedure` erzwingt sie.
- **Widerruf (#50):** Der JWT enthält den Claim `tv` = `User.tokenVersion`.
  `getSession()` (`src/server/auth/verify.ts`) lädt pro Request genau
  `id, role, tokenVersion` des Users und lehnt den Token ab, wenn der User
  gelöscht ist oder `tv` abweicht (tRPC → 401, Dashboard-Seiten → `/login`).
  Die Rolle kommt dabei aus der DB, nicht aus dem Token. Kein Cache über
  Requests hinweg. `src/proxy.ts` prüft weiterhin nur die Signatur (keine
  DB-Abfrage im Proxy) und ist damit nur eine Vorprüfung.
- **Logout beendet alle Sessions des Users:** `auth.logout` erhöht
  `tokenVersion` und löscht das Cookie. Dadurch werden *alle* bisher
  ausgestellten Tokens dieses Users ungültig, auch in anderen Browsern und
  auf anderen Geräten. Wer künftig Passwortwechsel oder Rollenänderung
  einbaut, muss dort `tokenVersion` ebenfalls erhöhen.

**Changelog – Breaking (#50):** Tokens ohne `tv`-Claim (vor diesem Release
ausgestellt) werden abgelehnt. Nach dem Deploy (Migration
`20261208091228_user_token_version`, fügt `User.tokenVersion INT NOT NULL
DEFAULT 0` hinzu) müssen sich alle Nutzer einmal neu einloggen.

**Warum nicht NextAuth/Auth.js:** Das Projekt ist auf das sehr aktuelle
Next.js 16 / React 19 gepinnt. Eine handgeschriebene, vollständig
nachvollziehbare Sign/Verify-Logik ohne Versions-Kompatibilitätsrisiko war
hier der pragmatischere Weg. Für Produktion würde man Refresh-Token-Rotation
ergänzen oder auf NextAuth/Auth.js wechseln, sobald dessen Next-16-Unterstützung
stabil ist.

**Demo-Zugang nach dem Seed:** `admin@nextgen-crm.local` / `admin1234`

### CustomFieldValue-Speicherung

`CustomFieldValue` nutzt **typisierte Spalten** (`valueText`, `valueNumber`,
`valueDate`, `valueBoolean`) passend zum deklarierten
`CustomFieldDefinition.type`, plus `valueJson` als Fallback für
RELATION-Werte (ID oder ID-Array) und komplexere FORMULA-Ergebnisse — statt
eines einzigen untypisierten JSON-Blobs. Das hält einfache Werte
abfragbar/sortierbar/indexierbar auf DB-Ebene, während Admins trotzdem beliebige
Felder ohne Migration anlegen können.

### Polymorphe Verknüpfungen

Prisma kennt keine native polymorphe Relation. Tabellen, die an mehr als
einen Entitätstyp hängen können (`ActivityEvent`, `CustomFieldValue`, `Task`,
`Document`, `PageView`) nutzen daher ein `entityType` + `entityId`-Paar statt
mehrerer nullable Fremdschlüssel — der verbreitete Prisma-Workaround für
Polymorphie. Die referenzielle Integrität dafür wird in der
tRPC/Service-Schicht sichergestellt, nicht von der Datenbank selbst.

## Zwei Wege zu einer echten Postgres-Datenbank

In dieser Entwicklungsumgebung ist **kein Docker installiert und kein lokaler
Postgres-Server erreichbar** — `prisma migrate dev` / `prisma db seed` konnten
hier deshalb **nicht gegen eine echte Datenbank ausgeführt werden** (siehe
Abschnitt "Was wurde verifiziert" unten). Sobald eine der beiden folgenden
Optionen eingerichtet ist, funktionieren diese Befehle:

### Option A: Docker Desktop (kostenlos) + mitgeliefertes `docker-compose.yml`

```bash
# 1. Docker Desktop installieren (falls noch nicht vorhanden)
# 2. Postgres starten
docker compose up -d

# 3. .env anlegen (falls noch nicht vorhanden)
cp .env.example .env
# .env.example passt bereits zu docker-compose.yml (User/Passwort/DB-Name
# nextgen_crm / nextgen_crm_dev_password / nextgen_crm)

# 4. Schema anwenden + seeden + starten
npx prisma migrate dev --name init
npx prisma db seed
npm run dev
```

### Option B: Kostenloses Supabase-Projekt

```bash
# 1. Auf supabase.com ein kostenloses Projekt anlegen
# 2. Im Supabase-Dashboard unter Project Settings → Database die
#    Connection-String (URI) kopieren
# 3. .env anlegen und DATABASE_URL auf die Supabase-URL setzen
cp .env.example .env
# DATABASE_URL="postgresql://postgres:[PASSWORT]@db.[PROJECT-REF].supabase.co:5432/postgres"

# 4. Schema anwenden + seeden + starten
npx prisma migrate dev --name init
npx prisma db seed
npm run dev
```

Es wird **keine kostenpflichtige Datenbank oder Cloud-Ressource** benötigt —
beide Wege sind im kostenlosen Tarif nutzbar.

## Was wurde tatsächlich verifiziert (ohne laufende Datenbank)

Da in dieser Umgebung keine Postgres-Instanz erreichbar war, wurde explizit
**nicht** behauptet, dass Migrationen/Seed/CRUD gegen eine echte Datenbank
gelaufen sind. Stattdessen wurde Folgendes tatsächlich ausgeführt und
verifiziert:

1. `npx prisma format && npx prisma validate` — Schema ist syntaktisch und
   semantisch korrekt. ✅ Erfolgreich.
2. `npx prisma generate` — generiert den typisierten Prisma Client rein aus
   der Schemadatei (keine DB-Verbindung nötig). ✅ Erfolgreich
   (`Generated Prisma Client (v6.19.3)`).
3. `npx tsc --noEmit` — typprüft die gesamte App inkl. aller tRPC-Router
   gegen die generierten Prisma-Client-Typen. ✅ Erfolgreich, keine Fehler.
4. `npm run build` (`next build`) — vollständiger Next.js-Produktionsbuild
   inkl. interner Typprüfung und Prerendering aller statischen Routen.
   ✅ Erfolgreich, keine Fehler.
5. `npx tsx scripts/verify-workflow-engine.ts` — eigenständiges
   Verifikationsskript für die reine Workflow-Engine-Logik **ohne Datenbank**
   (siehe unten). ✅ 22/22 Assertions bestanden.
6. `npx tsx scripts/verify-sipgate-sync.ts` — Rufnummer-Normalisierung und
   die Zuordnungs-/Idempotenz-Logik des sipgate-Syncs gegen einen simulierten
   Datensatz (kein echtes DB), **plus** ein echter Live-Aufruf gegen
   `api.sipgate.com` mit einem realen Personal Access Token. ✅ 15/15
   Assertions bestanden; das Live-Konto hatte zum Testzeitpunkt 0
   Anruf-Einträge (neuer/ungenutzter Account), daher ist die genaue
   Feldstruktur eines echten, nicht-leeren Eintrags noch unbestätigt — siehe
   Kommentar in `client.ts`.

**Was dadurch NICHT bewiesen ist** und eine echte Datenbank braucht:

- Dass `prisma migrate dev` die Migration tatsächlich fehlerfrei gegen
  Postgres anwendet.
- Dass `prisma db seed` (`prisma/seed.ts`) tatsächlich fehlerfrei durchläuft
  und sinnvolle Daten erzeugt (das Skript ist typsicher und wurde sorgfältig
  gegen das Schema geschrieben, aber **nicht ausgeführt**).
- Dass die tRPC-Mutationen (Create/Update auf Person/Company/Deal, Workflow-
  Trigger, ERP-Export-Log, Lead-Scoring-Neuberechnung) im echten
  Request/Response-Zyklus gegen eine echte Datenbank funktionieren.
- Dass `npm run dev` fehlerfrei startet und sich im Browser bedienen lässt.

### Workflow-Engine-Verifikationsskript im Detail

`scripts/verify-workflow-engine.ts` (ausführbar via
`npm run verify:workflow-engine`) prüft **ohne jede Datenbankverbindung**:

- `evaluateConditions` (`src/lib/conditions.ts`) gegen mehrere handgebaute
  Entity-States — inkl. exakt des Beispiels aus dem Auftrag
  (`stage=CLOSED_WON` UND `amount>50000`).
- `runWorkflowsForEvent` End-to-End, aber mit einem In-Memory-Mock anstelle
  von Prisma: Es wird geprüft, dass bei passenden Bedingungen genau die
  richtigen Action-Executors (`createRecord`, `assignTask`) mit den
  richtigen Daten aufgerufen werden, dass bei nicht passenden Bedingungen
  **nichts** ausgeführt wird, und dass ein unbekannter Action-Typ übersprungen
  statt eine Exception zu werfen.
- `sendWebhook` wird gegen einen **echten, lokal gestarteten HTTP-Server**
  getestet (nicht gemockt) — das Skript startet einen Node-HTTP-Server auf
  einem freien Port, lässt die Engine real per `fetch()` dorthin posten, und
  prüft den tatsächlich empfangenen Request-Body.

Tatsächliche Ausgabe beim Ausführen: **22 passed, 0 failed.**

## Projektstruktur (Kurzüberblick)

- `prisma/schema.prisma` — vollständiges Datenmodell (siehe Kommentare im
  Schema für Design-Entscheidungen).
- `prisma/seed.ts` — Seed-Daten inkl. Admin-User, Beispiel-Workflow (exakt
  dem Auftragsbeispiel entsprechend), Beispiel-Validierungsregel,
  Lead-Score-Regeln, einer Beispielfirma/-person/-deal.
- `src/server/api/` — tRPC-Router (ein Router pro Domäne) + `root.ts`.
- `src/server/validation/engine.ts` — Validierungs-Engine (vor
  Person/Company/Deal-Mutationen verdrahtet).
- `src/server/leadScoring/engine.ts` — reine Lead-Scoring-Funktion +
  DB-Wrapper, nach jedem neuen `ActivityEvent` einer Person aufgerufen.
- `src/server/workflow-engine/` — Engine, Action-Registry, drei echte
  Action-Executors (`createRecord`, `assignTask`, `sendWebhook`), verdrahtet
  in den Deal-Update-Mutation.
- `src/server/erp/exportDeal.ts` — Dual-Write-Pattern bei `CLOSED_WON`.
- `src/app/(dashboard)/` — Dashboard-Layout mit Sidebar + Cmd+K-Palette,
  sowie alle Hauptseiten (Dashboard, Smart Views, Kontakte, Deals, Sequenzen,
  Workflows, Datenmodell-Einstellungen).
- `src/components/contacts/` — Split-Screen-Kontaktansicht (linke Spalte:
  Stammdaten + Custom Fields + offene Aufgaben; rechte Spalte: filterbare
  Aktivitäts-Timeline).
- `src/components/dialer/` — Power-Dialer-Leiste + Dialer-Session-Context.

## Vollständig implementiert vs. bewusst gestubbt

**Vollständig implementiert (echter Code, echte tRPC+Prisma-Anbindung):**

- Komplettes Prisma-Schema (alle im Auftrag genannten Modelle).
- Auth (Login/Logout, Session-Cookie, Route-Schutz per Middleware).
- Validierungs-Engine, verdrahtet in Person/Company/Deal-Mutationen.
- Lead-Scoring-Engine, verdrahtet in `activityEvent.create`.
- Workflow-Engine inkl. drei echten Action-Executors, verdrahtet in
  `deal.update` bei Stage-Wechsel.
- ERP-Dual-Write-Log bei `CLOSED_WON` (echter, konfigurierbarer Webhook-POST
  mit klarer Warnung, wenn `ERP_WEBHOOK_URL` nicht gesetzt ist).
- Workflow-Aktion `sendWebhook` mit SSRF-Schutz: Workflows anlegen/ändern nur
  für `ADMIN`; URLs werden beim Anlegen und vor jedem Aufruf (nach
  DNS-Auflösung) geprüft — nur http/https (in Produktion nur https), keine
  Zugangsdaten, keine internen/privaten/link-local Ziele, keine Redirects,
  10 s Timeout. Ausnahmen (z. B. lokaler Test-Empfänger) über
  `WEBHOOK_ALLOWED_HOSTS` (kommasepariert, `host` oder `host:port`).
  Für die Live-E2E-Tests gibt es dafür den lokalen Webhook-Catcher
  `scripts/webhook-catcher.mjs` (lauscht nur auf Loopback, Standard
  `127.0.0.1:4999`, protokolliert nach `/tmp/webhook-catcher.log`, beendet
  sich nach `--ttl` Sekunden selbst): Start mit
  `npm run qa:catcher -- --ttl 3600 &`, Stop mit `npm run qa:catcher:stop`.
- Split-Screen-Kontaktdetailansicht inkl. dynamischer Custom-Field-Darstellung,
  Aufgabenliste (inline erstellen/erledigen) und filterbarer Timeline.
- Power-Dialer-Leiste inkl. echter `Call`-Erstellung per tRPC und
  Fortschritts-/Auto-Advance-Logik über eine Smart View.
- Kanban- und Tabellenansicht für Deals mit Stage-Wechsel (löst Workflows aus).
- Workflow- und Sequenz-Verwaltung (strukturierte Formulare).
- Datenmodell-Einstellungsseite (Custom Fields anlegen/auflisten).
- Cmd+K-Befehlspalette (echte Navigation + Live-Kontaktsuche, kein
  Dekorationselement).
- **sipgate-Anruf-Historien-Sync** (`src/server/integrations/sipgate/`):
  echter REST-Client gegen `GET https://api.sipgate.com/v2/history`
  (Personal-Access-Token-Auth), Rufnummer-Abgleich gegen `Person.phone`,
  idempotenter Upsert in `SipgateCallLog`, gespiegelter `Call`-Datensatz bei
  Treffer (taucht automatisch in der Kontakt-Timeline auf). Manuell
  anstoßbar über die Seite „Integrationen“. Hinweis: `/v3/history` (sipgates
  eigene Doku) lieferte bei diesem Account 404 — `/v2/history` ist der
  tatsächlich funktionierende Endpunkt, siehe Kommentar in `client.ts`. Die
  separate sipgate-Option, einen eigenen MCP-Server
  (`https://api.sipgate.com/mcp`, "Conversation Intelligence") an einen
  KI-Assistenten anzubinden, ist davon unabhängig und wird hier nicht
  genutzt — das ist ein anderes Produkt für ad-hoc-Abfragen durch einen
  Assistenten, kein Baustein für diese Anwendung.

**Bewusst als Platzhalter/Stub markiert (mit `// TODO(next step)`-Kommentar
im jeweiligen File):**

- `initiateTwilioCall()` (`src/components/dialer/initiateTwilioCall.ts`) —
  keine echte WebRTC/Twilio-Audioverbindung; braucht `@twilio/voice-sdk` +
  einen Token-Endpunkt (`TWILIO_ACCOUNT_SID`/`TWILIO_AUTH_TOKEN`/etc.).
- `app/api/track/route.ts` — Tracking-Ingestion-Endpunkt für `PageView`,
  antwortet aktuell mit 501 und loggt nur.
- `src/server/integrations/imapSync.ts` — IMAP-Reply-Erkennung zum
  automatischen Pausieren von `SequenceEnrollment`.
- `src/server/jobs/sequenceWorker.ts` — BullMQ-artiger Worker, der fällige
  `SequenceStep`s tatsächlich verschickt.
- Transcript/Summary auf `Call` — Felder existieren im Schema, aber keine
  OpenAI-Anbindung.
- Datei-Upload für `Document` — nur externe URL wird gespeichert, kein
  echter S3/SharePoint-Upload-Flow.

## Noch nicht umgesetzt / nächste Schritte

- **Twilio Voice Calling**: echte Browser-zu-Telefon-Verbindung im Power
  Dialer (`@twilio/voice-sdk`, Token-Endpunkt, TwiML-App).
- **OpenAI-Transkription/-Zusammenfassung** für `Call.transcript`/`summary`.
- **E-Mail-Tracking-Endpunkt** (`/api/track`) — aktuell nur Stub.
- **IMAP-Auto-Enrichment / Reply-Erkennung** für Sequenzen.
- **S3/SharePoint-Datei-Upload** für `Document` (aktuell nur externe
  URL-Referenz).
- **BullMQ-Sequenz-Worker**, der Sequenzschritte tatsächlich zeitgesteuert
  verschickt.
- **Zeitgesteuerte sipgate-Synchronisation**: aktuell nur manueller Button
  auf der Integrationen-Seite, kein Cron/BullMQ-Job, der automatisch
  regelmäßig synchronisiert.
- **Echter ERP-Endpunkt** (aktuell nur strukturiertes Payload-Logging +
  optionaler generischer Webhook-POST).
- **Visueller Drag-and-Drop-Workflow-Builder** — aktuell ein strukturiertes
  Formular passend zum Schema, keine Canvas-UI.
- **Vollständig benutzerdefinierte Objekttypen** (`CustomObjectDefinition`)
  — das Schema existiert, aber es gibt noch keine generische
  Datensatz-Tabelle/UI für komplett neue Objekttypen (nur zusätzliche
  Felder auf den drei Kernobjekten Person/Company/Deal).
- Weiterer Ausbau der Deals-Kanban-Ansicht (z. B. echtes Drag-and-Drop statt
  Stage-Dropdown pro Karte) — im Auftrag explizit als "solide, aber
  einfachere Umsetzung" vorgesehen.
