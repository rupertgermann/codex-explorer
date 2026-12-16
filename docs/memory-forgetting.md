# Memory Forget: Bedienungsanleitung

Mit **Memory Forget** entfernst du eine einzelne, sichtbare Memory kontrolliert aus dem lokalen Markdown-Memory-Corpus. **Forget project…** entfernt die Memories eines Projektverzeichnisses aus Markdown und der aktiven Memory-Datenbank. Beide Wege zeigen vor dem ersten Schreibzugriff die betroffenen Quellen an. Erst **Apply Forget plan** führt den bestätigten Plan aus.

Prüfe zuerst den angezeigten Speicherpfad. [Codex kann zwei Memory-Verzeichnisse verwenden](https://developers.openai.com/codex/memories/). Explorer durchsucht und bearbeitet nur das konfigurierte Markdown-Verzeichnis. Standardmäßig ist das `$CODEX_HOME/memories`. Für `memories_v2` kannst du `CODEX_MEMORY_DIRECTORY` auf dessen absoluten Pfad setzen und Explorer neu starten. Die zweite Markdown-Kopie bleibt bei einer Löschung erhalten. Codex kann Inhalte im Hintergrund erneut erzeugen. Das steuerst du über die Memory-Einstellungen in Codex.

## Wo finde ich die Funktion?

1. Öffne links **Markdown memory**.
2. Wähle in der Dateiliste **`memory_summary.md`**.
3. Wechsle oberhalb des Dokuments von **Edit** zu **Preview**.
4. Klicke hinter dem gewünschten Summary-Eintrag auf **Forget…**.

Der Button erscheint nur bei obersten Markdown-Listeneinträgen, die mit `- ` beginnen. Er ist außerdem nur in `memory_summary.md`, in der Preview und ohne ungespeicherte Editor-Änderungen verfügbar.

Das vollständige Löschen einer Markdown-Datei ist im normalen Memory-Editor absichtlich nicht verfügbar: Es könnte Querverweise und Provenienz unterbrechen, ohne andere Kopien derselben Memory zu entfernen. **Forget…** ist der einzige reguläre Löschweg.

## 1. Den Löschplan prüfen

Nach **Forget…** öffnet sich der Dialog **Forget this Memory?**. Das Erstellen dieser Vorschau verändert noch keine Datei.

Der Dialog zeigt:

- **Selected summary entry:** die ausgewählte Memory.
- **Confirm the durable sources:** mögliche Entsprechungen in `MEMORY.md`, wenn die Zuordnung mehrdeutig oder nur ähnlich ist.
- **Matched by:** die lokalen, deterministischen Signale für einen Treffer, beispielsweise normalisierter Text, Task-Verweis oder Ad-hoc-Markierung.
- **Exact affected sections:** jeden Abschnitt, den der aktuelle Plan verändern würde, einschließlich Dateipfad und Zeilenbereich.

Bei genau einem eindeutigen Treffer wird die dauerhafte Quelle automatisch bestätigt. Bei mehreren oder nur ähnlichen Treffern:

1. Markiere ausschließlich die passende Quelle oder die passenden Quellen.
2. Klicke **Update plan**.
3. Prüfe die neu berechnete Liste unter **Exact affected sections**.

Jede Änderung an der Auswahl sperrt **Apply Forget plan**, bis du den Plan mit **Update plan** neu berechnet hast. Zwei unterschiedliche Pfade gelten auch bei gleichem Begleittext als unterschiedliche Quellen. Wenn die Auswahl eine ganze Task Group umfasst, siehst du deren vollständigen Inhalt in der Vorschau. Bleibt ein anderer angebotener Eintrag derselben Gruppe abgewählt, beschränkt Explorer die Änderung dort auf die bestätigten Abschnitte.

Beide Forget-Varianten erhalten Rollout-Zusammenfassungen, Raw-Threads und Ad-hoc-Notizen, auf die verbleibende Inhalte verweisen. Das gilt auch für indirekte Verweise. Verlinkt etwa eine verbleibende Notiz einen Rollout, der auf einen Raw-Thread verweist, bleiben beide Quellen vollständig erhalten. Unter **Retained Memories and evidence** siehst du die geschützten Abschnitte und den Grund dafür.

Enthält eine geschützte Quelle die zu löschende Memory, nennt die Vorschau den Verweis und sperrt **Apply Forget plan**. Auch eine bestätigte Quellenauswahl hebt diese Sperre nicht auf. **Close** beendet die Vorschau ohne Änderungen.

Die Zuordnung läuft vollständig lokal und regelbasiert. Es wird kein externes Modell aufgerufen und keine freie semantische Entscheidung an eine KI delegiert.

## Projektvorschau mit Forget project…

Öffne **Markdown memory** und klicke oben auf **Forget project…**. Im Feld **Project directory** kannst du ein bekanntes Verzeichnis auswählen oder einen absoluten Pfad eingeben. **Preview project** erstellt die Vorschau; **Refresh preview** berechnet sie erneut und **Cancel** schließt sie. Ungespeicherte Editor-Änderungen sperren den Einstieg.

Die Vorschau umfasst das ausgewählte Verzeichnis und seine Unterverzeichnisse. Zu `/work/app` gehört also `/work/app/packages/ui`, während `/work/application` außen vor bleibt. Explorer bestimmt die Zuordnung anhand von `applies_to: cwd=…` in dauerhaften Task Groups und `session_meta` in aktiven oder archivierten Sessions. Ein bloßer Verweis begründet keine Projektzuordnung.

Bei Sessions, die im Zielverzeichnis begonnen haben, prüft Explorer zusätzlich die in `turn_context` protokollierten Arbeitsverzeichnisse. Ein Wechsel aus dem Zielverzeichnis heraus oder eine unvollständige Prüfung blockiert die Ausführung. Ist dieselbe Memory unabhängig in zwei Projekten dokumentiert, darf Explorer den Eintrag des gewählten Projekts entfernen. Der andere Eintrag und die gemeinsam genutzte Zusammenfassung bleiben erhalten.

Angezeigt werden die exakten betroffenen Markdown-Abschnitte mit Zeilenbereichen, Quelldateien, vollständige passende `stage1_outputs`-Zeilen, gemeinsam genutzte Memories, die bleiben, sowie die Zahl unverändert bleibender Sessions. Ein Summary-Eintrag bleibt erhalten, solange eine dauerhafte Quelle außerhalb des gewählten Verzeichnisses besteht. Nur ähnliche Texte, fehlende Quellen oder widersprüchliche Projektbelege erzeugen einen ausdrücklichen Blocker. Ungültige Pfade, das Wurzelverzeichnis, leere Treffer und Ziele über alle projektbezogenen Task Groups sind gesperrt. Gibt es keine solchen Gruppen, darf ein Projekt auch nicht alle aktiven Datenbankzeilen umfassen. Ungeklärte Sitzungsmetadaten blockieren sowohl die Projektlöschung als auch die Bereinigung verwaister Dateien.

Als aktiver Memory-Speicher gilt die einzige Datei `memories_<Version>.sqlite` direkt im konfigurierten `CODEX_HOME`. Mehrere passende Dateien blockieren die Vorschau; Entwicklungs- und Snapshot-Datenbanken werden nicht verwendet. Die App liest eine kurzlebige private Kopie einschließlich WAL und entfernt sie danach. Dadurch bleiben auch die SQLite-WAL-Nebendateien des Originals unverändert. Ändert sich die Datenbank während des Kopierens, muss die Vorschau erneuert werden.

Vorschau, Aktualisierung und Abbruch verändern keinen lokalen Speicher. Für **Apply Forget plan** muss der vollständige angezeigte Verzeichnispfad im Feld **Confirm project directory** exakt wiederholt werden. Eine neue Vorschau oder ein anderes Ziel löscht die Bestätigung.

Projekt-Apply prüft den vollständigen Plan nach dem externen Backup erneut. Alle ursprünglichen betroffenen Dateien und vollständigen Datenbankzeilen sind im Backup mit überprüfter Revision dokumentiert. Die aktive SQLite-Datenbank bleibt während der Anwendung für andere Schreibzugriffe gesperrt. Nur passende `stage1_outputs` werden gelöscht. Zusätzliche Änderungen durch Trigger oder Fremdschlüssel lösen einen Rollback aus. Scheduler-Jobs, Session-JSONL und Entwicklungs- oder Snapshot-Datenbanken bleiben erhalten.

Explorer leert oder entfernt keine weiterhin referenzierten Quelldateien. Summary, `MEMORY.md` und `raw_memories.md` werden nie gelöscht. Ein konsolidierter Tombstone benennt das vergessene Projekt.

Die abschließende Prüfung kontrolliert Dateiinhalte und positive Projekt-Memory in beiden Speichern. Erst danach wird die Datenbanktransaktion abgeschlossen. Bei einem Laufzeitfehler werden Dateiänderungen aus dem geprüften Backup wiederhergestellt und Datenbankänderungen zurückgerollt. Das Ergebnis zeigt geänderte Dateien, die Anzahl entfernter Datenbankzeilen, den Tombstone, den Prüfstatus und den Backup-Pfad. Ein harter Prozess- oder Systemabbruch kann eine manuelle Wiederherstellung aus diesem Backup erfordern; automatische Absturz-Reparatur ist nicht enthalten.

## 2. Den bestätigten Plan anwenden

Klicke erst nach der Prüfung auf **Apply Forget plan**. Die App führt dann folgende Schritte aus:

1. Sie prüft die Hashes aller geplanten Dateien erneut. Eine zwischen Vorschau und Anwendung veränderte Datei stoppt den Vorgang.
2. Sie legt außerhalb des Memory-Corpus ein Backup der Originaldateien und ein `manifest.json` an. Beim Standardpfad `~/.codex/memories` liegt der Backup-Bereich unter `~/.codex/memory-forget-backups`.
3. Sie berechnet den Plan nach dem Backup erneut. Neue Verweise, die den Löschumfang ändern, stoppen die Ausführung. Anschließend entfernt die App die angezeigten Abschnitte.
4. Sie schreibt einen Delete-Tombstone.
5. Sie prüft unmittelbar, ob noch eine positive Kopie der Memory gefunden wird.

Session-Dateien unter `~/.codex/sessions` gehören nie zum Löschplan und bleiben unverändert. Schlägt ein Schreibschritt fehl, versucht die App alle bereits geschriebenen Dateien auf den gesicherten Stand zurückzusetzen. Das Manifest dokumentiert, ob der Vorgang abgeschlossen oder zurückgerollt wurde.

Nach erfolgreicher Anwendung zeigt der Dialog:

- alle veränderten Dateien,
- den Pfad des Tombstones,
- den Pfad des Backup-Manifests.

## Was ist ein Tombstone?

Ein **Tombstone** ist ein absichtlich verbleibender Löschvermerk. Der Begriff kommt aus Datenbanken und verteilten Systemen: Statt so zu tun, als hätte ein Datensatz nie existiert, bleibt eine kleine Markierung zurück, die sagt: **„Diese konkrete Information wurde bewusst gelöscht.“**

Der Codex Explorer speichert dafür sinngemäß folgenden Eintrag:

```markdown
# Delete memory

- action: delete
  codex-explorer-forget: sha256:<fingerprint>
  memory: <gelöschte Memory>
```

Dieser Eintrag ist keine weiterhin gültige positive Memory. Seine Bestandteile haben jeweils einen klaren Zweck:

- `action: delete` hält die Löschabsicht ausdrücklich fest.
- Der SHA-256-Fingerprint identifiziert genau diese Memory und verhindert doppelte Tombstones.
- `memory:` dokumentiert, auf welche Information sich die Löschabsicht bezieht.

Eine verknüpfte Ad-hoc-Notiz kann nach Entfernung der Memory den Tombstone aufnehmen. Andere Inhalte bleiben erhalten. Ist die Notiz geschützt oder fehlt eine geeignete Notiz, legt Explorer genau eine separate Datei unter `extensions/ad_hoc/notes/` an. Ein blockierter Plan schreibt keinen Tombstone.

Der manuelle Recheck ignoriert den Tombstone selbst, weil dessen Text nur die Löschabsicht dokumentiert. Er sucht weiterhin nach positiven Kopien derselben oder einer ausreichend ähnlichen Memory.

Der Tombstone ist eine Schutz- und Audit-Markierung des Codex Explorers. Er ist **keine Garantie**, dass jede zukünftige Codex-Version oder jeder externe Konsolidierungsprozess diese Markierung versteht. Deshalb gibt es zusätzlich den manuellen Recheck.

## 3. Später erneut prüfen

Nach erfolgreicher Einzel-Memory-Anwendung steht **Recheck now** zur Verfügung.

- **No positive copy currently appears in the Memory corpus.** bedeutet: Im aktuellen Markdown-Corpus wurde keine positive Kopie gefunden.
- **Memory resurfaced in …** bedeutet: Die Memory oder eine ausreichend ähnliche Formulierung ist wieder aufgetaucht; die genannten Dateien sollten erneut geprüft werden.

Der Recheck läuft ausschließlich auf Anforderung. Es gibt keinen Hintergrund-Watcher und keine automatische spätere Löschung.

## Wenn etwas nicht funktioniert

- **Kein Forget…-Button:** Prüfe Dateiname, Preview-Modus und ungespeicherte Änderungen. Der Button existiert nur in `memory_summary.md` hinter obersten `- `-Einträgen.
- **Apply Forget plan bleibt deaktiviert:** Bestätige bei Einzel-Memories mindestens eine passende Durable Source und klicke **Update plan**. Bei Projektplänen müssen alle Blocker behoben sein und der angezeigte Verzeichnispfad exakt bestätigt werden.
- **Stale- oder Hash-Fehler:** Eine Quelldatei hat sich seit der Vorschau verändert. Schließe den Dialog, lade die Memory-Analyse neu und beginne erneut.
- **Recheck meldet resurfaced:** Öffne die genannten Dateien und prüfe, ob der gefundene Abschnitt wirklich dieselbe Information ausdrückt. Der regelbasierte Ähnlichkeitsabgleich kann bewusst vorsichtig anschlagen.

## Aktuelle Grenzen

- Ein Vorgang bearbeitet einen Summary-Eintrag oder genau ein Projektverzeichnis einschließlich seiner Unterverzeichnisse.
- Die Einzel-Memory-Auswahl startet in `memory_summary.md`, die Projektauswahl über **Forget project…**.
- Die Quellzuordnung ist lokal und deterministisch, nicht frei semantisch.
- Es gibt keinen automatischen Watcher und kein Erase All.
- Eine spätere Neuerzeugung durch externe Memory-Prozesse kann nicht garantiert verhindert werden.
