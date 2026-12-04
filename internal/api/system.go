package api

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"f1-scoreboard/internal/backup"
	"f1-scoreboard/internal/cloud"
	"f1-scoreboard/internal/disk"
	"f1-scoreboard/internal/update"
	"f1-scoreboard/internal/version"
)

// API della pagina Sistema: backup del database, spazio su disco,
// conservazione delle registrazioni e versione del programma.

// downloadBackup invia una copia del database fatta in quel momento, con un
// nome che dice quando. Il file temporaneo si elimina dopo l'invio.
func (s *Server) downloadBackup(w http.ResponseWriter, r *http.Request) error {
	path, err := s.backups.Snapshot(r.Context())
	if err != nil {
		return err
	}
	defer os.Remove(path)
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close() // prima di os.Remove: su Windows un file aperto non si può eliminare
	info, err := f.Stat()
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", backup.Name(time.Now())))
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, "", info.ModTime(), f)
	return nil
}

// listBackups restituisce i backup automatici, dal più recente.
func (s *Server) listBackups(w http.ResponseWriter, r *http.Request) error {
	list, err := s.backups.List()
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, list)
}

// downloadAutoBackup invia un backup automatico.
func (s *Server) downloadAutoBackup(w http.ResponseWriter, r *http.Request) error {
	name := r.PathValue("name")
	path, err := s.backups.Path(name)
	if errors.Is(err, backup.ErrNotFound) {
		return errorf(http.StatusNotFound, "Backup non trovato")
	}
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", name))
	http.ServeFile(w, r, path)
	return nil
}

// SystemInfo descrive il server alla pagina Sistema.
type SystemInfo struct {
	Version  Version       `json:"version"`
	Update   update.Status `json:"update"`
	Database struct {
		Path      string `json:"path"`
		SizeBytes int64  `json:"sizeBytes"` // compreso il file WAL
	} `json:"database"`
	Recordings struct {
		Dir       string `json:"dir"`
		Enabled   bool   `json:"enabled"` // le sessioni vengono registrate (TELEMETRY_RECORD)
		Files     int    `json:"files"`
		SizeBytes int64  `json:"sizeBytes"` // tutta la cartella
		// Sessioni non terminate, che il server elimina dopo 48 ore.
		Unfinished struct {
			Count     int   `json:"count"`
			SizeBytes int64 `json:"sizeBytes"`
		} `json:"unfinished"`
	} `json:"recordings"`
	Backups struct {
		Dir       string `json:"dir"`
		Keep      int    `json:"keep"` // backup automatici tenuti, 0 se spenti
		Count     int    `json:"count"`
		SizeBytes int64  `json:"sizeBytes"`
	} `json:"backups"`
	Disk *disk.Usage `json:"disk"` // disco della cartella del database, nil se non si sa
}

// Version identifica l'eseguibile: il numero di versione e la data del commit da cui è stato compilato.
type Version struct {
	Number string `json:"number"` // versione semver (es. "1.0.0"), vuota nelle build di sviluppo
	Time   string `json:"time"`   // data del commit, RFC 3339, vuota se compilato senza Git (o con go run)
}

// buildVersion legge una volta sola le informazioni che go build scrive nell'eseguibile.
var buildVersion = sync.OnceValue(func() Version {
	v := Version{Number: version.Number}
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return v
	}
	for _, s := range info.Settings {
		if s.Key == "vcs.time" {
			v.Time = s.Value
		}
	}
	return v
})

// getSystem restituisce versione e spazio occupato da database, registrazioni e backup.
func (s *Server) getSystem(w http.ResponseWriter, r *http.Request) error {
	info := SystemInfo{Version: buildVersion(), Update: s.updater.Status()}
	dbPath := s.backups.DBPath()
	info.Database.Path = displayPath(dbPath)
	for _, path := range []string{dbPath, dbPath + "-wal"} {
		if st, err := os.Stat(path); err == nil {
			info.Database.SizeBytes += st.Size()
		}
	}

	opts := s.live.Options()
	info.Recordings.Dir, info.Recordings.Enabled = displayPath(opts.Dir), opts.Record
	files, size, err := s.live.RecordingsUsage()
	if err != nil {
		return err
	}
	info.Recordings.Files, info.Recordings.SizeBytes = files, size
	if info.Recordings.Unfinished.Count, info.Recordings.Unfinished.SizeBytes, err = s.live.UnfinishedUsage(); err != nil {
		return err
	}

	info.Backups.Dir, info.Backups.Keep = displayPath(s.backups.Dir()), s.backups.Keep()
	list, err := s.backups.List()
	if err != nil {
		return err
	}
	info.Backups.Count = len(list)
	for _, b := range list {
		info.Backups.SizeBytes += b.SizeBytes
	}

	if usage, err := disk.UsageOf(filepath.Dir(dbPath)); err == nil {
		info.Disk = &usage
	} else if !errors.Is(err, errors.ErrUnsupported) {
		log.Printf("spazio su disco: %v", err)
	}
	return writeJSON(w, http.StatusOK, info)
}

// updateStatus restituisce solo lo stato degli aggiornamenti: la pagina lo
// chiede spesso durante un download, e /api/system è più pesante.
func (s *Server) updateStatus(w http.ResponseWriter, r *http.Request) error {
	return writeJSON(w, http.StatusOK, s.updater.Status())
}

// checkUpdate controlla subito se c'è una versione nuova, senza scaricarla: se
// c'è, la pagina chiede conferma e la scarica con downloadUpdate. Risponde con
// lo stato aggiornato anche se il controllo fallisce: l'errore è dentro.
func (s *Server) checkUpdate(w http.ResponseWriter, r *http.Request) error {
	if !s.updater.Status().Enabled {
		return errorf(http.StatusConflict, "Gli aggiornamenti automatici sono disattivati")
	}
	// Con un controllo o un download già in corso non si fa nulla: la pagina
	// ne segue l'avanzamento nello stato.
	s.updater.Check(r.Context())
	return writeJSON(w, http.StatusOK, s.updater.Status())
}

// downloadUpdate comincia a scaricare la versione trovata dall'ultimo
// controllo e risponde subito: la pagina segue l'avanzamento nello stato. Il
// download continua anche se la pagina viene chiusa.
func (s *Server) downloadUpdate(w http.ResponseWriter, r *http.Request) error {
	switch err := s.updater.StartDownload(context.WithoutCancel(r.Context())); {
	case errors.Is(err, update.ErrDisabled):
		return errorf(http.StatusConflict, "Gli aggiornamenti automatici sono disattivati")
	case errors.Is(err, update.ErrNothingAvailable):
		return errorf(http.StatusConflict, "Non c'è una versione nuova da scaricare: controlla di nuovo")
	case errors.Is(err, update.ErrInProgress):
		return errorf(http.StatusConflict, "È già in corso un controllo o un download")
	case err != nil:
		return err
	}
	return writeJSON(w, http.StatusAccepted, s.updater.Status())
}

// installUpdate riavvia il server per installare la versione scaricata. La
// risposta arriva prima del riavvio: il server si spegne subito dopo.
func (s *Server) installUpdate(w http.ResponseWriter, r *http.Request) error {
	switch err := s.updater.InstallNow(); {
	case errors.Is(err, update.ErrNothingStaged):
		return errorf(http.StatusConflict, "Non c'è una versione nuova da installare")
	case errors.Is(err, update.ErrBusy):
		return errorf(http.StatusConflict, "Si sta giocando: l'aggiornamento si installerà a fine serata")
	case err != nil:
		return err
	}
	w.WriteHeader(http.StatusAccepted)
	return nil
}

// installDir è la cartella di installazione, quella dell'eseguibile; vuota se
// non si sa. Con go run l'eseguibile sta in una cartella temporanea: lì si usa
// la cartella da cui è stato avviato il server, cioè quella del progetto.
// È una variabile per poterla cambiare nei test.
var installDir = sync.OnceValue(func() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		exe = real
	}
	dir := filepath.Dir(exe)
	if inside(dir, os.TempDir()) {
		if wd, err := os.Getwd(); err == nil {
			return wd
		}
	}
	return dir
})

// inside dice se path è dentro la cartella dir.
func inside(path, dir string) bool {
	rel, err := filepath.Rel(dir, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// displayPath restituisce il percorso relativo alla cartella di installazione,
// da mostrare al posto di quello assoluto. Comincia con il nome della cartella
// di installazione (es. "F1-scoreboard\data\scoreboard.db"), anche se il file
// sta fuori ("bin\..\data\scoreboard.db"). Se non si può (per esempio perché è
// su un altro disco) resta assoluto.
func displayPath(path string) string {
	abs, err := filepath.Abs(path)
	if err != nil {
		return path
	}
	if dir := installDir(); dir != "" {
		if rel, err := filepath.Rel(dir, abs); err == nil {
			if rel == "." {
				return filepath.Base(dir)
			}
			// Senza filepath.Join, che toglierebbe "bin\.." e con lui il nome della cartella.
			return filepath.Base(dir) + string(filepath.Separator) + rel
		}
	}
	return abs
}

// maxRetentionDays è il massimo dei giorni di conservazione delle registrazioni (dieci anni).
const maxRetentionDays = 3650

// getSettings restituisce le impostazioni modificabili dalla pagina Sistema.
func (s *Server) getSettings(w http.ResponseWriter, r *http.Request) error {
	retention, err := s.live.Retention()
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, map[string]any{"recordings": retention})
}

// saveSettings salva le impostazioni; i campi assenti restano come sono. Con la
// nuova conservazione i file delle registrazioni troppo vecchie si eliminano
// subito: la risposta dice quanti erano e quanto spazio occupavano.
// Body: { "recordings": { "days": 30, "keepRecords": true } }
func (s *Server) saveSettings(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		Recordings *struct {
			Days        *float64 `json:"days"` // float per poter rifiutare i decimali con un messaggio chiaro
			KeepRecords *bool    `json:"keepRecords"`
		} `json:"recordings"`
	}
	if err := readJSON(r, &body); err != nil {
		return err
	}
	retention, err := s.live.Retention()
	if err != nil {
		return err
	}
	if in := body.Recordings; in != nil {
		if d := in.Days; d != nil {
			if *d < 0 || *d > maxRetentionDays || *d != math.Trunc(*d) {
				return errorf(http.StatusBadRequest, "I giorni di conservazione delle registrazioni devono essere un numero intero da 0 a %d", maxRetentionDays)
			}
			retention.Days = int(*d)
		}
		if in.KeepRecords != nil {
			retention.KeepRecords = *in.KeepRecords
		}
	}
	deleted, freed, err := s.live.SetRetention(retention)
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, map[string]any{"recordings": retention, "deletedFiles": deleted, "freedBytes": freed})
}

// --- Database online (Turso) ----------------------------------------------

// cloudStatus restituisce lo stato del database online: la pagina lo rilegge
// spesso durante un caricamento.
func (s *Server) cloudStatus(w http.ResponseWriter, r *http.Request) error {
	return writeJSON(w, http.StatusOK, s.cloud.Status())
}

// saveCloudConfig salva nome del PC, organizzazione e token di Turso. Con nome
// e token li verifica su Turso, poi il server controlla subito se caricare.
func (s *Server) saveCloudConfig(w http.ResponseWriter, r *http.Request) error {
	var in cloud.ConfigInput
	if err := readJSON(r, &in); err != nil {
		return err
	}
	if err := s.cloud.SetConfig(r.Context(), in); err != nil {
		return errorf(http.StatusBadRequest, "%s", cloud.ErrorMessage(err))
	}
	return writeJSON(w, http.StatusOK, s.cloud.Status())
}

// uploadCloud carica subito il database, anche se non è cambiato, e risponde
// senza aspettare: la pagina segue l'avanzamento nello stato.
func (s *Server) uploadCloud(w http.ResponseWriter, r *http.Request) error {
	switch err := s.cloud.UploadNow(); {
	case errors.Is(err, cloud.ErrNotConfigured):
		return errorf(http.StatusConflict, "Inserisci il nome del PC e il token di Turso per attivare il caricamento")
	case errors.Is(err, cloud.ErrInProgress):
		return errorf(http.StatusConflict, "È già in corso un caricamento")
	case err != nil:
		return err
	}
	return writeJSON(w, http.StatusAccepted, s.cloud.Status())
}
