package cloud

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"time"

	"f1-scoreboard/internal/store"
	"f1-scoreboard/internal/version"
)

// Copie degli altri PC: si scaricano da Turso nella cartella RemoteDir, una per
// PC (<id>.db, con accanto <id>.json che dice da dove viene), e si aprono in
// sola lettura per consultarle. Il database del server non viene mai toccato.

// uploadFormat è il formato delle copie caricate. 2: con la tabella
// remote_info. Le copie di un formato precedente si ricaricano da sole.
const uploadFormat = 2

// infoTable è la tabella aggiunta a ogni copia caricata. Il dump di Turso non
// contiene PRAGMA user_version: senza la versione dello schema non si
// saprebbe quali migrazioni applicare alla copia scaricata.
const infoTable = "remote_info"

var (
	// ErrRemoteNotFound indica un PC che non ha copie su Turso.
	ErrRemoteNotFound = errors.New("nessuna copia di questo PC su Turso")
	// ErrCopyNotFound indica una copia non ancora scaricata.
	ErrCopyNotFound = errors.New("copia non scaricata")

	idPattern = regexp.MustCompile(`^[0-9a-f]{6}$`)
)

// Remote è un altro PC con una copia su Turso.
type Remote struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	UploadedAt string `json:"uploadedAt"` // UTC come datetime('now') di SQLite
	Database   string `json:"database"`   // nome della copia su Turso
	Copy       *Copy  `json:"copy"`       // copia scaricata su questo PC, nil se non c'è
}

// Copy è la copia scaricata del database di un altro PC.
type Copy struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Database     string `json:"database"`     // copia su Turso da cui è stata scaricata
	UploadedAt   string `json:"uploadedAt"`   // quando l'altro PC l'ha caricata (UTC)
	DownloadedAt string `json:"downloadedAt"` // quando è stata scaricata (UTC)
	AppVersion   string `json:"appVersion"`   // versione del programma sull'altro PC, vuota se di sviluppo
}

func (m *Manager) remoteDir() string {
	if m.opts.RemoteDir != "" {
		return m.opts.RemoteDir
	}
	return filepath.Join(m.opts.TempDir, "remote")
}

func (m *Manager) copyPath(id string) string { return filepath.Join(m.remoteDir(), id+".db") }
func (m *Manager) infoPath(id string) string { return filepath.Join(m.remoteDir(), id+".json") }

// writeInfo aggiunge alla copia da caricare la tabella infoTable.
func writeInfo(db *sql.DB, cfg Config, at time.Time) error {
	var schema int
	if err := db.QueryRow("PRAGMA user_version").Scan(&schema); err != nil {
		return err
	}
	_, err := db.Exec(`
		CREATE TABLE `+infoTable+` (pc_id TEXT NOT NULL, pc_name TEXT NOT NULL, app_version TEXT NOT NULL,
			schema_version INTEGER NOT NULL, uploaded_at TEXT NOT NULL);
		INSERT INTO `+infoTable+` VALUES (?, ?, ?, ?, ?)`,
		cfg.ID, cfg.Name, version.Number, schema, at.UTC().Format(time.DateTime))
	return err
}

// Remotes restituisce gli altri PC con una copia su Turso, con l'eventuale
// copia già scaricata. Serve solo il token: il nome di questo PC non conta.
func (m *Manager) Remotes(ctx context.Context) ([]Remote, error) {
	m.mu.Lock()
	cfg := m.cfg
	m.mu.Unlock()
	if cfg.Token == "" {
		return nil, ErrNotConfigured
	}
	latest, err := m.latestCopies(ctx, cfg)
	if err != nil {
		return nil, err
	}
	list := []Remote{}
	for id, r := range latest {
		if id == cfg.ID {
			continue
		}
		remote := Remote{ID: id, Name: r.info.Name, UploadedAt: r.info.At.Format(time.DateTime), Database: r.db.Name}
		if c, err := m.readCopyInfo(id); err == nil {
			remote.Copy = &c
		}
		list = append(list, remote)
	}
	slices.SortFunc(list, func(a, b Remote) int {
		if a.Name != b.Name {
			if a.Name < b.Name {
				return -1
			}
			return 1
		}
		if a.ID < b.ID {
			return -1
		}
		return 1
	})
	return list, nil
}

type latestCopy struct {
	db   remoteDB
	info remoteInfo
}

// latestCopies restituisce la copia più recente su Turso di ogni PC, per ID.
func (m *Manager) latestCopies(ctx context.Context, cfg Config) (map[string]latestCopy, error) {
	t := m.client(cfg.Token)
	org, err := m.resolveOrg(ctx, t, cfg.Org)
	if err != nil {
		return nil, err
	}
	dbs, err := t.databases(ctx, org)
	if err != nil {
		return nil, err
	}
	latest := map[string]latestCopy{}
	for _, d := range dbs {
		info, ok := parseRemote(d.Name)
		if !ok {
			continue
		}
		if cur, seen := latest[info.ID]; !seen || info.At.After(cur.info.At) {
			latest[info.ID] = latestCopy{db: d, info: info}
		}
	}
	return latest, nil
}

// Download scarica la copia più recente del PC id e la prepara per la
// consultazione, al posto di quella scaricata prima.
func (m *Manager) Download(ctx context.Context, id string) (Copy, error) {
	if !idPattern.MatchString(id) {
		return Copy{}, ErrRemoteNotFound
	}
	m.mu.Lock()
	cfg := m.cfg
	m.mu.Unlock()
	if cfg.Token == "" {
		return Copy{}, ErrNotConfigured
	}
	// Un download alla volta: due download della stessa copia scriverebbero lo stesso file.
	m.downloadMu.Lock()
	defer m.downloadMu.Unlock()

	latest, err := m.latestCopies(ctx, cfg)
	if err != nil {
		return Copy{}, err
	}
	r, ok := latest[id]
	if !ok {
		return Copy{}, ErrRemoteNotFound
	}
	t := m.client(cfg.Token)
	org, err := m.resolveOrg(ctx, t, cfg.Org)
	if err != nil {
		return Copy{}, err
	}
	token, err := t.dbToken(ctx, org, r.db.Name, true)
	if err != nil {
		return Copy{}, err
	}
	dump, err := t.dump(ctx, r.db, token)
	if err != nil {
		return Copy{}, err
	}

	if err := os.MkdirAll(m.remoteDir(), 0o755); err != nil {
		return Copy{}, err
	}
	tmp := m.copyPath(id) + ".download"
	removeWithSidecars(tmp)
	defer removeWithSidecars(tmp)
	appVersion, err := buildCopy(tmp, dump)
	if err != nil {
		return Copy{}, err
	}

	c := Copy{
		ID: id, Name: r.info.Name, Database: r.db.Name, UploadedAt: r.info.At.Format(time.DateTime),
		DownloadedAt: time.Now().UTC().Format(time.DateTime), AppVersion: appVersion,
	}
	// La copia di prima va chiusa prima di sostituirla: su Windows un file
	// aperto non si può rinominare né eliminare.
	m.copiesMu.Lock()
	defer m.copiesMu.Unlock()
	if db := m.copies[id]; db != nil {
		db.Close()
		delete(m.copies, id)
	}
	removeWithSidecars(m.copyPath(id))
	if err := os.Rename(tmp, m.copyPath(id)); err != nil {
		return Copy{}, err
	}
	data, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return Copy{}, err
	}
	if err := os.WriteFile(m.infoPath(id), data, 0o644); err != nil {
		return Copy{}, err
	}
	log.Printf("remote: scaricata la copia di %s (%s)", c.Name, c.Database)
	return c, nil
}

// buildCopy crea in path il database descritto dallo script SQL di Turso, gli
// rimette la versione dello schema e lo porta alla versione di questo
// programma. Restituisce la versione del programma che l'ha caricato.
func buildCopy(path, dump string) (appVersion string, err error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return "", err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(dump); err != nil {
		return "", fmt.Errorf("ricostruzione della copia: %w", err)
	}
	var schema int
	err = db.QueryRow("SELECT app_version, schema_version FROM "+infoTable).Scan(&appVersion, &schema)
	if err != nil {
		// Copia caricata da una versione che non aveva ancora la tabella: l'altro
		// PC la ricarica da solo appena si aggiorna.
		return "", errors.New("la copia su Turso è di una versione precedente del programma: " +
			"si aggiorna da sola appena l'altro PC ha la versione nuova e si avvia")
	}
	if schema > store.Version() {
		return "", errors.New("l'altro PC ha una versione più nuova del programma: aggiorna questo PC per leggere i suoi dati")
	}
	if _, err := db.Exec(fmt.Sprintf("DROP TABLE %s; PRAGMA user_version = %d", infoTable, schema)); err != nil {
		return "", err
	}
	if err := db.Close(); err != nil {
		return "", err
	}
	// Le migrazioni mancanti (copia di un programma più vecchio) si applicano alla copia.
	migrated, err := store.Open(path)
	if err != nil {
		return "", err
	}
	return appVersion, migrated.Close()
}

// readCopyInfo legge la descrizione della copia scaricata del PC id.
func (m *Manager) readCopyInfo(id string) (Copy, error) {
	var c Copy
	data, err := os.ReadFile(m.infoPath(id))
	if err != nil {
		return c, ErrCopyNotFound
	}
	if err := json.Unmarshal(data, &c); err != nil {
		return c, err
	}
	if _, err := os.Stat(m.copyPath(id)); err != nil {
		return c, ErrCopyNotFound
	}
	return c, nil
}

// OpenCopy restituisce la copia scaricata del PC id, aperta in sola lettura.
// La connessione resta aperta per le richieste successive, finché la copia
// non viene sostituita da un nuovo download.
func (m *Manager) OpenCopy(id string) (*sql.DB, Copy, error) {
	if !idPattern.MatchString(id) {
		return nil, Copy{}, ErrCopyNotFound
	}
	c, err := m.readCopyInfo(id)
	if err != nil {
		return nil, Copy{}, err
	}
	m.copiesMu.Lock()
	defer m.copiesMu.Unlock()
	if db := m.copies[id]; db != nil {
		return db, c, nil
	}
	db, err := sql.Open("sqlite", m.copyPath(id)+"?_pragma=foreign_keys(1)&_pragma=query_only(1)&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, Copy{}, err
	}
	if m.copies == nil {
		m.copies = map[string]*sql.DB{}
	}
	m.copies[id] = db
	return db, c, nil
}

// CloseCopies chiude le copie aperte: lo fa Run allo spegnimento.
func (m *Manager) CloseCopies() {
	m.copiesMu.Lock()
	defer m.copiesMu.Unlock()
	for id, db := range m.copies {
		db.Close()
		delete(m.copies, id)
	}
}
