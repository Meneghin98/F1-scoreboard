package cloud

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// Client per la Platform API di Turso (https://docs.turso.tech/api-reference)
// e per il caricamento dei file sull'host dei singoli database.

// errUnauthorized indica un token di Turso non valido o senza i permessi necessari.
var errUnauthorized = errors.New("token di Turso non valido o senza i permessi necessari")

// turso parla con la Platform API usando il token della piattaforma.
type turso struct {
	api    string // URL base della Platform API
	token  string
	client *http.Client
	// dbURL dà l'indirizzo base dell'host di un database (https://<hostname>):
	// è un campo per poterlo cambiare nei test.
	dbURL func(hostname string) string
}

func newTurso(api, token string) *turso {
	return &turso{
		api:    api,
		token:  token,
		client: &http.Client{Timeout: 10 * time.Minute},
		dbURL:  func(hostname string) string { return "https://" + hostname },
	}
}

// remoteDB è un database dell'organizzazione.
type remoteDB struct {
	Name     string `json:"Name"`
	Hostname string `json:"Hostname"`
}

type organization struct {
	Slug string `json:"slug"`
	Type string `json:"type"` // "personal" o "team"
}

type group struct {
	Name string `json:"name"`
}

// organizations restituisce le organizzazioni a cui il token dà accesso.
func (t *turso) organizations(ctx context.Context) ([]organization, error) {
	var orgs []organization
	err := t.do(ctx, http.MethodGet, "/v1/organizations", nil, &orgs)
	return orgs, err
}

// groups restituisce i gruppi dell'organizzazione: ogni database ne deve avere uno.
func (t *turso) groups(ctx context.Context, org string) ([]group, error) {
	var res struct {
		Groups []group `json:"groups"`
	}
	err := t.do(ctx, http.MethodGet, "/v1/organizations/"+url.PathEscape(org)+"/groups", nil, &res)
	return res.Groups, err
}

// databases restituisce tutti i database dell'organizzazione.
func (t *turso) databases(ctx context.Context, org string) ([]remoteDB, error) {
	var res struct {
		Databases []remoteDB `json:"databases"`
	}
	err := t.do(ctx, http.MethodGet, "/v1/organizations/"+url.PathEscape(org)+"/databases", nil, &res)
	return res.Databases, err
}

// createForUpload crea un database vuoto, pronto a ricevere un file con upload.
func (t *turso) createForUpload(ctx context.Context, org, name, grp string) (remoteDB, error) {
	body := map[string]any{"name": name, "group": grp, "seed": map[string]string{"type": "database_upload"}}
	var res struct {
		Database remoteDB `json:"database"`
	}
	err := t.do(ctx, http.MethodPost, "/v1/organizations/"+url.PathEscape(org)+"/databases", body, &res)
	if err != nil {
		return remoteDB{}, err
	}
	if res.Database.Name == "" {
		res.Database.Name = name
	}
	// La risposta della creazione dovrebbe avere già l'host: se non c'è lo si
	// prende dalla lista dei database.
	if !strings.Contains(res.Database.Hostname, ".") {
		list, err := t.databases(ctx, org)
		if err != nil {
			return remoteDB{}, err
		}
		for _, d := range list {
			if d.Name == name {
				res.Database.Hostname = d.Hostname
			}
		}
		if !strings.Contains(res.Database.Hostname, ".") {
			return remoteDB{}, fmt.Errorf("Turso non ha indicato l'indirizzo del database %s", name)
		}
	}
	return res.Database, nil
}

// deleteDB elimina un database dell'organizzazione.
func (t *turso) deleteDB(ctx context.Context, org, name string) error {
	return t.do(ctx, http.MethodDelete, "/v1/organizations/"+url.PathEscape(org)+"/databases/"+url.PathEscape(name), nil, nil)
}

// dbToken crea un token per accedere a un database, valido per un giorno:
// serve solo per l'operazione in corso. readOnly per scaricarlo soltanto.
func (t *turso) dbToken(ctx context.Context, org, name string, readOnly bool) (string, error) {
	var res struct {
		JWT string `json:"jwt"`
	}
	access := "full-access"
	if readOnly {
		access = "read-only"
	}
	path := "/v1/organizations/" + url.PathEscape(org) + "/databases/" + url.PathEscape(name) +
		"/auth/tokens?expiration=1d&authorization=" + access
	if err := t.do(ctx, http.MethodPost, path, nil, &res); err != nil {
		return "", err
	}
	if res.JWT == "" {
		return "", errors.New("Turso non ha restituito il token del database")
	}
	return res.JWT, nil
}

// upload carica il file SQLite path nel database appena creato con createForUpload.
func (t *turso) upload(ctx context.Context, db remoteDB, dbToken, path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.dbURL(db.Hostname)+"/v1/upload", f)
	if err != nil {
		return err
	}
	req.ContentLength = info.Size()
	req.Header.Set("Authorization", "Bearer "+dbToken)
	req.Header.Set("Content-Type", "application/octet-stream")
	res, err := t.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return responseError(res)
	}
	return nil
}

// maxDumpSize limita lo script SQL scaricato, contro risposte sbagliate.
const maxDumpSize = 1 << 30

// dump scarica il contenuto di un database come script SQL (tabelle e dati).
func (t *turso) dump(ctx context.Context, db remoteDB, dbToken string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, t.dbURL(db.Hostname)+"/dump", nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+dbToken)
	res, err := t.client.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", responseError(res)
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, maxDumpSize+1))
	if err != nil {
		return "", err
	}
	if len(data) > maxDumpSize {
		return "", errors.New("la copia su Turso è troppo grande")
	}
	return string(data), nil
}

// do esegue una chiamata alla Platform API e decodifica la risposta in out (se non è nil).
func (t *turso) do(ctx context.Context, method, path string, body, out any) error {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = strings.NewReader(string(data))
	}
	req, err := http.NewRequestWithContext(ctx, method, t.api+path, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+t.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := t.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return responseError(res)
	}
	if out == nil {
		return nil
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 10<<20)).Decode(out); err != nil {
		return fmt.Errorf("risposta di Turso non valida: %w", err)
	}
	return nil
}

// responseError trasforma una risposta d'errore di Turso in un errore leggibile.
func responseError(res *http.Response) error {
	if res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden {
		return errUnauthorized
	}
	data, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
	var body struct {
		Error string `json:"error"`
	}
	msg := strings.TrimSpace(string(data))
	if json.Unmarshal(data, &body) == nil && body.Error != "" {
		msg = body.Error
	}
	if msg == "" {
		msg = res.Status
	}
	return fmt.Errorf("Turso ha risposto %d: %s", res.StatusCode, msg)
}
