package cloud

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// La configurazione sta in un file JSON accanto al database e non dentro il
// database: chi sostituisce il database con quello di un altro PC non deve
// prenderne anche il nome, altrimenti caricherebbe sopra la sua copia remota.
// Per lo stesso motivo il token non finisce nei backup né su Turso.

// Config è la configurazione del database online di questo PC.
type Config struct {
	// ID distingue questo PC dagli altri anche se hanno lo stesso nome: è nel
	// nome dei database remoti, e ogni PC elimina solo i database con il suo ID.
	ID    string  `json:"id"`
	Name  string  `json:"name"`  // nome del PC scelto nella pagina Sistema, vuoto = caricamento spento
	Org   string  `json:"org"`   // organizzazione di Turso (slug)
	Token string  `json:"token"` // token della Platform API di Turso
	Last  *Upload `json:"lastUpload,omitempty"`
}

// Upload descrive l'ultimo caricamento riuscito.
type Upload struct {
	At        time.Time `json:"at"`
	Database  string    `json:"database"`  // nome del database su Turso
	Hash      string    `json:"hash"`      // SHA-256 della copia caricata: se non cambia non si ricarica
	SizeBytes int64     `json:"sizeBytes"` // dimensione della copia caricata
	// Format è il formato della copia (uploadFormat): con un formato nuovo si
	// ricarica anche se il database non è cambiato.
	Format int `json:"format"`
}

// enabled dice se il caricamento è attivo: servono il nome del PC e il token.
func (c Config) enabled() bool { return c.Name != "" && c.Token != "" }

func loadConfig(path string) (Config, error) {
	var c Config
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return c, nil
	}
	if err != nil {
		return c, err
	}
	if err := json.Unmarshal(data, &c); err != nil {
		return c, fmt.Errorf("remote: configurazione non valida (%s): %w", path, err)
	}
	return c, nil
}

// save scrive la configurazione in un file temporaneo e poi lo rinomina, così
// uno spegnimento a metà non lascia un file rovinato. Il file contiene il
// token: lo può leggere solo l'utente.
func (c Config) save(path string) error {
	data, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

func newID() string {
	b := make([]byte, 3)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// Nomi dei database su Turso: f1-scoreboard-<id>-<AAAAMMGGhhmmss>-<nome>.
// Turso accetta minuscole, numeri e trattini, fino a 64 caratteri; l'ID e
// l'ora (UTC) hanno lunghezza fissa, quindi il nome si legge senza ambiguità.
const (
	remotePrefix  = "f1-scoreboard-"
	stampLayout   = "20060102150405"
	maxNameLength = 24
)

var (
	remotePattern = regexp.MustCompile(`^` + remotePrefix + `([0-9a-f]{6})-(\d{14})-([a-z0-9-]+)$`)
	namePattern   = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	spaces        = regexp.MustCompile(`[\s_]+`)
)

// remoteName è il nome del database su Turso caricato dal PC id all'istante at.
func remoteName(id string, at time.Time, name string) string {
	return remotePrefix + id + "-" + at.UTC().Format(stampLayout) + "-" + name
}

// remoteInfo sono le parti del nome di un database caricato da un PC.
type remoteInfo struct {
	ID   string
	At   time.Time
	Name string
}

// parseRemote legge il nome di un database su Turso; ok è falso per i
// database che non sono copie del segnapunti.
func parseRemote(dbName string) (info remoteInfo, ok bool) {
	m := remotePattern.FindStringSubmatch(dbName)
	if m == nil {
		return info, false
	}
	at, err := time.Parse(stampLayout, m[2])
	if err != nil {
		return info, false
	}
	return remoteInfo{ID: m[1], At: at, Name: m[3]}, true
}

// ErrInvalidName indica un nome del PC che non si può usare su Turso.
var ErrInvalidName = fmt.Errorf("il nome del PC può contenere solo lettere minuscole senza accenti, numeri e trattini, al massimo %d caratteri", maxNameLength)

// normalizeName porta il nome del PC nella forma usata su Turso: minuscolo,
// con trattini al posto degli spazi. Il nome vuoto resta vuoto (caricamento spento).
func normalizeName(name string) (string, error) {
	n := strings.Trim(spaces.ReplaceAllString(strings.ToLower(strings.TrimSpace(name)), "-"), "-")
	if n == "" {
		return "", nil
	}
	if len(n) > maxNameLength || !namePattern.MatchString(n) {
		return "", ErrInvalidName
	}
	return n, nil
}
