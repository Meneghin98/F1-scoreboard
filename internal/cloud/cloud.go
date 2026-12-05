// Package cloud carica una copia del database su Turso, così i dati di questo
// PC si possono consultare o riprendere da un altro. Ogni PC ha i suoi
// database remoti e non tocca mai quelli degli altri.
//
// Il database su cui lavora il server resta quello locale: la copia remota si
// aggiorna da sola all'avvio e ogni checkEvery, solo se il database è cambiato
// dall'ultimo caricamento.
package cloud

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite" // driver per preparare la copia da caricare
)

const (
	// Ogni quanto si controlla se il database è cambiato dall'ultimo caricamento.
	checkEvery = 4 * time.Hour
	// URL base della Platform API di Turso.
	platformAPI = "https://api.turso.tech"
	// File temporanei delle copie da caricare, nella cartella del database.
	tempPattern = "cloud-*.tmp"
)

// Valori di Status.Phase.
const (
	PhaseChecking  = "checking"  // copia del database e confronto con l'ultimo caricamento
	PhaseUploading = "uploading" // caricamento su Turso
)

var (
	// ErrNotConfigured indica che mancano il nome del PC o il token.
	ErrNotConfigured = errors.New("remote non configurato")
	// ErrInProgress indica un controllo o un caricamento già in corso.
	ErrInProgress = errors.New("caricamento già in corso")
	// ErrNameTaken indica un nome già usato su Turso da un altro PC.
	ErrNameTaken = errors.New("nome già usato da un altro PC")
)

// Status è lo stato del database online, mostrato nella pagina Sistema. Il
// token non viene mai restituito: si dice solo se c'è.
type Status struct {
	Name       string      `json:"name"`
	Org        string      `json:"org"`
	HasToken   bool        `json:"hasToken"`
	Enabled    bool        `json:"enabled"`   // nome e token presenti: il caricamento è attivo
	Phase      string      `json:"phase"`     // operazione in corso (Phase...), vuota se nessuna
	CheckedAt  string      `json:"checkedAt"` // ultimo controllo, UTC come datetime('now') di SQLite
	Error      string      `json:"error"`     // errore dell'ultimo controllo, vuoto se è andato bene
	LastUpload *UploadInfo `json:"lastUpload"`
	EveryHours int         `json:"everyHours"` // ore tra un controllo automatico e l'altro
}

// UploadInfo è l'ultimo caricamento riuscito.
type UploadInfo struct {
	At        string `json:"at"` // UTC come datetime('now') di SQLite
	Database  string `json:"database"`
	SizeBytes int64  `json:"sizeBytes"`
}

// Options configura il Manager.
type Options struct {
	DB         *sql.DB // database del server, da cui si fanno le copie
	ConfigPath string  // file della configurazione (cloud.json)
	TempDir    string  // cartella dei file temporanei: quella del database
	RemoteDir  string  // cartella delle copie scaricate dagli altri PC, vuota per TempDir/remote
	API        string  // URL base della Platform API, vuoto per quello di Turso (cambia nei test)
	// DBURL dà l'indirizzo base dell'host di un database; nil per https://<hostname> (cambia nei test).
	DBURL func(hostname string) string
}

// Manager carica il database su Turso e ne tiene la configurazione.
type Manager struct {
	opts Options

	ctx     context.Context // annullato allo spegnimento: interrompe i caricamenti
	cancel  context.CancelFunc
	trigger chan struct{}  // chiede un controllo subito (dopo un cambio di configurazione)
	wg      sync.WaitGroup // caricamenti avviati a mano
	done    chan struct{}

	work sync.Mutex // un controllo o un caricamento alla volta

	downloadMu sync.Mutex         // un download alla volta
	copiesMu   sync.Mutex         // protegge copies
	copies     map[string]*sql.DB // copie scaricate aperte, per ID del PC

	mu     sync.Mutex // protegge cfg e status
	cfg    Config
	status Status
}

// New legge la configurazione. Il caricamento automatico parte con Run.
func New(opts Options) (*Manager, error) {
	if opts.API == "" {
		opts.API = platformAPI
	}
	cfg, err := loadConfig(opts.ConfigPath)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Manager{
		opts: opts, cfg: cfg, ctx: ctx, cancel: cancel,
		trigger: make(chan struct{}, 1), done: make(chan struct{}),
	}, nil
}

// Done viene chiuso quando Run è terminato e non ci sono caricamenti in corso:
// dopo si può chiudere il database.
func (m *Manager) Done() <-chan struct{} { return m.done }

// Status restituisce lo stato del database online.
func (m *Manager) Status() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	s := m.status
	s.Name, s.Org, s.HasToken, s.Enabled = m.cfg.Name, m.cfg.Org, m.cfg.Token != "", m.cfg.enabled()
	s.EveryHours = int(checkEvery / time.Hour)
	if last := m.cfg.Last; last != nil {
		s.LastUpload = &UploadInfo{At: last.At.UTC().Format(time.DateTime), Database: last.Database, SizeBytes: last.SizeBytes}
	}
	return s
}

// Run controlla subito se caricare il database, poi ogni checkEvery e dopo
// ogni cambio di configurazione, finché ctx non viene annullato.
func (m *Manager) Run(ctx context.Context) {
	defer close(m.done)
	defer m.CloseCopies()
	defer m.wg.Wait()
	defer m.cancel()
	m.removeTemp()
	ticker := time.NewTicker(checkEvery)
	defer ticker.Stop()
	for {
		m.tryCheck(false)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-m.trigger:
		}
	}
}

// UploadNow carica subito il database, anche se non è cambiato, e risponde
// senza aspettare: l'avanzamento si segue nello stato.
func (m *Manager) UploadNow() error {
	m.mu.Lock()
	enabled := m.cfg.enabled()
	m.mu.Unlock()
	if !enabled {
		return ErrNotConfigured
	}
	if !m.work.TryLock() {
		return ErrInProgress
	}
	m.setPhase(PhaseChecking)
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer m.work.Unlock()
		m.check(true)
	}()
	return nil
}

// ConfigInput sono i campi modificabili dalla pagina Sistema. Token nil lascia
// quello salvato, "" lo cancella.
type ConfigInput struct {
	Name  string  `json:"name"`
	Org   string  `json:"org"`
	Token *string `json:"token"`
}

// SetConfig salva la configurazione. Con nome e token presenti verifica su
// Turso il token e che il nome non sia già di un altro PC, poi chiede un
// controllo subito.
func (m *Manager) SetConfig(ctx context.Context, in ConfigInput) error {
	name, err := normalizeName(in.Name)
	if err != nil {
		return err
	}
	m.mu.Lock()
	next := m.cfg
	m.mu.Unlock()

	next.Name = name
	next.Org = strings.TrimSpace(in.Org)
	if in.Token != nil {
		next.Token = strings.TrimSpace(*in.Token)
	}
	if next.ID == "" {
		next.ID = newID()
	}
	if next.enabled() {
		t := m.client(next.Token)
		org, err := m.resolveOrg(ctx, t, next.Org)
		if err != nil {
			return err
		}
		next.Org = org
		list, err := t.databases(ctx, org)
		if err != nil {
			return err
		}
		for _, d := range list {
			if r, ok := parseRemote(d.Name); ok && r.Name == name && r.ID != next.ID {
				return ErrNameTaken
			}
		}
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	// Si riparte dall'ultimo caricamento attuale, che può essere finito durante
	// la verifica. Con un nome o un'organizzazione diversi la copia remota va
	// rifatta anche se il database non è cambiato: si dimentica l'hash.
	next.Last = m.cfg.Last
	if next.Last != nil && (next.Name != m.cfg.Name || next.Org != m.cfg.Org || next.Token != m.cfg.Token) {
		last := *next.Last
		last.Hash = ""
		next.Last = &last
	}
	if err := next.save(m.opts.ConfigPath); err != nil {
		return err
	}
	m.cfg = next
	if !next.enabled() {
		m.status.Error = ""
	}
	select {
	case m.trigger <- struct{}{}:
	default:
	}
	return nil
}

func (m *Manager) client(token string) *turso {
	t := newTurso(m.opts.API, token)
	if m.opts.DBURL != nil {
		t.dbURL = m.opts.DBURL
	}
	return t
}

// resolveOrg restituisce l'organizzazione indicata o, se è vuota, quella del
// token: l'unica, o quella personale se ce ne sono più di una.
func (m *Manager) resolveOrg(ctx context.Context, t *turso, org string) (string, error) {
	if org != "" {
		return org, nil
	}
	orgs, err := t.organizations(ctx)
	if err != nil {
		return "", err
	}
	if len(orgs) == 1 {
		return orgs[0].Slug, nil
	}
	for _, o := range orgs {
		if o.Type == "personal" {
			return o.Slug, nil
		}
	}
	return "", errors.New("non riesco a capire quale organizzazione di Turso usare: indicala")
}

// tryCheck fa un controllo se non ce n'è già uno in corso.
func (m *Manager) tryCheck(force bool) {
	if !m.work.TryLock() {
		return
	}
	defer m.work.Unlock()
	m.check(force)
}

// check carica il database se è cambiato dall'ultimo caricamento (o sempre,
// con force) e aggiorna lo stato. Va chiamata tenendo m.work.
func (m *Manager) check(force bool) {
	m.mu.Lock()
	cfg := m.cfg
	m.mu.Unlock()
	if !cfg.enabled() {
		m.setPhase("")
		return
	}
	m.setPhase(PhaseChecking)
	upload, err := m.upload(cfg, force)

	m.mu.Lock()
	defer m.mu.Unlock()
	m.status.Phase = ""
	m.status.CheckedAt = time.Now().UTC().Format(time.DateTime)
	m.status.Error = ""
	if err != nil {
		if m.ctx.Err() != nil {
			return // spegnimento: non è un errore da mostrare
		}
		log.Printf("remote: %v", err)
		m.status.Error = ErrorMessage(err)
		return
	}
	// Se intanto la configurazione è cambiata (altro nome o token) il prossimo
	// controllo deve ricaricare: si tiene il caricamento ma senza hash.
	if upload != nil {
		if cfg.Name != m.cfg.Name || cfg.Org != m.cfg.Org || cfg.Token != m.cfg.Token {
			upload.Hash = ""
		}
		next := m.cfg
		next.Last = upload
		if err := next.save(m.opts.ConfigPath); err != nil {
			m.status.Error = "Caricato, ma non riesco a salvare la configurazione: " + err.Error()
		}
		m.cfg = next
	}
}

// upload copia il database e, se è cambiato o con force, lo carica su Turso.
// Restituisce il nuovo caricamento, nil se non serviva.
func (m *Manager) upload(cfg Config, force bool) (*Upload, error) {
	ctx := m.ctx
	path, err := m.snapshot(ctx)
	if err != nil {
		return nil, fmt.Errorf("copia del database: %w", err)
	}
	defer removeWithSidecars(path)
	hash, err := fileHash(path)
	if err != nil {
		return nil, err
	}
	if !force && cfg.Last != nil && cfg.Last.Hash == hash && cfg.Last.Format == uploadFormat {
		return nil, nil
	}

	m.setPhase(PhaseUploading)
	now := time.Now()
	if err := prepare(path, cfg, now); err != nil {
		return nil, fmt.Errorf("preparazione della copia: %w", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}

	t := m.client(cfg.Token)
	org, err := m.resolveOrg(ctx, t, cfg.Org)
	if err != nil {
		return nil, err
	}
	groups, err := t.groups(ctx, org)
	if err != nil {
		return nil, err
	}
	if len(groups) == 0 {
		return nil, errors.New("l'organizzazione di Turso non ha gruppi: creane uno dalla dashboard di Turso")
	}

	name := remoteName(cfg.ID, now, cfg.Name)
	db, err := t.createForUpload(ctx, org, name, groups[0].Name)
	if err != nil {
		return nil, err
	}
	// Da qui, se qualcosa va storto, il database appena creato si elimina: le
	// copie precedenti restano.
	ok := false
	defer func() {
		if !ok {
			cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
			defer cancel()
			if err := t.deleteDB(cleanupCtx, org, name); err != nil {
				log.Printf("remote: eliminazione di %s non riuscita: %v", name, err)
			}
		}
	}()
	token, err := t.dbToken(ctx, org, name, false)
	if err != nil {
		return nil, err
	}
	if err := t.upload(ctx, db, token, path); err != nil {
		return nil, err
	}
	ok = true
	log.Printf("remote: caricato %s (%d byte)", name, info.Size())

	// Le copie precedenti di questo PC non servono più. Quelle degli altri PC
	// (con un altro ID) non si toccano mai.
	if list, err := t.databases(ctx, org); err != nil {
		log.Printf("remote: elenco dei database per eliminare le copie vecchie: %v", err)
	} else {
		for _, d := range list {
			if r, mine := parseRemote(d.Name); mine && r.ID == cfg.ID && d.Name != name {
				if err := t.deleteDB(ctx, org, d.Name); err != nil {
					log.Printf("remote: eliminazione della copia vecchia %s: %v", d.Name, err)
				}
			}
		}
	}
	return &Upload{At: now, Database: name, Hash: hash, SizeBytes: info.Size(), Format: uploadFormat}, nil
}

// snapshot copia il database in un file temporaneo con VACUUM INTO: una
// fotografia coerente anche mentre il server scrive.
func (m *Manager) snapshot(ctx context.Context) (string, error) {
	f, err := os.CreateTemp(m.opts.TempDir, tempPattern)
	if err != nil {
		return "", err
	}
	path := f.Name()
	f.Close()
	if _, err := m.opts.DB.ExecContext(ctx, "VACUUM INTO ?", path); err != nil {
		os.Remove(path)
		return "", err
	}
	return path, nil
}

// prepare aggiunge alla copia la tabella remote_info (vedi infoTable) e la
// mette nel formato che Turso accetta: pagine da 4096 byte, niente
// auto_vacuum, journal in modalità WAL (con il WAL già riportato nel file).
func prepare(path string, cfg Config, at time.Time) error {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return err
	}
	defer db.Close()
	db.SetMaxOpenConns(1) // i PRAGMA valgono per connessione
	var pageSize, autoVacuum int
	if err := db.QueryRow("PRAGMA page_size").Scan(&pageSize); err != nil {
		return err
	}
	if err := db.QueryRow("PRAGMA auto_vacuum").Scan(&autoVacuum); err != nil {
		return err
	}
	if err := writeInfo(db, cfg, at); err != nil {
		return err
	}
	if pageSize != 4096 || autoVacuum != 0 {
		// page_size e auto_vacuum cambiano solo con un VACUUM, e prima del WAL.
		if _, err := db.Exec("PRAGMA page_size = 4096; PRAGMA auto_vacuum = 0; VACUUM"); err != nil {
			return err
		}
	}
	var mode string
	if err := db.QueryRow("PRAGMA journal_mode = WAL").Scan(&mode); err != nil {
		return err
	}
	if !strings.EqualFold(mode, "wal") {
		return fmt.Errorf("modalità WAL non attivata (%s)", mode)
	}
	if _, err := db.Exec("PRAGMA wal_checkpoint(TRUNCATE)"); err != nil {
		return err
	}
	// Chiudendo l'ultima connessione SQLite riporta il WAL nel file ed elimina -wal e -shm.
	return db.Close()
}

func fileHash(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func removeWithSidecars(path string) {
	for _, suffix := range []string{"", "-wal", "-shm"} {
		os.Remove(path + suffix)
	}
}

// removeTemp elimina le copie rimaste da un caricamento interrotto.
func (m *Manager) removeTemp() {
	matches, _ := filepath.Glob(filepath.Join(m.opts.TempDir, tempPattern+"*"))
	for _, p := range matches {
		os.Remove(p)
	}
}

func (m *Manager) setPhase(phase string) {
	m.mu.Lock()
	m.status.Phase = phase
	m.mu.Unlock()
}

// ErrorMessage rende leggibile nella pagina un errore di rete o di Turso.
func ErrorMessage(err error) string {
	var netErr interface{ Timeout() bool }
	switch {
	case errors.Is(err, errUnauthorized):
		return "Token di Turso non valido o senza i permessi necessari"
	case errors.Is(err, ErrNameTaken):
		return "Questo nome è già usato su Turso da un altro PC: scegline un altro"
	case errors.As(err, &netErr):
		return "Turso non raggiungibile: controlla la connessione a internet"
	}
	msg := err.Error()
	return strings.ToUpper(msg[:1]) + msg[1:]
}
