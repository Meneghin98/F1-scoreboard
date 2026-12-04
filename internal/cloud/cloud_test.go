package cloud

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"f1-scoreboard/internal/store"
)

// fakeTurso simula la Platform API e il caricamento sugli host dei database.
type fakeTurso struct {
	mu       sync.Mutex
	dbs      map[string][]byte // nome → file caricato (nil se creato e non ancora caricato)
	created  []string
	deleted  []string
	failNext bool              // il prossimo caricamento risponde con un errore
	dumps    map[string]string // script di /dump già pronti, per nome; gli altri si generano dal file caricato
}

func (f *fakeTurso) names() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var names []string
	for n := range f.dbs {
		names = append(names, n)
	}
	slices.Sort(names)
	return names
}

func (f *fakeTurso) handler(t *testing.T) http.Handler {
	mux := http.NewServeMux()
	auth := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer platform-token" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			h(w, r)
		}
	}
	mux.HandleFunc("GET /v1/organizations", auth(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode([]map[string]string{{"slug": "me", "type": "personal"}})
	}))
	mux.HandleFunc("GET /v1/organizations/me/groups", auth(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"groups": []map[string]string{{"name": "default"}}})
	}))
	mux.HandleFunc("GET /v1/organizations/me/databases", auth(func(w http.ResponseWriter, r *http.Request) {
		var list []map[string]string
		for _, n := range f.names() {
			list = append(list, map[string]string{"Name": n, "Hostname": n + "-me.turso.io"})
		}
		json.NewEncoder(w).Encode(map[string]any{"databases": list})
	}))
	mux.HandleFunc("POST /v1/organizations/me/databases", auth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Name  string `json:"name"`
			Group string `json:"group"`
			Seed  struct {
				Type string `json:"type"`
			} `json:"seed"`
		}
		json.NewDecoder(r.Body).Decode(&body)
		if body.Group != "default" || body.Seed.Type != "database_upload" {
			t.Errorf("creazione con gruppo %q e seed %q", body.Group, body.Seed.Type)
		}
		f.mu.Lock()
		f.dbs[body.Name] = nil
		f.created = append(f.created, body.Name)
		f.mu.Unlock()
		json.NewEncoder(w).Encode(map[string]any{"database": map[string]string{"Name": body.Name, "Hostname": body.Name + "-me.turso.io"}})
	}))
	mux.HandleFunc("DELETE /v1/organizations/me/databases/{name}", auth(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		delete(f.dbs, r.PathValue("name"))
		f.deleted = append(f.deleted, r.PathValue("name"))
		f.mu.Unlock()
		json.NewEncoder(w).Encode(map[string]string{"database": r.PathValue("name")})
	}))
	mux.HandleFunc("POST /v1/organizations/me/databases/{name}/auth/tokens", auth(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]string{"jwt": "db-token-" + r.PathValue("name")})
	}))
	mux.HandleFunc("GET /host/{host}/dump", func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimSuffix(r.PathValue("host"), "-me.turso.io")
		if r.Header.Get("Authorization") != "Bearer db-token-"+name {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		f.mu.Lock()
		dump, ready := f.dumps[name]
		data := f.dbs[name]
		f.mu.Unlock()
		if !ready {
			dump = sqlDump(t, data)
		}
		io.WriteString(w, dump)
	})
	mux.HandleFunc("POST /host/{host}/v1/upload", func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimSuffix(r.PathValue("host"), "-me.turso.io")
		if r.Header.Get("Authorization") != "Bearer db-token-"+name {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		data, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.failNext {
			f.failNext = false
			http.Error(w, `{"error":"invalid database file"}`, http.StatusBadRequest)
			return
		}
		if int64(len(data)) != r.ContentLength {
			t.Errorf("caricati %d byte, Content-Length %d", len(data), r.ContentLength)
		}
		f.dbs[name] = data
	})
	return mux
}

func setup(t *testing.T) (*Manager, *fakeTurso, *sql.DB, string) {
	t.Helper()
	dir := t.TempDir()
	db, err := store.Open(filepath.Join(dir, "scoreboard.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	fake := &fakeTurso{dbs: map[string][]byte{}}
	srv := httptest.NewServer(fake.handler(t))
	t.Cleanup(srv.Close)
	m, err := New(Options{
		DB: db, ConfigPath: filepath.Join(dir, "cloud.json"), TempDir: dir, API: srv.URL,
		DBURL: func(hostname string) string { return srv.URL + "/host/" + hostname },
	})
	if err != nil {
		t.Fatal(err)
	}
	return m, fake, db, dir
}

func token(s string) *string { return &s }

func TestNormalizeName(t *testing.T) {
	for in, want := range map[string]string{
		"":              "",
		"  Casa  ":      "casa",
		"PC Torneo":     "pc-torneo",
		"allenamento_2": "allenamento-2",
		" - circolo - ": "circolo",
	} {
		if got, err := normalizeName(in); err != nil || got != want {
			t.Errorf("normalizeName(%q) = %q, %v; voglio %q", in, got, err, want)
		}
	}
	for _, in := range []string{"più", "a/b", strings.Repeat("x", maxNameLength+1)} {
		if _, err := normalizeName(in); !errors.Is(err, ErrInvalidName) {
			t.Errorf("normalizeName(%q): errore %v, voglio ErrInvalidName", in, err)
		}
	}
}

func TestRemoteName(t *testing.T) {
	at := time.Date(2026, 12, 4, 15, 30, 0, 0, time.UTC)
	name := remoteName("a1b2c3", at, "pc-torneo")
	if len(name) > 64 || name != "f1-scoreboard-a1b2c3-20261204153000-pc-torneo" {
		t.Fatalf("nome remoto %q", name)
	}
	got, ok := parseRemote(name)
	if !ok || got.ID != "a1b2c3" || !got.At.Equal(at) || got.Name != "pc-torneo" {
		t.Fatalf("parseRemote = %+v, %v", got, ok)
	}
	if _, ok := parseRemote("altro-database"); ok {
		t.Fatal("un database qualsiasi non è una copia del segnapunti")
	}
	if long := remoteName("a1b2c3", at, strings.Repeat("x", maxNameLength)); len(long) > 64 {
		t.Fatalf("il nome più lungo supera i 64 caratteri di Turso: %d", len(long))
	}
}

func TestUploadOnlyWhenChanged(t *testing.T) {
	m, fake, db, dir := setup(t)

	// Senza configurazione non si carica nulla.
	m.tryCheck(false)
	if len(fake.created) != 0 || m.Status().Enabled {
		t.Fatal("caricamento senza configurazione")
	}

	// Una copia di un altro PC, che non va mai toccata.
	other := remoteName("ffffff", time.Now(), "pc-torneo")
	fake.dbs[other] = []byte("altro")

	if err := m.SetConfig(context.Background(), ConfigInput{Name: "Allenamento", Token: token("platform-token")}); err != nil {
		t.Fatal(err)
	}
	st := m.Status()
	if !st.Enabled || st.Name != "allenamento" || st.Org != "me" || !st.HasToken {
		t.Fatalf("stato dopo la configurazione: %+v", st)
	}

	m.tryCheck(false)
	st = m.Status()
	if st.Error != "" || st.LastUpload == nil || len(fake.created) != 1 {
		t.Fatalf("primo caricamento: %+v, creati %v", st, fake.created)
	}
	first := fake.created[0]
	data := fake.dbs[first]
	// Il file caricato è un database SQLite in modalità WAL (byte 18 e 19 = 2) con pagine da 4096 byte.
	if !strings.HasPrefix(string(data), "SQLite format 3\x00") || data[18] != 2 || data[19] != 2 || data[16] != 0x10 || data[17] != 0 {
		t.Fatalf("file caricato non nel formato di Turso: intestazione % x", data[:24])
	}

	// Senza modifiche al database non si ricarica.
	m.tryCheck(false)
	if len(fake.created) != 1 {
		t.Fatalf("ricaricato senza modifiche: %v", fake.created)
	}

	// Dopo una modifica sì, e la copia vecchia di questo PC si elimina.
	if _, err := db.Exec("INSERT INTO players (name) VALUES ('Mario')"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Second) // il nome del database remoto ha i secondi
	m.tryCheck(false)
	if len(fake.created) != 2 {
		t.Fatalf("non ricaricato dopo una modifica: %v", fake.created)
	}
	if names := fake.names(); !slices.Equal(names, []string{fake.created[1], other}) && !slices.Equal(names, []string{other, fake.created[1]}) {
		t.Fatalf("database su Turso: %v", names)
	}
	if m.Status().LastUpload.Database != fake.created[1] {
		t.Fatalf("ultimo caricamento: %+v", m.Status().LastUpload)
	}

	// La configurazione è nel file e non contiene copie temporanee rimaste.
	reloaded, err := New(Options{DB: db, ConfigPath: filepath.Join(dir, "cloud.json"), TempDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.cfg.Last == nil || reloaded.cfg.Last.Database != fake.created[1] || reloaded.cfg.Token != "platform-token" {
		t.Fatalf("configurazione salvata: %+v", reloaded.cfg)
	}
	if tmp, _ := filepath.Glob(filepath.Join(dir, "cloud-*")); len(tmp) != 0 {
		t.Fatalf("file temporanei rimasti: %v", tmp)
	}
}

func TestUploadFailureKeepsPreviousCopy(t *testing.T) {
	m, fake, db, _ := setup(t)
	if err := m.SetConfig(context.Background(), ConfigInput{Name: "casa", Token: token("platform-token")}); err != nil {
		t.Fatal(err)
	}
	m.tryCheck(false)
	first := m.Status().LastUpload.Database

	if _, err := db.Exec("INSERT INTO players (name) VALUES ('Luigi')"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Second)
	fake.failNext = true
	m.tryCheck(false)
	st := m.Status()
	if st.Error == "" || st.LastUpload.Database != first {
		t.Fatalf("dopo un caricamento fallito: %+v", st)
	}
	// Il database creato per il caricamento fallito è stato eliminato, la copia di prima resta.
	if names := fake.names(); !slices.Equal(names, []string{first}) {
		t.Fatalf("database su Turso: %v", names)
	}

	// Il controllo successivo riprova.
	m.tryCheck(false)
	if st := m.Status(); st.Error != "" || st.LastUpload.Database == first {
		t.Fatalf("secondo tentativo: %+v", st)
	}
}

func TestSetConfig(t *testing.T) {
	m, fake, _, _ := setup(t)
	fake.dbs[remoteName("ffffff", time.Now(), "torneo")] = []byte("altro")
	ctx := context.Background()

	if err := m.SetConfig(ctx, ConfigInput{Name: "torneo", Token: token("platform-token")}); !errors.Is(err, ErrNameTaken) {
		t.Fatalf("nome di un altro PC: errore %v", err)
	}
	if err := m.SetConfig(ctx, ConfigInput{Name: "casa", Token: token("sbagliato")}); !errors.Is(err, errUnauthorized) {
		t.Fatalf("token sbagliato: errore %v", err)
	}
	if err := m.SetConfig(ctx, ConfigInput{Name: "città"}); !errors.Is(err, ErrInvalidName) {
		t.Fatalf("nome con accenti: errore %v", err)
	}
	if m.Status().Name != "" {
		t.Fatal("configurazione salvata nonostante gli errori")
	}

	// Il nome senza token si salva, ma il caricamento resta spento.
	if err := m.SetConfig(ctx, ConfigInput{Name: "casa"}); err != nil {
		t.Fatal(err)
	}
	if st := m.Status(); st.Name != "casa" || st.Enabled {
		t.Fatalf("solo nome: %+v", st)
	}
	if err := m.UploadNow(); !errors.Is(err, ErrNotConfigured) {
		t.Fatalf("UploadNow senza token: %v", err)
	}

	// Token nil lascia quello salvato.
	if err := m.SetConfig(ctx, ConfigInput{Name: "casa", Token: token("platform-token")}); err != nil {
		t.Fatal(err)
	}
	if err := m.SetConfig(ctx, ConfigInput{Name: "casa-mia"}); err != nil {
		t.Fatal(err)
	}
	if st := m.Status(); !st.Enabled || st.Name != "casa-mia" {
		t.Fatalf("token tenuto: %+v", st)
	}
	data, err := os.ReadFile(m.opts.ConfigPath)
	if err != nil || !strings.Contains(string(data), `"platform-token"`) {
		t.Fatalf("file di configurazione: %s, %v", data, err)
	}
}

func TestUploadNow(t *testing.T) {
	m, fake, _, _ := setup(t)
	if err := m.SetConfig(context.Background(), ConfigInput{Name: "casa", Token: token("platform-token")}); err != nil {
		t.Fatal(err)
	}
	m.tryCheck(false)
	time.Sleep(time.Second)
	// "Carica ora" carica anche senza modifiche.
	if err := m.UploadNow(); err != nil {
		t.Fatal(err)
	}
	m.wg.Wait()
	if len(fake.created) != 2 || m.Status().Phase != "" {
		t.Fatalf("caricamento manuale: creati %v, stato %+v", fake.created, m.Status())
	}
}
