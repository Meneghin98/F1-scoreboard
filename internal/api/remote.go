package api

import (
	"database/sql"
	"errors"
	"net/http"
	"os"
	"path/filepath"

	"f1-scoreboard/internal/cloud"
	"f1-scoreboard/internal/live"
)

// Consultazione delle copie degli altri PC, scaricate da Turso. La pagina
// /remote/<id>/ è la stessa app, che chiama le API sotto /remote/<id>/api/:
// qui le serve un Server con la copia al posto del database locale, in sola
// lettura. Live e registrazioni sono vuote: la telemetria è di questo PC e i
// file delle registrazioni restano sull'altro.

// remoteServer è il Server di una copia, legato alla connessione con cui è stata aperta.
type remoteServer struct {
	db      *sql.DB
	handler http.Handler
}

// listRemotes restituisce gli altri PC con una copia su Turso.
func (s *Server) listRemotes(w http.ResponseWriter, r *http.Request) error {
	list, err := s.cloud.Remotes(r.Context())
	if errors.Is(err, cloud.ErrNotConfigured) {
		return errorf(http.StatusConflict, "Inserisci il token di Turso per vedere gli altri PC")
	}
	if err != nil {
		return errorf(http.StatusBadGateway, "%s", cloud.ErrorMessage(err))
	}
	return writeJSON(w, http.StatusOK, list)
}

// downloadRemote scarica la copia più recente di un altro PC, al posto di
// quella scaricata prima. Il database locale non viene toccato.
func (s *Server) downloadRemote(w http.ResponseWriter, r *http.Request) error {
	c, err := s.cloud.Download(r.Context(), r.PathValue("id"))
	switch {
	case errors.Is(err, cloud.ErrNotConfigured):
		return errorf(http.StatusConflict, "Inserisci il token di Turso per scaricare le copie degli altri PC")
	case errors.Is(err, cloud.ErrRemoteNotFound):
		return errorf(http.StatusNotFound, "Questo PC non ha copie su Turso")
	case err != nil:
		return errorf(http.StatusBadGateway, "%s", cloud.ErrorMessage(err))
	}
	return writeJSON(w, http.StatusOK, c)
}

// serveRemote passa la richiesta al Server della copia /remote/{id}/.
func (s *Server) serveRemote(w http.ResponseWriter, r *http.Request) error {
	id := r.PathValue("id")
	db, c, err := s.cloud.OpenCopy(id)
	if errors.Is(err, cloud.ErrCopyNotFound) {
		return errorf(http.StatusNotFound, "La copia di questo PC non è scaricata: scaricala dalla pagina Sistema")
	}
	if err != nil {
		return err
	}
	s.remotesMu.Lock()
	rs := s.remotes[id]
	if rs == nil || rs.db != db {
		// Prima volta, o copia scaricata di nuovo: la connessione è cambiata.
		rs = &remoteServer{db: db, handler: http.StripPrefix("/remote/"+id, newRemoteHandler(db, c))}
		if s.remotes == nil {
			s.remotes = map[string]*remoteServer{}
		}
		s.remotes[id] = rs
	}
	s.remotesMu.Unlock()
	rs.handler.ServeHTTP(w, r)
	return nil
}

// newRemoteHandler restituisce le API dei dati della copia c.
func newRemoteHandler(db *sql.DB, c cloud.Copy) http.Handler {
	// Il servizio Live non viene avviato: non riceve telemetria e mostra solo
	// lo stato vuoto. La cartella delle registrazioni non esiste, quindi le
	// registrazioni dell'altro PC risultano senza file.
	noRecordings := filepath.Join(os.TempDir(), "f1-scoreboard-remote-"+c.ID+"-senza-registrazioni")
	rs := &Server{db: db, live: live.NewService(db, live.Options{Dir: noRecordings}), source: &c}
	mux := http.NewServeMux()
	rs.dataRoutes(mux)
	mux.Handle("GET /api/source", rs.handle(func(w http.ResponseWriter, r *http.Request) error {
		return writeJSON(w, http.StatusOK, c)
	}))
	mux.Handle("/api/", rs.handle(func(w http.ResponseWriter, r *http.Request) error {
		return errorf(http.StatusNotFound, "Non disponibile mentre consulti i dati di %s", c.Name)
	}))
	return mux
}

// remoteIndex serve la pagina dell'app per /remote/{id}/: i file in assets/
// hanno percorsi assoluti, quindi basta index.html.
func remoteIndex(static http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r2 := r.Clone(r.Context())
		r2.URL.Path = "/"
		static.ServeHTTP(w, r2)
	})
}
