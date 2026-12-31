import { formatLapTime } from '../lib/format';
import { controllerLabel } from '../lib/live';
import type { LiveDriver, LiveSession, PlayerCar } from '../lib/types';
import { duelVerdict, who } from './DuelCard';
import { damageList, severityClass } from './PlayerCarCard';
import { Card, ColorDot, cx } from './ui';

// Giocatori nella modalità TV, uno per colonna: posizione, settori dell'ultimo giro
// colorati sul confronto con tutta la sessione, miglior giro e danni. Con due
// giocatori in mezzo c'è chi è davanti e di quanto, come nel duello della pagina Live.
export function TvPlayersCard({ session, drivers, players, fastestSectors, className }: {
  session: LiveSession;
  drivers: LiveDriver[];
  players: PlayerCar[];
  fastestSectors: number[]; // migliori settori della sessione, di tutti i piloti
  className?: string;
}) {
  const sides = players
    .map((car) => ({ car, driver: drivers.find((d) => d.carIndex === car.carIndex) }))
    .filter((p): p is { car: PlayerCar; driver: LiveDriver } => !!p.driver);
  if (!sides.length) return null;
  const duel = sides.length === 2 ? duelVerdict(session, sides[0].driver, sides[1].driver) : undefined;

  return (
    <Card className={cx('flex flex-col gap-3', className)}>
      {duel && (
        <p className="text-center text-xl">
          <span className="font-bold" style={{ color: duel.leader.playerColor || undefined }}>{who(duel.leader)}</span>{' '}
          <span className="tabular-nums">{duel.verdict}</span>
        </p>
      )}
      <div className={cx('grid gap-6', sides.length === 2 && 'grid-cols-2')}>
        {sides.map(({ car, driver }) => (
          <PlayerColumn key={car.carIndex} car={car} driver={driver} fastestSectors={fastestSectors} />
        ))}
      </div>
    </Card>
  );
}

function PlayerColumn({ car, driver: d, fastestSectors }: { car: PlayerCar; driver: LiveDriver; fastestSectors: number[] }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex items-baseline gap-3">
        {/* "1°" e non "P1": P1 e P2 indicano già i controller. */}
        <span className="text-4xl font-extrabold tabular-nums">{d.position}°</span>
        <span className="flex min-w-0 items-center gap-2 text-2xl font-bold">
          <ColorDot color={d.playerColor} className="size-3.5 shrink-0" />
          <span className="truncate">{who(d)}</span>
        </span>
        <span className="ml-auto shrink-0 text-muted">{controllerLabel(d.controller)} · {d.name}</span>
      </div>
      <LastLap driver={d} fastestSectors={fastestSectors} />
      <Damage car={car} />
    </div>
  );
}

// Classe del settore: viola il più veloce della sessione tra tutti i piloti,
// verde il migliore personale, giallo gli altri.
function sectorClass(ms: number, best: number, fastest: number): string {
  if (!ms) return 'bg-surface-2 text-muted';
  if (ms <= fastest) return 'bg-purple-600 text-white';
  if (ms <= best) return 'bg-green-600 text-white';
  return 'bg-yellow-500 text-black';
}

function LastLap({ driver: d, fastestSectors }: { driver: LiveDriver; fastestSectors: number[] }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="grid grid-cols-3 gap-1.5">
        {[0, 1, 2].map((s) => {
          const ms = d.lastSectors[s] ?? 0;
          return (
            <div
              key={s}
              className={cx('rounded-md px-2 py-1 text-center text-lg font-bold tabular-nums', sectorClass(ms, d.bestSectors[s], fastestSectors[s]))}
            >
              <span className="mr-1.5 text-xs font-semibold opacity-75">S{s + 1}</span>
              {ms ? (ms / 1000).toFixed(3) : '–'}
            </div>
          );
        })}
      </div>
      <div className="flex justify-between text-lg tabular-nums">
        <span><span className="text-sm text-muted">Ultimo giro</span> {formatLapTime(d.lastLapMs)}</span>
        <span><span className="text-sm text-muted">Miglior giro</span> <span className="font-bold">{formatLapTime(d.bestLapMs)}</span></span>
      </div>
    </div>
  );
}

// Danni delle parti: sempre tutte, così l'altezza del riquadro non cambia.
function Damage({ car }: { car: PlayerCar }) {
  // Come nella pagina Live: se il gioco li nasconde al giocatore 2, si nascondono anche all'1.
  if (car.restricted) {
    return (
      <p className="text-muted">
        {car.controller === 1 ? 'Danni nascosti come per P2.' : 'Danni non inviati dal gioco per questa auto.'}
      </p>
    );
  }
  const d = car.damage;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="grid grid-cols-4 gap-x-4 gap-y-0.5">
        {damageList(car).map(([part, pct]) => (
          <div key={part} className="flex justify-between gap-2">
            <span className="truncate text-sm text-muted">{part}</span>
            <span className={cx('font-bold tabular-nums', pct ? severityClass(pct, 20, 50) : 'text-muted')}>{pct}%</span>
          </div>
        ))}
      </div>
      {(d.drsFault || d.ersFault) && (
        <p className="text-sm font-bold text-danger-text">
          {[d.drsFault && 'Guasto DRS', d.ersFault && 'Guasto ERS'].filter(Boolean).join(' · ')}
        </p>
      )}
    </div>
  );
}
