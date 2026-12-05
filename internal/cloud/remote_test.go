package cloud

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"f1-scoreboard/internal/store"
)

// sqlDump scrive il database data come lo script SQL di GET /dump di Turso:
// tabelle, righe e poi indici, in una transazione, senza PRAGMA user_version.
func sqlDump(t *testing.T, data []byte) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "dump.db")
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var out strings.Builder
	out.WriteString("PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n")
	type table struct{ name, sql string }
	var tables []table
	var indexes []string
	rows, err := db.Query("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid")
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var typ, name, s string
		if err := rows.Scan(&typ, &name, &s); err != nil {
			t.Fatal(err)
		}
		if typ == "table" {
			tables = append(tables, table{name, s})
		} else {
			indexes = append(indexes, s)
		}
	}
	rows.Close()
	for _, tb := range tables {
		out.WriteString(tb.sql + ";\n")
		var cols []string
		crows, err := db.Query(fmt.Sprintf("SELECT name FROM pragma_table_info('%s')", tb.name))
		if err != nil {
			t.Fatal(err)
		}
		for crows.Next() {
			var c string
			crows.Scan(&c)
			cols = append(cols, fmt.Sprintf("quote(\"%s\")", c))
		}
		crows.Close()
		vrows, err := db.Query(fmt.Sprintf("SELECT %s FROM \"%s\"", strings.Join(cols, " || ',' || "), tb.name))
		if err != nil {
			t.Fatal(err)
		}
		for vrows.Next() {
			var values string
			vrows.Scan(&values)
			fmt.Fprintf(&out, "INSERT INTO %s VALUES(%s);\n", tb.name, values)
		}
		vrows.Close()
	}
	for _, s := range indexes {
		out.WriteString(s + ";\n")
	}
	out.WriteString("COMMIT;\n")
	return out.String()
}

// secondPC prepara un altro PC che usa lo stesso Turso finto del primo.
func secondPC(t *testing.T, first *Manager) *Manager {
	t.Helper()
	dir := t.TempDir()
	db, err := store.Open(filepath.Join(dir, "scoreboard.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	m, err := New(Options{
		DB: db, ConfigPath: filepath.Join(dir, "cloud.json"), TempDir: dir, API: first.opts.API, DBURL: first.opts.DBURL,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.CloseCopies)
	return m
}

func TestDownloadCopy(t *testing.T) {
	torneo, _, db, _ := setup(t)
	ctx := context.Background()
	if _, err := db.Exec("INSERT INTO players (name, team) VALUES ('Mario', 'Ferrari'), ('Luigi', NULL)"); err != nil {
		t.Fatal(err)
	}
	if err := torneo.SetConfig(ctx, ConfigInput{Name: "torneo", Token: token("platform-token")}); err != nil {
		t.Fatal(err)
	}
	torneo.tryCheck(false)
	if st := torneo.Status(); st.Error != "" {
		t.Fatal(st.Error)
	}

	casa := secondPC(t, torneo)
	if _, err := casa.Remotes(ctx); !errors.Is(err, ErrNotConfigured) {
		t.Fatalf("elenco senza token: %v", err)
	}
	if err := casa.SetConfig(ctx, ConfigInput{Name: "casa", Token: token("platform-token")}); err != nil {
		t.Fatal(err)
	}
	casa.tryCheck(false)

	// Ogni PC vede solo gli altri.
	list, err := casa.Remotes(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].Name != "torneo" || list[0].ID != torneo.cfg.ID || list[0].Copy != nil {
		t.Fatalf("PC visti da casa: %+v", list)
	}

	c, err := casa.Download(ctx, list[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	if c.Name != "torneo" || c.Database != list[0].Database || c.UploadedAt != list[0].UploadedAt {
		t.Fatalf("copia scaricata: %+v", c)
	}
	copyDB, info, err := casa.OpenCopy(c.ID)
	if err != nil || info != c {
		t.Fatalf("OpenCopy: %+v, %v", info, err)
	}
	var names string
	if err := copyDB.QueryRow("SELECT group_concat(name, ',') FROM (SELECT name FROM players ORDER BY name)").Scan(&names); err != nil || names != "Luigi,Mario" {
		t.Fatalf("piloti nella copia: %q, %v", names, err)
	}
	var schema, info2 int
	copyDB.QueryRow("PRAGMA user_version").Scan(&schema)
	copyDB.QueryRow("SELECT count(*) FROM sqlite_master WHERE name = ?", infoTable).Scan(&info2)
	if schema != store.Version() || info2 != 0 {
		t.Fatalf("versione dello schema %d (voglio %d), tabella %s presente: %d", schema, store.Version(), infoTable, info2)
	}
	// La copia è in sola lettura.
	if _, err := copyDB.Exec("DELETE FROM players"); err == nil {
		t.Fatal("scrittura riuscita sulla copia")
	}
	// Il database locale di casa non è stato toccato.
	var local int
	casa.opts.DB.QueryRow("SELECT count(*) FROM players").Scan(&local)
	if local != 0 {
		t.Fatalf("il database di casa ha %d piloti", local)
	}

	// L'elenco ora mostra la copia scaricata; un nuovo download la sostituisce anche se è aperta.
	if list, _ := casa.Remotes(ctx); list[0].Copy == nil || *list[0].Copy != c {
		t.Fatalf("copia nell'elenco: %+v", list[0].Copy)
	}
	if _, err := db.Exec("INSERT INTO players (name) VALUES ('Peach')"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Second)
	torneo.tryCheck(false)
	if _, err := casa.Download(ctx, c.ID); err != nil {
		t.Fatal(err)
	}
	copyDB, _, _ = casa.OpenCopy(c.ID)
	var n int
	if err := copyDB.QueryRow("SELECT count(*) FROM players").Scan(&n); err != nil || n != 3 {
		t.Fatalf("piloti dopo il nuovo download: %d, %v", n, err)
	}

	if _, err := casa.Download(ctx, "abcdef"); !errors.Is(err, ErrRemoteNotFound) {
		t.Fatalf("PC che non esiste: %v", err)
	}
	if _, _, err := casa.OpenCopy("../../x"); !errors.Is(err, ErrCopyNotFound) {
		t.Fatalf("ID non valido: %v", err)
	}
}

// Una copia senza remote_info (caricata dalla prima versione) o di un
// programma più nuovo non si scarica, con un messaggio che dice cosa fare.
func TestDownloadIncompatible(t *testing.T) {
	m, fake, _, _ := setup(t)
	ctx := context.Background()
	if err := m.SetConfig(ctx, ConfigInput{Name: "casa", Token: token("platform-token")}); err != nil {
		t.Fatal(err)
	}
	old := remoteName("aaaaaa", time.Now(), "vecchio")
	fake.dbs[old] = []byte("vecchio")
	fake.dumps = map[string]string{old: "BEGIN TRANSACTION;\nCREATE TABLE players (id INTEGER PRIMARY KEY, name TEXT);\nCOMMIT;\n"}
	if _, err := m.Download(ctx, "aaaaaa"); err == nil || !strings.Contains(err.Error(), "versione precedente") {
		t.Fatalf("copia senza remote_info: %v", err)
	}

	newer := remoteName("bbbbbb", time.Now(), "nuovo")
	fake.dbs[newer] = []byte("nuovo")
	fake.dumps[newer] = fmt.Sprintf("BEGIN TRANSACTION;\nCREATE TABLE %s (pc_id TEXT, pc_name TEXT, app_version TEXT, schema_version INTEGER, uploaded_at TEXT);\n"+
		"INSERT INTO %s VALUES('bbbbbb','nuovo','9.0.0',%d,'2026-12-04 10:00:00');\nCOMMIT;\n", infoTable, infoTable, store.Version()+1)
	if _, err := m.Download(ctx, "bbbbbb"); err == nil || !strings.Contains(err.Error(), "più nuova") {
		t.Fatalf("copia di un programma più nuovo: %v", err)
	}
	if _, err := os.Stat(m.copyPath("bbbbbb")); err == nil {
		t.Fatal("rimasta una copia non valida")
	}
}

// Una copia nel formato vecchio si ricarica anche se il database non è cambiato.
func TestReuploadOldFormat(t *testing.T) {
	m, fake, _, _ := setup(t)
	if err := m.SetConfig(context.Background(), ConfigInput{Name: "casa", Token: token("platform-token")}); err != nil {
		t.Fatal(err)
	}
	m.tryCheck(false)
	m.mu.Lock()
	m.cfg.Last.Format = 1
	m.mu.Unlock()
	time.Sleep(time.Second)
	m.tryCheck(false)
	if len(fake.created) != 2 {
		t.Fatalf("copia nel formato vecchio non ricaricata: %v", fake.created)
	}
}
