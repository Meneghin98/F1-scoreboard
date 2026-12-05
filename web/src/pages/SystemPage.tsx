import { Fragment, type FormEvent, type ReactNode, useCallback, useEffect, useState } from 'react';
import { api, autoBackupUrl, backupUrl } from '../lib/api';
import { useConfirm } from '../lib/confirm';
import { formatBytes, formatDateTime } from '../lib/format';
import { isLive, sessionSummary, telemetryProblem } from '../lib/live';
import { href } from '../lib/route';
import { applyTheme, savedTheme, THEMES } from '../lib/theme';
import { useToast } from '../lib/toast';
import type { BackupInfo, CloudStatus, RemotePC, Retention, SystemInfo, UpdateStatus } from '../lib/types';
import { useLive } from '../lib/useLive';
import { useLoad } from '../lib/useLoad';
import { Button, buttonClass, Card, cx, fieldClass, Loading, Table, Td, Th, Tr } from '../components/ui';

// Una registrazione occupa circa 2 MB al minuto: serve a dire quante ore ci stanno ancora.
const RECORDING_BYTES_PER_HOUR = 2 * 1024 ** 2 * 60;
// Sotto questi valori di spazio libero la barra cambia colore e compare un avviso.
const DISK_WARNING_BYTES = 5 * 1024 ** 3;
const DISK_CRITICAL_BYTES = 1024 ** 3;
// Dopo "Installa ora" si chiede al server la versione ogni RESTART_POLL_MS, per al massimo un minuto.
const RESTART_POLL_MS = 2000;
const RESTART_POLLS = 30;
// Durante un caricamento sul database online lo stato si rilegge ogni CLOUD_POLL_MS.
const CLOUD_POLL_MS = 1000;
// Durante un controllo o un download lo stato degli aggiornamenti si rilegge ogni UPDATE_POLL_MS.
const UPDATE_POLL_MS = 500;

// Pagina Sistema: backup del database, spazio su disco, conservazione delle
// registrazioni, stato della telemetria e versione del programma.
export function SystemPage() {
  const { data, reload } = useLoad(() => Promise.all([api.system(), api.backups(), api.settings(), api.cloud()]), []);
  if (!data) return <Loading />;
  const [system, backups, settings, cloud] = data;

  return (
    <>
      <div className="mb-4 grid gap-4 lg:grid-cols-2">
        <BackupCard system={system} backups={backups} />
        <RemoteCard key={`${cloud.name}-${cloud.org}-${cloud.hasToken}`} status={cloud} onChanged={reload} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <DiskCard system={system} onChanged={reload} />
        <TelemetryCard system={system} />
        <RetentionCard
          key={`${settings.recordings.days}-${settings.recordings.keepRecords}`}
          retention={settings.recordings}
          onSaved={reload}
        />
        <VersionCard version={system.version} update={system.update} onChanged={reload} />
      </div>
      <ThemeCard />
    </>
  );
}

// Tema dell'app: i colori delle scuderie, scelti per questo browser.
function ThemeCard() {
  const [current, setCurrent] = useState(savedTheme);

  function choose(id: string) {
    applyTheme(id, true);
    setCurrent(id);
  }

  return (
    <Card className="mt-4">
      <h2 className="mb-1 font-bold">Tema</h2>
      <p className="mb-3 text-sm text-muted">
        I colori delle scuderie 2026. La scelta vale solo per questo browser: ogni dispositivo, TV compresa, ha la sua.
      </p>
      <div className="flex flex-wrap gap-2">
        {THEMES.map((t) => (
          <button
            key={t.id}
            type="button"
            aria-pressed={current === t.id}
            onClick={() => choose(t.id)}
            className={cx(
              buttonClass('ghost', 'sm'),
              'flex items-center gap-2',
              current === t.id && 'border-accent text-fg',
            )}
          >
            <span className="flex overflow-hidden rounded-full border border-line">
              <span className="size-3" style={{ background: t.colors[0] }} />
              <span className="size-3" style={{ background: t.colors[1] }} />
            </span>
            {t.label}
          </button>
        ))}
      </div>
    </Card>
  );
}

// Backup: copia da scaricare subito e backup automatici.
function BackupCard({ system, backups }: { system: SystemInfo; backups: BackupInfo[] }) {
  const { dir, keep } = system.backups;
  return (
    <Card className="mb-0 min-w-0">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-[1_1_280px]">
          <h2 className="mb-1 font-bold">Backup</h2>
          <p className="text-sm text-muted">
            Una copia completa del database (tornei, gare, piloti, statistiche e impostazioni) fatta adesso: si può
            scaricare anche mentre si gioca. Le registrazioni della telemetria non sono comprese: per conservarle copia
            la loro cartella.
          </p>
        </div>
        <a href={backupUrl} download className={buttonClass()}>Scarica backup</a>
      </div>

      <h3 className="mt-5 mb-1 text-xs font-bold tracking-wider text-muted uppercase">Backup automatici</h3>
      {keep > 0 ? (
        <p className="mb-2 text-sm text-muted">
          Il server ne fa uno al giorno in <Path>{dir}</Path>, tenendo gli ultimi {keep}.
        </p>
      ) : (
        <p className="mb-2 text-sm text-muted">Disattivati: il server è avviato con <code>BACKUP_KEEP=0</code>.</p>
      )}
      {backups.length > 0 && (
        <Table>
          <thead>
            <tr><Th>Data</Th><Th num>Dimensione</Th><Th /></tr>
          </thead>
          <tbody>
            {backups.map((b) => (
              <Tr key={b.name}>
                <Td>{formatDateTime(b.createdAt)}</Td>
                <Td num>{formatBytes(b.sizeBytes)}</Td>
                <Td className="text-right">
                  <a href={autoBackupUrl(b.name)} download className={buttonClass('ghost', 'sm')}>Scarica</a>
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      )}
      <p className="mt-3 text-sm text-muted">
        Per ripristinare un backup: ferma il server, sostituisci con il backup il file <Path>{system.database.path}</Path>{' '}
        (con lo stesso nome) ed elimina, se ci sono, i file che finiscono con <code>-wal</code> e <code>-shm</code> accanto.
      </p>
    </Card>
  );
}

// Remote: copia del database su Turso. Nome di questo PC e token, stato dell'ultimo
// caricamento e "Carica ora". Il server carica da solo all'avvio e ogni
// everyHours ore, solo se il database è cambiato. Il componente va montato con
// una key che cambia con la configurazione salvata, così il modulo riparte da lì.
function RemoteCard({ status, onChanged }: { status: CloudStatus; onChanged: () => Promise<void> }) {
  const { run, toast } = useToast();
  const confirm = useConfirm();
  const [name, setName] = useState(status.name);
  const [org, setOrg] = useState(status.org);
  const [token, setToken] = useState('');
  const [saving, setSaving] = useState(false);
  // Stato letto durante un caricamento, più recente di quello della pagina.
  const [polled, setPolled] = useState<CloudStatus | null>(null);
  const s = polled ?? status;
  const changed = name.trim() !== status.name || org.trim() !== status.org || token.trim() !== '';

  // Durante un controllo o un caricamento (anche quelli automatici del server)
  // si rilegge lo stato; alla fine si ricarica la pagina.
  const phase = s.phase;
  useEffect(() => {
    if (!phase) return;
    let stopped = false;
    const timer = window.setInterval(() => {
      void api.cloud().then(async (next) => {
        if (stopped) return;
        setPolled(next);
        if (next.phase !== '') return;
        stopped = true;
        if (phase === 'uploading') toast(next.error ? 'Caricamento non riuscito' : 'Database caricato su Turso');
        await onChanged();
        setPolled(null);
      }).catch(() => {}); // server non raggiungibile: si riprova al giro dopo
    }, CLOUD_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [phase, toast, onChanged]);

  function save(tokenValue: string | null) {
    setSaving(true);
    void run(async () => {
      const next = await api.saveCloudConfig({ name, org, token: tokenValue });
      toast(next.enabled ? 'Salvato: controllo subito se caricare il database' : 'Salvato');
      await onChanged();
    }).finally(() => setSaving(false));
  }

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    save(token.trim() === '' ? null : token);
  }

  async function removeToken() {
    const ok = await confirm({
      title: 'Rimuovere il token di Turso?',
      message: 'Il caricamento automatico si ferma. Le copie già caricate restano su Turso.',
      confirmLabel: 'Rimuovi token',
    });
    if (ok) save('');
  }

  function uploadNow() {
    void run(async () => setPolled(await api.uploadCloud()));
  }

  let state: ReactNode;
  if (!s.name) state = 'Inserisci il nome di questo PC per attivare il caricamento.';
  else if (!s.hasToken) state = 'Inserisci il token di Turso per attivare il caricamento.';
  else if (s.phase === 'checking') state = 'Controllo se il database è cambiato…';
  else if (s.phase === 'uploading') state = 'Carico il database su Turso…';
  else if (s.lastUpload) {
    state = (
      <>
        Ultimo caricamento: {formatDateTime(s.lastUpload.at)} ({formatBytes(s.lastUpload.sizeBytes)})
        <span className="block truncate text-xs text-muted" title={s.lastUpload.database}>{s.lastUpload.database}</span>
      </>
    );
  } else state = 'Non ancora caricato.';

  return (
    <Card className="mb-0 min-w-0">
      <h2 className="mb-1 font-bold">Remote</h2>
      <p className="mb-4 text-sm text-muted">
        All'avvio e ogni {s.everyHours} ore il server controlla se il database è cambiato e, se sì, ne carica una copia su
        Turso con il nome di questo PC. Ogni PC aggiorna solo la sua copia: quelle degli altri PC non vengono mai toccate.
        Le registrazioni della telemetria non vengono caricate.
      </p>
      <div className="flex flex-col gap-5">
        <form onSubmit={handleSubmit} className="flex flex-col gap-3 text-sm">
          <label className="flex flex-col gap-1">
            Nome di questo PC
            <input
              name="name"
              value={name}
              maxLength={24}
              placeholder="per esempio allenamento"
              onChange={(e) => setName(e.target.value)}
              className={fieldClass}
            />
            <span className="text-xs text-muted">Lettere senza accenti, numeri e trattini: gli spazi diventano trattini.</span>
          </label>
          <label className="flex flex-col gap-1">
            Token di Turso
            <input
              name="token"
              type="password"
              autoComplete="off"
              value={token}
              placeholder={s.hasToken ? 'Salvato: lascia vuoto per tenerlo' : 'Token della Platform API'}
              onChange={(e) => setToken(e.target.value)}
              className={fieldClass}
            />
            <span className="text-xs text-muted">
              Si crea dalla dashboard di Turso o con <code>turso auth api-tokens mint f1-scoreboard</code>. Resta in{' '}
              <code>cloud.json</code> accanto al database, non dentro il database.
            </span>
          </label>
          <label className="flex flex-col gap-1">
            Organizzazione <span className="text-xs text-muted">(facoltativa)</span>
            <input
              name="org"
              value={org}
              placeholder="vuota = quella del token"
              onChange={(e) => setOrg(e.target.value)}
              className={fieldClass}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button disabled={!changed || saving}>{saving ? 'Verifico…' : 'Salva'}</Button>
            {s.hasToken && (
              <Button type="button" variant="ghost" disabled={saving} onClick={() => void removeToken()}>
                Rimuovi token
              </Button>
            )}
          </div>
        </form>

        <div className="flex flex-col gap-3 text-sm">
          <p>{state}</p>
          {s.checkedAt && !s.phase && <p className="text-muted">Ultimo controllo: {formatDateTime(s.checkedAt)}</p>}
          {s.error && !s.phase && <p className="text-danger-text">Non riuscito: {s.error}</p>}
          <div>
            <Button variant="ghost" size="sm" disabled={!s.enabled || s.phase !== ''} onClick={uploadNow}>
              {s.phase ? 'Caricamento…' : 'Carica ora'}
            </Button>
          </div>
        </div>
      </div>
      {s.hasToken && <OtherPCs />}
    </Card>
  );
}

// Pagina d'attesa nella scheda appena aperta, finché la copia non è scaricata:
// la scheda è vuota (about:blank), senza gli stili dell'app, quindi i colori
// sono quelli del tema scritti qui.
function showWaiting(tab: Window, name: string) {
  const doc = tab.document;
  doc.title = `Scarico i dati di ${name}…`;
  const style = doc.createElement('style');
  style.textContent = `
    body { margin: 0; height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center;
      gap: 16px; background: #15151e; color: #f0f0f5; font: 16px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    .spinner { width: 32px; height: 32px; border: 3px solid #383848; border-top-color: #dc2626; border-radius: 50%;
      animation: spin 0.8s linear infinite; }
    p { margin: 0; color: #9a9aae; font-size: 14px; }
    @keyframes spin { to { transform: rotate(360deg); } }`;
  const spinner = doc.createElement('div');
  spinner.className = 'spinner';
  const title = doc.createElement('div');
  title.textContent = `Scarico da Turso i dati di ${name}…`;
  const hint = doc.createElement('p');
  hint.textContent = 'La pagina si apre da sola appena il download è finito.';
  doc.head.append(style);
  doc.body.replaceChildren(spinner, title, hint);
}

// Gli altri PC con una copia su Turso. "Apri" scarica la copia più recente, se
// quella già scaricata è vecchia o manca, e la apre in una nuova scheda in sola
// lettura. L'elenco si chiede a Turso solo all'apertura della pagina o con
// "Aggiorna", non a ogni modifica dei dati come le altre card.
function OtherPCs() {
  const { run } = useToast();
  const [list, setList] = useState<RemotePC[] | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setError('');
    api.remotes()
      .then(setList)
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, []);
  useEffect(load, [load]);

  function open(pc: RemotePC) {
    // La scheda si apre subito, durante il clic: aperta dopo il download il
    // browser la bloccherebbe come popup.
    const tab = window.open('about:blank', '_blank');
    const download = pc.copy?.database !== pc.database;
    if (tab && download) showWaiting(tab, pc.name);
    setOpening(pc.id);
    void run(async () => {
      try {
        if (download) await api.downloadRemote(pc.id);
      } catch (e) {
        tab?.close();
        throw e;
      }
      const url = `/remote/${pc.id}/`;
      if (tab) tab.location.href = url;
      else window.open(url, '_blank');
      load();
    }).finally(() => setOpening(null));
  }

  return (
    <div className="mt-5 border-t border-line pt-4">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h3 className="text-xs font-bold tracking-wider text-muted uppercase">Altri PC</h3>
        <Button variant="ghost" size="sm" disabled={loading} onClick={load}>{loading ? 'Aggiorno…' : 'Aggiorna'}</Button>
      </div>
      {error ? (
        <p className="text-sm text-danger-text">{error}</p>
      ) : !list ? (
        <p className="text-sm text-muted">Chiedo a Turso…</p>
      ) : list.length === 0 ? (
        <p className="text-sm text-muted">Nessun altro PC ha ancora caricato una copia.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line text-sm">
          {list.map((pc) => {
            const upToDate = pc.copy?.database === pc.database;
            return (
              <li key={pc.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
                <div className="min-w-0">
                  <span className="font-semibold">{pc.name}</span>
                  <span className="block text-xs text-muted">
                    Caricata {formatDateTime(pc.uploadedAt)}
                    {' · '}
                    {!pc.copy ? 'non ancora scaricata' : upToDate
                      ? `scaricata ${formatDateTime(pc.copy.downloadedAt)}`
                      : 'su Turso c\'è una copia più recente'}
                  </span>
                </div>
                <Button size="sm" disabled={opening !== null} onClick={() => open(pc)}>
                  {opening === pc.id ? (upToDate ? 'Apro…' : 'Scarico…') : 'Apri'}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <p className="mt-2 text-xs text-muted">
        La copia si apre in una nuova scheda in sola lettura: il database di questo PC non viene toccato. Le
        registrazioni dell'altro PC non sono comprese.
      </p>
    </div>
  );
}

// Spazio sul disco della cartella dei dati: una barra con lo spazio usato,
// che cambia colore quando lo spazio libero scarseggia, e cosa occupa il segnapunti.
function DiskCard({ system, onChanged }: { system: SystemInfo; onChanged: () => Promise<void> }) {
  const { disk, database, recordings, backups } = system;
  const { unfinished } = recordings;
  const { run, toast } = useToast();
  const confirm = useConfirm();
  const parts: [string, string, number][] = [
    ['Database', database.path, database.sizeBytes],
    [recordings.files === 1 ? '1 registrazione' : `${recordings.files} registrazioni`, recordings.dir, recordings.sizeBytes],
    [backups.count === 1 ? '1 backup automatico' : `${backups.count} backup automatici`, backups.dir, backups.sizeBytes],
  ];

  // Elimina subito le sessioni non terminate, che il server eliminerebbe comunque dopo 48 ore.
  async function handleFreeSpace() {
    const ok = await confirm({
      title: 'Eliminare le sessioni non terminate?',
      message: (unfinished.count === 1
        ? 'La sessione non terminata verrà eliminata subito insieme al suo file'
        : `Le ${unfinished.count} sessioni non terminate verranno eliminate subito insieme ai loro file`) +
        ` (${formatBytes(unfinished.sizeBytes)}), invece che dopo 48 ore. ` +
        'Sono quelle finite senza classifica finale e non assegnate a un torneo.',
      confirmLabel: 'Libera spazio',
    });
    if (!ok) return;
    run(async () => {
      const res = await api.deleteUnfinished();
      const n = res.deletedSessions;
      toast(n === 0 ? 'Nessuna sessione da eliminare'
        : `${n === 1 ? 'Eliminata una sessione non terminata' : `Eliminate ${n} sessioni non terminate`} (${formatBytes(res.freedBytes)})`);
      await onChanged();
    });
  }

  return (
    <Card className="mb-0">
      <h2 className="mb-3 font-bold">Spazio su disco</h2>
      {disk ? <DiskMeter free={disk.freeBytes} total={disk.totalBytes} /> : (
        <p className="text-sm text-muted">Lo spazio libero non si può leggere su questo sistema operativo.</p>
      )}
      <dl className="mt-4 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 text-sm">
        {parts.map(([label, path, size]) => (
          <Fragment key={path}>
            <dt className="min-w-0">
              {label}
              <span className="block truncate text-xs text-muted" title={path}>{path}</span>
            </dt>
            <dd className="text-right tabular-nums">{formatBytes(size)}</dd>
          </Fragment>
        ))}
      </dl>
      {unfinished.count > 0 && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4 text-sm">
          <p className="min-w-0 flex-[1_1_240px] text-muted">
            {unfinished.count === 1 ? '1 sessione non terminata' : `${unfinished.count} sessioni non terminate`} (
            {formatBytes(unfinished.sizeBytes)}): il server le elimina da solo dopo 48 ore.
          </p>
          <Button variant="ghost" size="sm" onClick={handleFreeSpace}>Libera spazio</Button>
        </div>
      )}
    </Card>
  );
}

// Colori della barra per gravità: il riempimento dice lo stato, la traccia è una
// tinta più scura dello stesso colore, così lo stato si legge su tutta la barra.
const METER_LEVELS = {
  ok: { fill: '#3987e5', track: '#0d366b' },
  warning: { fill: '#fab219', track: '#3b2a00' },
  critical: { fill: '#d03b3b', track: '#450a0a' },
};

function DiskMeter({ free, total }: { free: number; total: number }) {
  const used = Math.max(0, total - free);
  const percent = total ? (used / total) * 100 : 0;
  const level = free < DISK_CRITICAL_BYTES ? 'critical' : free < DISK_WARNING_BYTES ? 'warning' : 'ok';
  const colors = METER_LEVELS[level];
  const hours = Math.floor(free / RECORDING_BYTES_PER_HOUR);

  return (
    <>
      <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-4 text-sm">
        <span>
          <span className="text-lg font-bold">{formatBytes(free)}</span> liberi su {formatBytes(total)}
        </span>
        <span className="text-muted">{Math.round(percent)}% usato</span>
      </div>
      <div
        className="h-2 overflow-hidden rounded"
        style={{ background: colors.track }}
        title={`Usati ${formatBytes(used)} su ${formatBytes(total)}`}
      >
        <div className="h-full rounded" style={{ width: `${percent}%`, background: colors.fill }} />
      </div>
      <p className="mt-1.5 text-sm text-muted">
        Ci stanno ancora circa {hours === 1 ? "un'ora" : `${hours.toLocaleString('it-IT')} ore`} di registrazioni.
      </p>
      {level !== 'ok' && (
        <p className="mt-2 flex items-start gap-2 text-sm">
          <span aria-hidden style={{ color: colors.fill }}>⚠</span>
          <span>
            <span className="font-semibold">{level === 'critical' ? 'Spazio quasi finito.' : 'Spazio in esaurimento.'}</span>{' '}
            Elimina le registrazioni che non servono o scegli dopo quanti giorni eliminarle, qui sotto.
          </span>
        </p>
      )}
    </>
  );
}

function TelemetryCard({ system }: { system: SystemInfo }) {
  const live = useLive();
  const t = live?.telemetry;
  const problem = telemetryProblem(t);
  let reception: ReactNode = 'In avvio…';
  if (!live) reception = <span className="text-danger-text">Server non raggiungibile</span>;
  else if (problem) reception = <span className="text-danger-text">{problem.short}</span>;
  else if (t?.port) reception = `In ascolto sulla porta UDP ${t.port}`;
  // Indirizzo dell'overlay da usare in OBS, con l'IP del server (OBS può girare su un altro PC).
  const host = t?.addresses.length ? `${t.addresses[0]}${location.port ? `:${location.port}` : ''}` : location.host;
  const overlay = `http://${host}/#/overlay`;

  const rows: { label: string; value: ReactNode }[] = [
    { label: 'Ricezione', value: reception },
    { label: 'IP da impostare nel gioco', value: t?.addresses.length ? t.addresses.join(', ') : '–' },
    {
      label: 'Sessione',
      value: live && isLive(live)
        ? <a href={href('live')} className="underline hover:text-fg">{sessionSummary(live)}</a>
        : 'Nessuna sessione in corso',
    },
    {
      label: 'Registrazione',
      value: system.recordings.enabled
        ? 'Ogni sessione viene registrata'
        : <>Disattivata (<code>TELEMETRY_RECORD=false</code>)</>,
    },
    {
      label: 'Overlay per OBS',
      value: (
        <>
          <code className="break-all select-all">{overlay}</code>
          <span className="block text-xs text-muted">Sorgente "Browser" in OBS, 1920×1080: vedi il README.</span>
        </>
      ),
    },
  ];

  return (
    <Card className="mb-0">
      <h2 className="mb-3 font-bold">Telemetria</h2>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2 text-sm">
        {rows.map(({ label, value }) => (
          <Fragment key={label}>
            <dt className="text-muted">{label}</dt>
            <dd>{value}</dd>
          </Fragment>
        ))}
      </dl>
      {problem && <p className="mt-3 rounded-md border border-danger/60 bg-danger/10 px-3 py-2 text-sm">{problem.long}</p>}
    </Card>
  );
}

// Dopo quanti giorni eliminare i file delle registrazioni. Le nuove impostazioni
// valgono subito: se possono eliminare dei file, prima si chiede conferma.
// Il componente va montato con una key che cambia con le impostazioni salvate
// (anche da un altro PC), così il modulo riparte dai nuovi valori.
function RetentionCard({ retention, onSaved }: { retention: Retention; onSaved: () => Promise<void> }) {
  const { run, toast } = useToast();
  const confirm = useConfirm();
  const [days, setDays] = useState(String(retention.days));
  const [keepRecords, setKeepRecords] = useState(retention.keepRecords);
  const changed = Number(days) !== retention.days || keepRecords !== retention.keepRecords;

  // Togliere la spunta dei record non deve succedere per sbaglio: si chiede di scrivere una parola.
  async function handleKeepRecords(checked: boolean) {
    if (!checked) {
      const ok = await confirm({
        title: 'Eliminare anche le registrazioni dei record?',
        message: 'Le registrazioni dei giri record verranno eliminate come le altre e non si potranno più rivedere. ' +
          'I tempi dei record restano.',
        confirmLabel: 'Togli la spunta',
        typeToConfirm: 'ELIMINA',
      });
      if (!ok) return;
    }
    setKeepRecords(checked);
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const next: Retention = { days: Number(days), keepRecords };
    const stricter = next.days > 0 &&
      (retention.days === 0 || next.days < retention.days || (retention.keepRecords && !next.keepRecords));
    if (stricter) {
      const ok = await confirm({
        title: 'Eliminare le registrazioni vecchie?',
        message: `I file delle registrazioni finite da più di ${next.days === 1 ? 'un giorno' : `${next.days} giorni`}` +
          `${next.keepRecords ? ', tranne quelle dei record,' : ', comprese quelle dei record,'} verranno eliminati subito, e poi ogni ora. ` +
          'Sessioni, risultati, statistiche e tempi dei record restano.',
        confirmLabel: 'Salva ed elimina',
      });
      if (!ok) return;
    }
    run(async () => {
      const saved = await api.saveSettings({ recordings: next });
      const n = saved.deletedFiles;
      toast(n === 0 ? 'Impostazioni salvate'
        : `${n === 1 ? 'Eliminato il file di una registrazione' : `Eliminati i file di ${n} registrazioni`} (${formatBytes(saved.freedBytes)})`);
      await onSaved();
    });
  }

  return (
    <Card className="mb-0">
      <h2 className="mb-1 font-bold">Conservazione delle registrazioni</h2>
      <p className="mb-3 text-sm text-muted">
        Una registrazione occupa circa 2 MB al minuto. Dopo i giorni scelti il server ne elimina il file: sessione,
        risultati, statistiche e record restano, ma non si può più rivedere né scaricare.
      </p>
      <form onSubmit={handleSubmit} className="flex flex-col gap-3">
        <label className="flex flex-wrap items-center gap-2 text-sm">
          Elimina i file dopo
          <input
            type="number"
            name="days"
            min={0}
            max={3650}
            step={1}
            required
            value={days}
            onChange={(e) => setDays(e.target.value)}
            className={cx(fieldClass, 'w-24')}
          />
          giorni <span className="text-muted">(0 = mai)</span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            name="keepRecords"
            checked={keepRecords}
            onChange={(e) => handleKeepRecords(e.target.checked)}
            className="mt-0.5 size-4 accent-accent"
          />
          <span>
            Tieni sempre le registrazioni dei record{' '}
            <span className="text-muted">(il giro più veloce di ogni circuito, in gara e in qualifica)</span>
          </span>
        </label>
        <div>
          <Button disabled={!changed}>Salva</Button>
        </div>
      </form>
    </Card>
  );
}

function VersionCard({ version: v, update, onChanged }: {
  version: SystemInfo['version'];
  update: UpdateStatus;
  onChanged: () => Promise<void>;
}) {
  const built = v.time ? new Date(v.time).toLocaleString('it-IT', { dateStyle: 'medium', timeStyle: 'short' }) : '';
  return (
    <Card className="mb-0">
      <h2 className="mb-3 font-bold">Versione</h2>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2 text-sm">
        <dt className="text-muted">Versione</dt>
        <dd>{v.number || <span className="text-muted">build di sviluppo</span>}</dd>
        {built && (
          <>
            <dt className="text-muted">Data della build</dt>
            <dd>{built}</dd>
          </>
        )}
      </dl>
      {update.current && <UpdateSection update={update} onChanged={onChanged} />}
    </Card>
  );
}

// Aggiornamenti: il server controlla da solo le release su GitHub e scarica le
// versioni nuove; da qui si può controllare subito (e scaricare dopo una
// conferma), seguire il download e installare con un riavvio.
function UpdateSection({ update, onChanged }: { update: UpdateStatus; onChanged: () => Promise<void> }) {
  const { run, toast } = useToast();
  const confirm = useConfirm();
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  // Stato letto durante un'operazione, più recente di quello della pagina.
  const [polled, setPolled] = useState<UpdateStatus | null>(null);
  const u = polled ?? update;
  const busy = checking || installing || u.phase !== '';

  // Durante un controllo o un download (anche quelli automatici del server) si
  // rilegge lo stato ogni UPDATE_POLL_MS; alla fine si ricarica la pagina.
  const phase = u.phase;
  useEffect(() => {
    if (!phase) return;
    let stopped = false;
    const timer = window.setInterval(() => {
      void api.updateStatus().then(async (next) => {
        if (stopped) return;
        if (next.phase !== '') {
          setPolled(next);
          return;
        }
        stopped = true;
        if (phase === 'downloading') {
          toast(next.error ? 'Download non riuscito' : `Versione ${next.staged} scaricata`);
        }
        setPolled(next);
        await onChanged();
        setPolled(null);
      }).catch(() => {}); // server non raggiungibile: si riprova al giro dopo
    }, UPDATE_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [phase, toast, onChanged]);

  function check() {
    setChecking(true);
    void run(async () => {
      const next = await api.checkUpdate();
      setPolled(next);
      if (next.phase !== '') return; // c'era già un'operazione in corso: la si segue
      if (next.error) toast('Controllo non riuscito');
      else if (next.available) await download(next);
      else toast(next.staged ? `La versione ${next.staged} è già scaricata` : 'Nessuna versione nuova');
      await onChanged();
      setPolled(null);
    }).finally(() => setChecking(false));
  }

  // Chiede conferma e comincia il download: risponde subito, l'avanzamento
  // arriva rileggendo lo stato.
  async function download(s: UpdateStatus) {
    const ok = await confirm({
      title: `Scaricare la versione ${s.available}?`,
      message: (
        <>
          {s.size > 0 && <>Il file è di {formatBytes(s.size)}. </>}
          Il download continua anche se chiudi la pagina. La versione si installa allo spegnimento del server, alle{' '}
          {s.installHour}:00 se nessuno sta giocando, oppure subito con "Installa ora".
        </>
      ),
      confirmLabel: 'Scarica',
    });
    if (!ok) return;
    await run(async () => setPolled(await api.downloadUpdate()));
  }

  async function install() {
    const ok = await confirm({
      title: `Installare la versione ${u.staged}?`,
      message: 'Il server si riavvia: per qualche secondo le pagine aperte non si aggiornano, poi si ricollegano da sole.',
      confirmLabel: 'Installa e riavvia',
    });
    if (!ok) return;
    setInstalling(true);
    void run(async () => {
      await api.installUpdate();
      toast('Riavvio in corso…');
      // Si aspetta che risponda il server nuovo, poi si ricarica la pagina per
      // prendere anche il frontend nuovo.
      for (let i = 0; i < RESTART_POLLS; i++) {
        await new Promise((resolve) => setTimeout(resolve, RESTART_POLL_MS));
        const info = await api.system().catch(() => null);
        if (info && info.version.number === u.staged) {
          window.location.reload();
          return;
        }
      }
      throw new Error('Il server non ha ancora risposto con la versione nuova: controlla la sua console');
    }).finally(() => setInstalling(false));
  }

  return (
    <>
      <h3 className="mt-5 mb-2 text-xs font-bold tracking-wider text-muted uppercase">Aggiornamenti</h3>
      {u.enabled ? (
        <>
          {u.phase === 'checking' ? (
            <p className="mb-2 text-sm">Cerco nuove versioni…</p>
          ) : u.phase === 'downloading' ? (
            <DownloadProgress update={u} />
          ) : u.available ? (
            <p className="mb-2 rounded-md border border-danger/60 bg-danger/10 px-3 py-2 text-sm">
              È disponibile la versione {u.available}
              {u.size > 0 && <> ({formatBytes(u.size)})</>}, non ancora scaricata.
            </p>
          ) : u.staged ? (
            <p className="mb-2 rounded-md border border-danger/60 bg-danger/10 px-3 py-2 text-sm">
              La versione {u.staged} è scaricata: verrà installata allo spegnimento del server, oppure con un
              riavvio alle {u.installHour}:00 se nessuno sta giocando.
            </p>
          ) : (
            u.latest && u.latest === u.current && <p className="mb-2 text-sm">Il programma è aggiornato.</p>
          )}
          {u.error && !u.phase && <p className="mb-2 text-sm text-danger-text">Non riuscito: {u.error}</p>}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted">
              {u.checkedAt ? `Ultimo controllo: ${formatDateTime(u.checkedAt)}` : 'Non ancora controllato'}
            </p>
            <div className="flex gap-2">
              <Button variant="ghost" size="sm" disabled={busy} onClick={check}>
                {checking || u.phase === 'checking' ? 'Controllo…' : 'Controlla ora'}
              </Button>
              {u.available && !u.phase && (
                <Button size="sm" disabled={busy} onClick={() => void download(u)}>Scarica</Button>
              )}
              {u.staged && !u.phase && (
                <Button size="sm" disabled={busy} onClick={() => void install()}>
                  {installing ? 'Riavvio…' : 'Installa ora'}
                </Button>
              )}
            </div>
          </div>
        </>
      ) : (
        <p className="text-sm text-muted">Disattivati: il server è avviato con <code>UPDATE=false</code>.</p>
      )}
    </>
  );
}

// Avanzamento del download di una versione nuova. Se la dimensione non si sa
// la barra resta vuota e si mostrano solo i byte scaricati.
function DownloadProgress({ update: u }: { update: UpdateStatus }) {
  const percent = u.size ? Math.min(100, (u.downloaded / u.size) * 100) : 0;
  const colors = METER_LEVELS.ok;
  return (
    <div className="mb-3">
      <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-4 text-sm">
        <span>Scarico la versione {u.available}…</span>
        <span className="text-muted">
          {formatBytes(u.downloaded)}
          {u.size > 0 && <> di {formatBytes(u.size)} · {Math.floor(percent)}%</>}
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded" style={{ background: colors.track }}>
        <div className="h-full rounded transition-[width]" style={{ width: `${percent}%`, background: colors.fill }} />
      </div>
    </div>
  );
}

// Percorso di un file o di una cartella del server, che può essere lungo.
function Path({ children }: { children: ReactNode }) {
  return <code className="break-all text-fg">{children}</code>;
}
