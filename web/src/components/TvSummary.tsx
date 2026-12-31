import type { ReactNode } from 'react';
import { formatGap, formatLapTime } from '../lib/format';
import { controllerLabel, teamColor } from '../lib/live';
import type { LiveDriver, LiveSession } from '../lib/types';
import { fastestLap, TrackRecordInfo } from '../pages/LivePage';
import { PositionsGained } from './PositionsGained';
import { Card, ColorDot, cx, rankClass } from './ui';

// Riepilogo della sessione appena finita, da guardare tra un caricamento e
// l'altro: podio, giro più veloce, chi ha guadagnato più posizioni, record del
// circuito e come è andata ai giocatori.
export function TvSummary({ session: s, drivers, className }: { session: LiveSession; drivers: LiveDriver[]; className?: string }) {
  const ranked = [...drivers].sort((a, b) => a.position - b.position);
  const leader = ranked[0];
  const fastest = fastestLap(drivers);
  const fastestDriver = drivers.find((d) => fastest && d.bestLapMs === fastest);
  const climber = s.isRace ? mostGained(drivers) : undefined;
  const players = ranked.filter((d) => d.controller > 0);
  // Nel podio e tra i giocatori: in gara il distacco dal vincitore, altrimenti il miglior giro.
  const result = (d: LiveDriver) => {
    if (d.status !== 'Arrivato' && d.status !== 'In pista') return d.status;
    if (!s.isRace) return d.position === 1 ? formatLapTime(d.bestLapMs) : d.bestLapMs ? formatGap(d.bestLapMs - fastest) : '–';
    if (d.position === 1) return 'Vincitore';
    const laps = leader ? leader.lap - d.lap : 0;
    return laps > 0 ? `+${laps} ${laps === 1 ? 'giro' : 'giri'}` : formatGap(d.gapToLeaderMs);
  };

  return (
    <Card className={cx('flex flex-col gap-6 p-8', className)}>
      <div className="flex items-baseline justify-between gap-6">
        <h1 className="text-4xl font-extrabold">{s.track} <span className="text-muted">· {s.type}</span></h1>
        <span className="text-xl font-bold tracking-wider text-muted uppercase">Risultati</span>
      </div>

      <div className="grid grid-cols-3 items-end gap-4">
        {/* Il primo al centro e più in alto, come sul podio vero. */}
        {[ranked[1], ranked[0], ranked[2]].map(
          (d) => d && <PodiumStep key={d.carIndex} driver={d} result={result(d)} />,
        )}
      </div>

      <div className="grid grid-cols-3 gap-4">
        <Fact label="Giro più veloce">
          {fastestDriver ? (
            <>
              <span className="font-bold text-purple-400 tabular-nums">{formatLapTime(fastest)}</span> <Name driver={fastestDriver} />
            </>
          ) : '–'}
        </Fact>
        {climber ? (
          <Fact label="Più posizioni guadagnate">
            <Name driver={climber} /> <span className="font-bold text-green-400">▲{climber.gridPosition - climber.position}</span>
            <span className="text-base text-muted"> (dal {climber.gridPosition}° al {climber.position}°)</span>
          </Fact>
        ) : <div />}
        <Fact label="Record del circuito">
          <TrackRecordInfo session={s} drivers={drivers} className="text-xl" />
        </Fact>
      </div>

      {players.length > 0 && (
        <div className={cx('grid gap-4', players.length === 2 && 'grid-cols-2')}>
          {players.map((d) => (
            <div key={d.carIndex} className="flex items-center gap-4 rounded-lg bg-surface-2 px-5 py-3 text-2xl">
              <span className={cx(rankClass(d.position), 'text-4xl font-extrabold tabular-nums')}>{d.position}°</span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-center gap-2 font-bold">
                  <ColorDot color={d.playerColor} className="size-3.5 shrink-0" />
                  <span className="truncate">{d.playerName || controllerLabel(d.controller)}</span>
                  {s.isRace && <PositionsGained driver={d} className="text-lg" />}
                </span>
                <span className="truncate text-base text-muted">
                  {controllerLabel(d.controller)} · {d.name}
                  {d.penaltiesSec > 0 && <span className="font-bold text-danger-text"> · +{d.penaltiesSec}s di penalità</span>}
                </span>
              </span>
              <span className="flex flex-col items-end tabular-nums">
                <span>{result(d)}</span>
                <span className="text-base text-muted">miglior giro {formatLapTime(d.bestLapMs)}</span>
              </span>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

function PodiumStep({ driver: d, result }: { driver: LiveDriver; result: string }) {
  const first = d.position === 1;
  return (
    <div
      className={cx('flex flex-col items-center gap-1 rounded-lg border-t-4 bg-surface-2 px-4 text-center', first ? 'py-8' : 'py-5')}
      style={{ borderTopColor: teamColor(d.team) }}
    >
      <span className={cx(rankClass(d.position), 'font-black tabular-nums', first ? 'text-6xl' : 'text-5xl')}>{d.position}°</span>
      <span className={cx('flex max-w-full items-center gap-2 font-bold', first ? 'text-4xl' : 'text-3xl')}>
        {d.playerColor && <ColorDot color={d.playerColor} className="size-4 shrink-0" />}
        <span className="truncate">{d.playerName || d.name}</span>
      </span>
      <span className="text-lg text-muted">{d.playerName ? `${controllerLabel(d.controller)} · ${d.name}` : d.team}</span>
      <span className="text-2xl tabular-nums">{result}</span>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 rounded-lg bg-surface-2 px-5 py-4">
      <span className="text-sm font-bold tracking-wider text-muted uppercase">{label}</span>
      <span className="text-xl">{children}</span>
    </div>
  );
}

function Name({ driver: d }: { driver: LiveDriver }) {
  return (
    <span className={cx('inline-flex items-center gap-1.5', d.controller > 0 && 'font-bold')}>
      {d.playerColor && <ColorDot color={d.playerColor} />}
      {d.playerName || d.name}
    </span>
  );
}

// Chi ha guadagnato più posizioni dalla griglia, a pari merito chi è arrivato più avanti.
function mostGained(drivers: LiveDriver[]): LiveDriver | undefined {
  const gained = (d: LiveDriver) => (d.gridPosition ? d.gridPosition - d.position : 0);
  const best = [...drivers].sort((a, b) => gained(b) - gained(a) || a.position - b.position)[0];
  return best && gained(best) > 0 ? best : undefined;
}
