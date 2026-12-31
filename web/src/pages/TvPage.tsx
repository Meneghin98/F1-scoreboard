import { useEffect, useRef, useState } from 'react';
import { DriverBadges } from '../components/DriverBadges';
import { LiveDot } from '../components/LiveBadge';
import { NextPair } from '../components/NextPair';
import { PositionsGained } from '../components/PositionsGained';
import { TrackMapCard } from '../components/TrackMapCard';
import { TvAlerts } from '../components/TvAlerts';
import { TvPlayersCard } from '../components/TvPlayersCard';
import { TvSummary } from '../components/TvSummary';
import { Card, ColorDot, cx, rankClass } from '../components/ui';
import { formatClock, formatLapTime } from '../lib/format';
import { controllerLabel, isLive, isLoading, SAFETY_CAR, teamColor, TYRE_CLASS } from '../lib/live';
import { href } from '../lib/route';
import type { LiveDriver, LiveSession, LiveSnapshot } from '../lib/types';
import { useGapTrend } from '../lib/useGapTrend';
import { useLive } from '../lib/useLive';
import { usePositionAnimation } from '../lib/usePositionAnimation';
import { driverGap, equalizePlayers, fastestLap, fastestSectors, TrackRecordInfo, WaitingCard } from './LivePage';

// Modalità TV: la sessione in corso a schermo intero, con caratteri grandi da
// leggere dal divano. Niente header né menu; il mouse fa comparire i comandi.
export function TvPage() {
  const live = useLive();
  const [fullscreen, setFullscreen] = useState(!!document.fullscreenElement);
  useEffect(() => {
    const onChange = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  const summary = useLastFinished(live);
  const nextPair = live?.lineup?.stage === 'saved' || !isLive(live);

  return (
    <div className="group flex h-screen flex-col gap-4 overflow-hidden p-5">
      {/* Comandi visibili solo passando con il mouse: in TV non devono distrarre. */}
      <div className="fixed top-3 right-3 z-10 flex gap-2 opacity-0 transition-opacity group-hover:opacity-100">
        {!fullscreen && (
          <button
            type="button"
            className="rounded-md border border-line bg-surface px-3 py-1.5 text-sm hover:text-fg"
            onClick={() => void document.documentElement.requestFullscreen()}
          >
            Schermo intero
          </button>
        )}
        <a href={href('live')} className="rounded-md border border-line bg-surface px-3 py-1.5 text-sm text-muted hover:text-fg">
          Esci
        </a>
      </div>

      {!live ? (
        <p className="m-auto text-2xl text-muted">Connessione al server in corso…</p>
      ) : summary && (!isLive(live) || isLoading(live.session) || live.finished) ? (
        // Sessione finita: il riepilogo resta finché non ne parte un'altra, anche
        // mentre il gioco è nei menù o carica la successiva.
        <div className="m-auto flex w-full max-w-6xl flex-col gap-4">
          {isLive(live) && isLoading(live.session) && (
            <p className="flex items-center justify-center gap-3 text-2xl font-bold"><LiveDot active /> Sessione in caricamento…</p>
          )}
          {nextPair && <NextPair rotation={live.rotation} large className="mb-0" />}
          <TvSummary session={summary.session} drivers={summary.drivers} className="mb-0" />
        </div>
      ) : !isLive(live) ? (
        <div className="m-auto w-full max-w-3xl">
          <NextPair rotation={live.rotation} large />
          <WaitingCard telemetry={live.telemetry} />
        </div>
      ) : isLoading(live.session) ? (
        <div className="m-auto flex flex-col items-center">
          <p className="flex items-center gap-3 text-3xl font-bold"><LiveDot active /> Sessione in caricamento…</p>
          <NextPair rotation={live.rotation} large className="mt-6 mb-0" />
        </div>
      ) : (
        <>
          <TvHeader live={live} session={live.session} />
          <div className="grid min-h-0 flex-1 grid-cols-[minmax(30rem,2fr)_3fr] gap-4">
            <TvStandings session={live.session} drivers={live.drivers} />
            <div className="relative flex min-h-0 flex-col gap-4">
              {/* Sopra la mappa, per non coprire la classifica. */}
              <TvAlerts live={live} className="absolute top-[30%] left-1/2 z-10 max-w-[90%] -translate-x-1/2" />
              <TrackMapCard
                className="mb-0 min-h-0 flex-1"
                uid={live.session.uid}
                mapPoints={live.session.mapPoints}
                drivers={live.drivers}
                marshalZones={live.session.marshalZones}
                sectors={live.session.sectors}
              />
              <TvPlayersCard
                session={live.session}
                drivers={live.drivers}
                // Come nella pagina Live: gli stessi dati per tutti i giocatori.
                players={equalizePlayers(live.players)}
                fastestSectors={fastestSectors(live.drivers)}
                className="mb-0 flex-none"
              />
            </div>
          </div>
        </>
      )}
    </div>
  );
}

// L'ultima sessione finita vista dalla pagina, con la classifica finale; null
// quando ne è in corso un'altra. Vive solo nella pagina: ricaricandola si perde.
function useLastFinished(live: LiveSnapshot | null): { session: LiveSession; drivers: LiveDriver[] } | null {
  const [last, setLast] = useState<{ session: LiveSession; drivers: LiveDriver[] } | null>(null);
  useEffect(() => {
    if (!isLive(live) || isLoading(live.session)) return;
    if (live.finished && live.drivers.length) setLast({ session: live.session, drivers: live.drivers });
    else if (!live.finished) setLast(null);
  }, [live]);
  return last;
}

function TvHeader({ live, session: s }: { live: LiveSnapshot; session: LiveSession }) {
  let progress = '';
  if (live.finished) progress = 'Finita';
  else if (s.isRace && s.totalLaps > 0) progress = `Giro ${Math.max(s.currentLap, 1)}/${s.totalLaps}`;
  else if (s.timeLeft > 0) progress = formatClock(s.timeLeft);
  const yellow = s.marshalZones.some((z) => z.flag === 3);

  return (
    <div className="flex items-center justify-between gap-6 rounded-lg border border-line bg-surface px-6 py-3">
      <div className="flex items-center gap-4">
        <LiveDot active={live.status === 'live'} />
        <div>
          <div className="text-3xl font-extrabold">{s.track}</div>
          <div className="text-lg text-muted">{s.type}</div>
        </div>
        {/* Record del circuito per il tipo di sessione: in gara quello in gara, altrimenti in qualifica. */}
        <TrackRecordInfo session={s} drivers={live.drivers} className="ml-4 border-l border-line pl-6 text-xl" />
      </div>
      <div className="flex items-center gap-4">
        {s.safetyCar > 0 && !live.finished && (
          <span className="rounded-md bg-sprint-bg px-4 py-1.5 text-2xl font-extrabold text-sprint">{SAFETY_CAR[s.safetyCar]}</span>
        )}
        {yellow && !live.finished && (
          <span className="rounded-md bg-sprint-bg px-4 py-1.5 text-2xl font-extrabold text-sprint">Bandiera gialla</span>
        )}
        {progress && <span className="text-5xl font-black tabular-nums">{progress}</span>}
      </div>
    </div>
  );
}

// Altezza minima di una riga della classifica, in em del suo testo: sotto si nascondono piloti.
const MIN_ROW_EM = 1.5;

// Se la classifica non ci sta tutta si tengono i giocatori, il primo e chi è
// più vicino ai giocatori (a pari distanza chi sta davanti).
function visibleDrivers(drivers: LiveDriver[], capacity: number): LiveDriver[] {
  if (drivers.length <= capacity) return drivers;
  const players = drivers.filter((d) => d.controller > 0).map((d) => d.position);
  const priority = (d: LiveDriver) => {
    if (d.controller > 0) return -2;
    if (d.position === 1) return -1;
    return players.length ? Math.min(...players.map((p) => Math.abs(p - d.position))) : d.position;
  };
  const kept = new Set(
    [...drivers]
      .sort((a, b) => priority(a) - priority(b) || a.position - b.position)
      .slice(0, Math.max(capacity, players.length))
      .map((d) => d.carIndex),
  );
  return drivers.filter((d) => kept.has(d.carIndex));
}

// Dimensione del testo delle righe, anche nell'intestazione: le colonne si allineano.
const ROW_TEXT = 'text-[clamp(0.9rem,2.1vh,1.6rem)]';

// Classifica a caratteri grandi: posizione, pilota, distacchi dall'auto davanti
// e dal primo (con la tendenza dell'ultimo giro) e gomme.
function TvStandings({ session, drivers }: { session: LiveSession; drivers: LiveDriver[] }) {
  const fastest = fastestLap(drivers);
  const trend = useGapTrend(session.uid, session.isRace, drivers);
  const byPosition = new Map(drivers.map((d) => [d.position, d]));
  // Quante righe ci stanno: l'altezza della scheda dipende dalla pagina, non dalle righe.
  const ref = useRef<HTMLDivElement>(null);
  const [capacity, setCapacity] = useState(Number.POSITIVE_INFINITY);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      const row = el.firstElementChild;
      if (!row) return;
      const style = getComputedStyle(el);
      const height = el.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom);
      const rowHeight = Number.parseFloat(getComputedStyle(row).fontSize) * MIN_ROW_EM;
      setCapacity(Math.max(1, Math.floor(height / rowHeight)));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const shown = visibleDrivers(drivers, capacity);
  usePositionAnimation(ref, shown);

  return (
    <Card className="mb-0 flex min-h-0 flex-1 flex-col p-2">
      <div className={cx('flex items-end gap-3 px-3 pb-1 text-muted', ROW_TEXT)}>
        <span className="flex-1" />
        <span className={GAP_COLUMN}><span className="text-[0.55em] uppercase">Davanti</span></span>
        <span className={TREND_COLUMN} />
        <span className={GAP_COLUMN}><span className="text-[0.55em] uppercase">Dal primo</span></span>
        <span className="w-[1.4em] text-[0.7em]" />
      </div>
      <div ref={ref} className="flex min-h-0 flex-1 flex-col">
      {shown.map((d, i) => {
        const [toLeader, toAhead] = driverGap(session, d, byPosition.get(d.position - 1), fastest);
        // Accanto al primo: il giro in gara, il miglior tempo in prova e qualifica.
        const leaderInfo = session.isRace ? `Giro ${d.lap}` : formatLapTime(d.bestLapMs);
        const delta = trend.get(d.carIndex);
        return (
          <div
            key={d.carIndex}
            data-car={d.carIndex}
            className={cx(
              'flex min-h-0 flex-1 items-center gap-3 rounded-md px-3',
              ROW_TEXT,
              d.controller > 0 && 'bg-surface-2',
              // Piloti nascosti tra questa riga e la precedente.
              i > 0 && d.position !== shown[i - 1].position + 1 && 'rounded-t-none border-t border-dashed border-line',
            )}
          >
            <span className={cx(rankClass(d.position), 'w-[2.2em] text-right')}>{d.position}</span>
            {/* Posizioni guadagnate o perse dalla partenza, come nella pagina Live. */}
            {session.isRace && (
              <span className="-ml-1 w-[2.2em] shrink-0 text-[0.65em]"><PositionsGained driver={d} /></span>
            )}
            <span className="h-[1.1em] w-1.5 shrink-0 rounded-full" style={{ background: teamColor(d.team) }} />
            <span className={cx('flex min-w-0 flex-1 items-center gap-2', d.controller > 0 && 'font-bold')}>
              {/* Con un giocatore scelto anche il pilota del gioco, che si accorcia per primo. */}
              <span className="min-w-0 truncate">{d.playerName || d.name}</span>
              {d.playerName && d.name && (
                <span className="min-w-0 shrink-[10] truncate text-[0.75em] font-normal text-muted">{d.name}</span>
              )}
              {d.controller > 0 && (
                <span className="inline-flex shrink-0 items-center gap-1 text-[0.7em] font-bold text-danger-text">
                  <ColorDot color={d.playerColor} />
                  {controllerLabel(d.controller)}
                </span>
              )}
              <DriverBadges driver={d} fastestLap={!!d.bestLapMs && d.bestLapMs === fastest} />
              {d.penaltiesSec > 0 && <span className="shrink-0 text-[0.7em] font-bold text-danger-text">+{d.penaltiesSec}s</span>}
            </span>
            <span className={cx(GAP_COLUMN, 'tabular-nums text-muted')}>{toAhead}</span>
            <span className={cx(TREND_COLUMN, 'tabular-nums font-bold', delta && (delta < 0 ? 'text-green-400' : 'text-danger-text'))}>
              {/* La freccia segue il distacco: in giù se si avvicina, in su se perde terreno. */}
              {delta ? `${delta < 0 ? '▼' : '▲'}${(Math.abs(delta) / 1000).toFixed(1)}` : ''}
            </span>
            <span className={cx(GAP_COLUMN, 'tabular-nums', d.position === 1 ? 'font-bold' : 'text-muted')}>
              {d.position === 1 ? leaderInfo : toLeader}
            </span>
            {/* Senza gomma nota resta lo spazio, per non spostare le colonne. */}
            <span
              className={cx(
                'inline-flex size-[1.4em] shrink-0 items-center justify-center rounded-full text-[0.7em] font-extrabold',
                d.tyre && cx('border-2', TYRE_CLASS[d.tyre]),
              )}
            >
              {d.tyre}
            </span>
          </div>
        );
      })}
      </div>
    </Card>
  );
}

// Colonne dei distacchi, larghe abbastanza per "+1:23.456".
const GAP_COLUMN = 'w-[5.2em] shrink-0 text-right';
const TREND_COLUMN = 'w-[3.6em] shrink-0 text-[0.6em]';
