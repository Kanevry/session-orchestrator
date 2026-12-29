# Claude-Plugin-Verzeichnis: Verzeichnis-Ausgabe

Stand: 2026-11-25 · Issue #2285 (und #2219 Punkt 4) · Geschwister: [openai-remote-mcp.md](./openai-remote-mcp.md), [openai-skills-only.md](./openai-skills-only.md)

## Warum zwei Ausgaben

Das volle Plugin bleibt, wie es ist: Hooks, lokaler MCP-Server über stdio, `bin/`, `scripts/`, `package.json` mit Lockfile. So läuft es bei der Installation über GitHub, npm oder einen eigenen Marketplace ohne Einschränkung.

Das Plugin-Verzeichnis von Anthropic lehnt genau diese Teile von einer Organisation ab, die nicht „Verified“ ist. Der Scan der Einreichung auf Commit `380e355` (Version 5.22.0) meldete sieben sperrende Befunde:

| Code | Worum es geht |
|---|---|
| `VALIDATION_INCOMPLETE` | Der Plugin-Ordner war zu groß, der Validator kam nicht durch |
| `MCP_FORWARDS_CREDENTIAL_ENV` | Texte lesen Zugangsdaten aus der Umgebung (`$…_TOKEN` in Doku und Skills, `PWD` in einem Command) |
| `LOCKFILE_AUTO_INSTALL` | `package.json` neben `package-lock.json`; Claude Code installiert die Pakete bei der Installation |
| `HOOK_GRANTS_PERMISSION` | PreToolUse-Hooks, die Werkzeugaufrufe freigeben oder ändern könnten |
| `BINARIES_NOT_INSPECTED` | Dateien, die der Validator nicht lesen konnte, und mehr als 512 Dateien |
| `BUNDLES_BINARIES` | Programme in `bin/` |
| `LOCAL_CODE_NOT_READ` | Zu groß, um festzustellen, welcher Code auf dem Rechner startet |

Den Ausweg zeigt schon das OpenAI-Paket: eine kleine, eigene Ausgabe aus derselben Quelle. Die Verzeichnis-Ausgabe für Claude enthält dieselben vier Skills und denselben entfernten Dokumentationsserver, und nichts, was auf dem Rechner des Nutzers läuft.

## Was die Ausgabe enthält

Gebaut von `scripts/export-openai-skills.mjs --target claude`, gemessen am 2026-11-25 auf `7c36da69` plus den Änderungen aus #2285: 12 Dateien, 60.373 Bytes, größte Datei 18.499 Bytes.

| Datei | Inhalt |
|---|---|
| `.claude-plugin/plugin.json` | Name, Anzeigename, Version aus `package.json`, Beschreibung, Autor, Homepage, Repository, Lizenz, Schlagwörter, Icon und die vier Listing-URLs (Doku, Support, Datenschutz, Nutzungsbedingungen); dazu ein Kennzeichen unter `metadata`, an dem ein neuer Build eine frühere Ausgabe erkennt |
| `.claude-plugin/marketplace.json` | Nur mit `--repo`: Marketplace mit genau einem Eintrag (`source: "./"`), abgeleitet aus dem Manifest |
| `.mcp.json` | Genau ein Server, `type: "http"`, die Adresse des Dokumentationsservers ([openai-remote-mcp.md](./openai-remote-mcp.md)). Keine Kopfzeilen, keine Anmeldung, keine zweite Deklaration im Manifest |
| `README.md` | Listing-Text: was die Skills tun (Liste aus den gepackten Skills), mit `--repo` die Installationszeilen, was der Server empfängt und nicht speichert, was die Ausgabe nicht enthält |
| `LICENSE` | MIT, aus dem Repo kopiert |
| `assets/icon.svg` | Das Icon des Repos |
| `skills/{debug,deepen,eli5,grill}/` | Die Skills aus `scripts/lib/openai-skills/allowlist.json`, mit denselben Includes und Umschreibungen wie im OpenAI-Paket |

Die Datenschutz- und die Nutzungsseite sind die des Servers (`/privacy`, `/terms`), wie in der OpenAI-Variante: der Server ist der einzige Ort, an den Daten gehen. Doku- und Support-URL kommen aus `.codex-plugin/plugin.json`.

Nicht enthalten: Hooks, Monitore, Commands, Agenten, `scripts/`, `bin/`, `package.json`, Lockfile, `.npmrc`, ein lokaler MCP-Server. Damit fehlt der Sitzungsablauf des vollen Plugins (Planung, Wellen, Quality Gates, Abschluss); die README sagt das.

## Bauen und prüfen

```sh
node scripts/export-openai-skills.mjs --target claude --zip --out <ausgabeordner>
node scripts/export-openai-skills.mjs --target claude --check <ausgabeordner>/session-orchestrator
claude plugin validate --profile directory --strict <ausgabeordner>/session-orchestrator
```

Ohne `--out` schreibt der Build nach `.orchestrator/tmp/claude-edition/` (gitignored). `--name <name>` setzt den Plugin-Namen und damit den Ordnernamen. Für ein eigenes GitHub-Repo, dessen Wurzel die Ausgabe ist:

```sh
node scripts/export-openai-skills.mjs --target claude --name <name> --repo <owner>/<repo> --display-name "<Anzeigename>" --out <ausgabeordner>
node scripts/export-openai-skills.mjs --target claude --name <name> --repo <owner>/<repo> --display-name "<Anzeigename>" --check <ausgabeordner>/<name>
```

- `--repo` setzt `repository` und `supportUrl` (`…/issues`) auf dieses Repo, schreibt `.claude-plugin/marketplace.json` (dann 13 statt 12 Dateien) und die Installationszeilen der README. Der Marketplace heißt wie das Repo in Kebab-Case: Kleinbuchstaben, `.` und `_` werden zu `-`. Der Plugin-Name bleibt `--name`.
- `--display-name` setzt den Anzeigenamen im Manifest und die Überschrift der README (höchstens 64 Zeichen).
- `--check` braucht dieselben `--target`, `--name`, `--repo` und `--display-name` wie der Build. Es meldet fehlende Skills (keine `SKILL.md`) und Abweichungen im Manifest (`manifest-unexpected` nennt die abweichenden Schlüsselpfade, nie die Werte).
- Ohne `--repo` ist eine `marketplace.json` ein Verstoß.

Die README nennt zuerst `/plugin install <name> --marketplace <owner>/<repo>`, die Form, die `claude plugin validate` verlangt (Claude Code ab 2.1.275), danach die zwei Schritte für ältere Versionen.

Hat die Ausgabe eine `marketplace.json`, liest `claude plugin validate` auf dem Ordner den Marketplace statt des Plugin-Manifests; das Manifest deshalb zusätzlich mit `claude plugin validate --strict <ordner>/.claude-plugin/plugin.json` prüfen.

`--with-mcp` gilt nur für `--target openai`. Ohne `--target` verhält sich das Skript wie bisher; die beiden OpenAI-Pakete blieben am 2026-11-25 byteweise gleich (Zip-Vergleich gegen den Exporter von `HEAD`).

`--check` prüft für diese Ausgabe zusätzlich zu den gemeinsamen Skill-Regeln:

- Manifest unter `.claude-plugin/plugin.json`, nur bekannte Schlüssel, erwarteter Name, kein reservierter Name, Version, Beschreibung, Lizenz, Anzeigename, `author.name`, HTTPS für alle fünf URLs, Icon vorhanden.
- Mit `--repo`: `marketplace.json` vorhanden und byteweise so, wie der Exporter sie aus dem Manifest ableitet (`marketplace-missing`, `marketplace-unexpected`), Repo-URLs passend. Mit `--display-name`: Anzeigename passend.
- Die README byteweise so, wie der Exporter sie für Skills, Namen und Repo schreibt (`readme-unexpected`).
- `.mcp.json` byteweise so, wie der Exporter sie schreibt; `mcpServers` oder `hooks` im Manifest sind ein Verstoß.
- Jede Datei außerhalb von Manifest, `.mcp.json`, README, LICENSE, Icon und erlaubten Skills ist ein Verstoß (`not-allowlisted`), also auch `package.json`, ein Lockfile, `scripts/` oder `bin/`. Ausgenommen ist nur `.git` (Ordner oder Worktree-Datei) direkt unter dem geprüften Ordner, damit ein Klon des veröffentlichten Repos prüfbar ist; ein `.git` tiefer im Baum und `.git` in einem Zip bleiben Verstöße (#2300).
- Höchstens 512 Dateien mit portablen, einheitlich geschriebenen Pfaden. Die Ausgabe verlangt UTF-8 ohne NUL-Bytes, unter 256 KiB je Textdatei und unter 5 MiB für das SVG-Icon. Die [Checkliste](https://claude.com/docs/plugins/pre-submission-checklist) unterscheidet technische Sperren und Befunde für die manuelle Prüfung. Der Exporter meldet beides als Fehler.
- README mit mindestens 40 Wörtern außerhalb von Codeblöcken, kein Verweis auf eine Umgebungsvariable mit Zugangsdaten-Namen (`…TOKEN`, `…API_KEY`, `…SECRET`, `…PASSWORD`, `…CREDENTIALS`).
- Kein `color` im Frontmatter einer `SKILL.md` (`frontmatter-verified-only`). Die Portal-Validierung vom 2026-11-26 lehnte diesen Schlüssel in `skills/debug/SKILL.md` ab, weil sie Schlüssel außerhalb ihrer erlaubten Liste nur von Verified-Organisationen annimmt. Claude Code liest `color` bei Skills nicht (nur bei Agenten); seit diesem Fund trägt kein Skill des Repos den Schlüssel mehr. Die vollständige Liste veröffentlicht das Verzeichnis nicht; `claude plugin validate --profile directory` meldete den Schlüssel nicht.

`--zip` ist billig und deterministisch, aber nicht der Einreichungsweg: das Verzeichnis liest Plugins aus einem GitHub-Repository.

## Messung gegen die sieben Befunde

Am 2026-11-25 auf dem Build oben gemessen. `claude plugin validate --profile directory --strict` (Claude Code 2.1.332): „Validation passed“, Exit 0, keine Fehler, keine Warnungen. Einziger Rat: die README nennt keine Installationszeile aus einem Marketplace. Mit `--repo` entfällt er.

| Code | Stand in der Ausgabe |
|---|---|
| `VALIDATION_INCOMPLETE` | Behoben: 12 Dateien statt 1.691 im öffentlichen Schnappschuss |
| `MCP_FORWARDS_CREDENTIAL_ENV` | Behoben: keine Umgebungsvariable mit Zugangsdaten-Namen in den 12 Dateien. Die einzigen `$`-Verweise sind `$ARGUMENTS` (Skill-Argument) und `$schema` |
| `LOCKFILE_AUTO_INSTALL` | Behoben: weder `package.json` noch Lockfile |
| `HOOK_GRANTS_PERMISSION` | Behoben: keine Hooks |
| `BINARIES_NOT_INSPECTED` | Behoben: nur Text und ein SVG, kein Symlink |
| `BUNDLES_BINARIES` | Behoben: kein `bin/`, keine Programme |
| `LOCAL_CODE_NOT_READ` | Behoben: kein lokaler Code, kein lokaler MCP-Server |

Erst der Scan des Verzeichnisses selbst belegt das; die Sicherheitsprüfung und die Richtlinienprüfung laufen nur dort.

## Volle Ausgabe: was das Verzeichnis am ganzen Repo sperrt

Gelesen am 2026-12-28 zur Fassung `c63a214` des öffentlichen Spiegels, mit Verified-Status (#2299). Drei Befunde sperren, die übrigen hält das Verzeichnis nur für eine Prüfung durch Menschen fest.

| Befund | Ursache am ganzen Repo | In der vollen Ausgabe (`--target claude-full`) |
|---|---|---|
| „Validation didn’t finish on this commit“ (`VALIDATION_INCOMPLETE`) | 1.787 Dateien, der Validator liest sie nicht in einem Durchgang | Höchstens 505 Dateien, sonst ist der Bau rot (`files_over_limit`) |
| „Installs code in a way the directory can’t check“ (`INSTALL_NOT_ALLOWED`) | `.npmrc` neben `package-lock.json` | Weder Lockfile noch `package.json`. Eine Einstellungsdatei eines Paketmanagers macht den Bau rot (`directory_refusals`, Regel `install-settings`) |
| „Flagged by the security scan“ (`AUTO_REFUSED`), dort „Weakens permission or sandbox controls“ | Das Portal nennt keine Datei. Wahrscheinlich ist `scripts/install-smoke.mjs`: Der Installationstest startet Claude und Codex ohne Rückfragen und ohne Sandbox | Das Skript fährt nicht mit. Ein Schalter, der Freigaben oder Sandbox abschaltet, macht den Bau rot (Regel `bypass-switch`) |

**Was ein Prüfer in der vollen Ausgabe trotzdem findet, und warum es nichts lockert:** Die Wellen-Kanäle und die Review-Checks starten Codex mit `approval_policy="never"` und agy mit `--mode accept-edits`. Beide laufen ohne Bedienung, eine Rückfrage könnte niemand beantworten. Die Grenze setzt dort die Sandbox: Codex mit einem eigenen Rechteprofil oder `--sandbox read-only`, agy unter `sandbox-exec` mit einem Schreibprofil. Ein Kanal läuft nur, wenn das Repo ihn nennt (Session Config oder Check-Datei) oder der Nutzer ihn in seiner `owner.yaml` einträgt. agy braucht zusätzlich die Zustimmung des Nutzers in seiner `owner.yaml`, Codex eine Anmeldung auf dem Rechner. Kein Hook des Plugins genehmigt einen Werkzeugaufruf.

Zur Anmeldung verwendet im mitgelieferten Code nur `scripts/review-checks.mjs` einen Schlüssel aus der Umgebung: `OPENAI_API_KEY` für den bezahlten Kanal `responses`. Der Kanal braucht die Zustimmung des Nutzers und sendet nur an `api.openai.com`, Weiterleitungen sind gesperrt. Ein Hook und einige Skripte vergleichen außerdem die Werte geheim benannter Variablen (etwa `…_TOKEN`) mit Ausgaben, um Geheimnisse zu erkennen oder zu schwärzen (`scripts/lib/secret-masker.mjs`). Diese Werte senden und speichern sie nicht.

Ob der Sicherheitsscan die volle Ausgabe annimmt, zeigt erst eine Einreichung.

## Einreichen

Beides sind Aktionen des Owners im Developer-Portal (claude.ai/directory/manage), je einzeln freizugeben. Gelesen am 2026-11-25 auf claude.com/docs/plugins/submit, …/plugins/pre-submission-checklist, …/connectors/building/submission und …/directory/publish.

1. **Server als MCP-Connector einreichen.** Das Verzeichnis empfiehlt das ausdrücklich, auch wenn ein Plugin den Server schon nennt: eigener Listing-Eintrag, Dashboard mit Nutzung je Werkzeug, Kopplung mit dem Plugin. Verlangt werden eine HTTPS-Adresse, ein `title` und `readOnlyHint` oder `destructiveHint` je Werkzeug (die Werkzeuge in `server/mcp/tools.mjs` tragen beides), ein Test als Custom Connector in Claude, Doku-URL, Datenschutz-URL, Support-Kontakt und ein Icon. Ohne Anmeldung ist zulässig, weil der Server nur öffentliche Daten liefert.
2. **Plugin einreichen.** Das Verzeichnis liest ein Plugin aus einem GitHub-Repository und einem Ordner darin, der `.claude-plugin/plugin.json` enthält; das verbundene GitHub-Konto muss in das Repository pushen dürfen. Vor dem Einreichen „Validate“ im Portal; gelistet wird erst, wenn das Repository öffentlich ist.
3. **Koppeln.** Connector und Plugin aus derselben Organisation lassen sich im Portal verbinden. Die `.mcp.json` der Ausgabe nennt dieselbe Adresse wie der Connector, so sieht ein Nutzer mit beiden einen Werkzeugsatz.

Der Scan liest bei jedem neuen Commit auf dem verfolgten Branch oder Tag neu. `version` im Manifest muss mit jeder Veröffentlichung steigen; der Exporter übernimmt sie aus `package.json`.

## Offene Entscheidungen des Owners

**Plugin-Name.** Vorgabe ist `session-orchestrator`, mit `--name` änderbar.

- Mit gleichem Namen teilen sich die Plugins den Namensraum für Skills und MCP. Das Verzeichnis kann einen zweiten Eintrag gleichen Namens als „Name may be confused with an existing listing“ an einen Prüfer geben. Ob das bei derselben Organisation greift, sagen die Seiten nicht.
- Für den Parallelbetrieb eine eigene Kennung wie `--name session-orchestrator-lite` wählen. Der Name darf nicht mit `claude-`, `anthropic-` oder `cc-plugin-` beginnen und keine Wörter wie `official` neben `claude` tragen. `--name` prüft das vor dem Build.

Im lokalen Test mit Claude Code 2.1.353, zwei `--plugin-dir`-Angaben und simulierten Diensten blieb bei gleichem Plugin-Namen nur der zuletzt geladene MCP-Server sichtbar. Mit verschiedenen Plugin-Namen listete der Client in beiden Reihenfolgen alle sieben Werkzeuge trotz des gemeinsamen MCP-Schlüssels `session-orchestrator`. Die Testaufrufe für `session_config` und `list_skills` erreichten jeweils den richtigen Dienst.

Der Anzeigename bleibt ohne `--display-name` in beiden Fällen „Session Orchestrator“.

**Ort der Veröffentlichung.** Repository und Ordner einer Einreichung lassen sich nachträglich nicht ändern; ein anderer Pfad ist eine neue Einreichung. Die bestehende Einreichung vom 2026-04-02 zeigt auf die Wurzel des öffentlichen Spiegels und bleibt mit dem vollen Plugin gesperrt, solange die Organisation nicht „Verified“ ist.

- Unterordner im öffentlichen Spiegel: kein neues Repository. Die Grenzen des ganzen Repositories gelten auch dann (unter 50 MiB als GitHub-Archiv, unter 256 MiB entpackt, unter 10.000 Dateien und Ordnern); der öffentliche Schnappschuss von `7c36da69` hat 1.691 Dateien und 26,3 MB (`scripts/directory-preflight.mjs`, 2026-11-25), liegt also darunter. Die gebaute Ausgabe müsste dafür im Spiegel eingecheckt oder beim Export erzeugt werden; beides braucht einen Eintrag in `.orchestrator/policy/public-export.json`.
- Eigenes Repository nur für die Ausgabe (so entschieden; Name noch offen): sauber getrennt, eigener Verlauf und eigene Tags, die Marketplace-Installationszeile für die README ist eindeutig. Dafür ein zweites Repository, das bei jedem Release nachgezogen wird.

**Bestehende Einreichung.** Weiterführen (ohne Verified-Status wird sie nicht gelistet) oder zurückziehen, sobald die Ausgabe eingereicht ist.

## Was die Seiten verlangen und noch offen ist

- **Icon-Format:** Das Manifest-Feld `icon` nimmt „eine Bilddatei im Plugin“; SVG zählt beim Scan als Text, und `claude plugin validate` meldet nichts. Ob das Listing ein SVG anzeigt oder PNG erwartet, sagen die Seiten nicht.
- **Support-Kontakt für den Connector:** im Portal anzugeben; im Plugin steht die Issues-Seite des Spiegels.
- **Verified:** für diese Ausgabe nicht nötig. Antrag im Portal unter „Help and appeals“, „Request verified“ (bezahlter Plan und nachgewiesene Domain, Entscheidung bei Anthropic).
