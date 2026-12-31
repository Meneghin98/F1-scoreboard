import { useEffect, useRef, useState } from 'react';
import type { LiveDriver, LiveSnapshot, RaceEvent } from '../lib/types';
import { EVENT_KIND, EventText } from './RaceControlCard';
import { cx } from './ui';

// Quanto resta a schermo ogni avviso e quanti ne possono aspettare in coda:
// se ne arrivano di più si tengono gli ultimi.
const ALERT_MS = 4000;
const MAX_QUEUE = 4;
// Il gioco segnala più volte lo stesso contatto: per la stessa coppia di auto
// un avviso nuovo solo dopo questi secondi (tempo della sessione).
const COLLISION_GAP_S = 15;

interface Alert {
  key: string;
  label: string;
  className: string;
  event?: RaceEvent; // il messaggio della direzione gara, se l'avviso viene da lì
  text?: string;
}

// Avvisi grandi della modalità TV, uno alla volta per qualche secondo: sorpasso
// tra giocatori, giro più veloce, penalità e contatti dei giocatori, ultimo giro e
// bandiera a scacchi. Si mostrano solo i fatti nuovi, non quelli di prima
// dell'apertura della pagina.
export function TvAlerts({ live, className }: { live: LiveSnapshot; className?: string }) {
  const seen = useRef<{ uid: string; lastId: number; lap: number } | null>(null);
  const collisions = useRef(new Map<string, number>()); // coppia di auto → ultimo avviso, secondi
  const [queue, setQueue] = useState<Alert[]>([]);
  const { session, events, drivers, finished } = live;

  useEffect(() => {
    if (!session) return;
    const prev = seen.current;
    seen.current = { uid: session.uid, lastId: events.at(-1)?.id ?? 0, lap: session.currentLap };
    if (!prev) return; // pagina appena aperta: quello che c'è è già successo
    // A ogni sessione i messaggi ripartono da 1.
    const same = prev.uid === session.uid;
    if (!same) collisions.current.clear();
    const fresh = events
      .filter((e) => e.id > (same ? prev.lastId : 0))
      .filter((e) => e.kind !== 'collision' || !repeatedCollision(collisions.current, e))
      .map((e) => eventAlert(e, drivers))
      .filter((a) => !!a);
    if (same && session.isRace && !finished && session.totalLaps > 1
      && prev.lap < session.totalLaps && session.currentLap === session.totalLaps) {
      fresh.push({ key: `${session.uid}-ultimo`, label: 'Gara', className: 'text-fg', text: 'Ultimo giro' });
    }
    if (fresh.length) setQueue((q) => [...q, ...fresh].slice(-MAX_QUEUE));
  }, [session, events, drivers, finished]);

  const current = queue[0];
  useEffect(() => {
    if (!current) return;
    const timer = setTimeout(() => setQueue((q) => q.slice(1)), ALERT_MS);
    return () => clearTimeout(timer);
  }, [current]);

  if (!current) return null;
  return (
    <div
      key={current.key}
      className={cx(
        'pointer-events-none flex flex-col items-center gap-1 rounded-xl border-2 border-line bg-surface/95 px-10 py-5 text-center shadow-2xl',
        className,
      )}
    >
      <span className={cx('text-xl font-extrabold tracking-wider uppercase', current.className)}>{current.label}</span>
      <span className="text-4xl font-black">
        {current.event ? <EventText event={current.event} drivers={drivers} /> : current.text}
      </span>
    </div>
  );
}

// Vero se la stessa coppia di auto ha avuto un avviso di contatto da poco; altrimenti
// segna questo contatto come l'ultimo della coppia.
function repeatedCollision(last: Map<string, number>, e: RaceEvent): boolean {
  const pair = [...e.cars].sort((a, b) => a - b).join('-');
  const previous = last.get(pair);
  if (previous !== undefined && e.time - previous < COLLISION_GAP_S) return true;
  last.set(pair, e.time);
  return false;
}

// Penalità di un giocatore che non diventano avvisi: gli avvertimenti (sono tanti)
// e le penalità scontate. I testi sono quelli di internal/live/events.go.
const SKIPPED_PENALTIES = [': avvertimento', ' ha scontato '];

function eventAlert(e: RaceEvent, drivers: LiveDriver[]): Alert | undefined {
  const isPlayer = (car: number) => drivers.some((d) => d.carIndex === car && d.controller > 0);
  const kind = EVENT_KIND[e.kind];
  const alert = { key: `${e.id}-${e.time}`, label: kind?.label ?? e.kind, className: kind?.className ?? '', event: e };
  switch (e.kind) {
    case 'overtake':
      return e.cars.length === 2 && e.cars.every(isPlayer) ? alert : undefined;
    case 'fastestLap':
      return alert;
    case 'penalty':
      return isPlayer(e.cars[0]) && !SKIPPED_PENALTIES.some((t) => e.text.includes(t)) ? alert : undefined;
    case 'collision':
      return e.cars.some(isPlayer) ? alert : undefined;
    case 'flag':
      return e.text === 'Bandiera a scacchi' ? alert : undefined;
  }
  return undefined;
}
