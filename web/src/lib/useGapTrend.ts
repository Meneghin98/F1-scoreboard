import { useRef } from 'react';
import type { LiveDriver } from './types';

// Variazioni sotto questa soglia non contano: il distacco è stabile.
const STEADY_MS = 100;

interface Sample {
  lap: number;
  ahead: number; // auto davanti quando è stato preso il distacco
  gapMs: number;
  deltaMs: number; // variazione rispetto al giro prima, 0 se non nota
}

// Di quanto è cambiato nell'ultimo giro il distacco di ogni pilota dall'auto
// davanti, per carIndex: negativo se si avvicina, positivo se perde terreno.
// Il distacco si prende quando il pilota inizia un giro nuovo; se cambia l'auto
// davanti il confronto riparte da zero. Solo in gara, dove il distacco è in pista.
export function useGapTrend(uid: string, isRace: boolean, drivers: LiveDriver[]): Map<number, number> {
  const state = useRef({ uid: '', samples: new Map<number, Sample>() });
  if (state.current.uid !== uid) state.current = { uid, samples: new Map() };
  const { samples } = state.current;
  const trend = new Map<number, number>();
  if (!isRace) return trend;

  const byPosition = [...drivers].sort((a, b) => a.position - b.position);
  byPosition.forEach((d, i) => {
    const ahead = byPosition[i - 1]?.carIndex ?? -1;
    const prev = samples.get(d.carIndex);
    let sample = prev;
    // Il campione si aggiorna una volta per giro: rieseguire il render non cambia nulla.
    if (!prev || prev.lap !== d.lap) {
      const comparable = prev && prev.ahead === ahead && prev.gapMs > 0 && d.gapAheadMs > 0 && d.lap === prev.lap + 1;
      sample = { lap: d.lap, ahead, gapMs: d.gapAheadMs, deltaMs: comparable ? d.gapAheadMs - prev.gapMs : 0 };
    } else if (prev.ahead !== ahead) {
      // Sorpasso a metà giro: il distacco di prima non vale più.
      sample = { ...prev, ahead, gapMs: 0, deltaMs: 0 };
    }
    if (!sample) return;
    samples.set(d.carIndex, sample);
    if (Math.abs(sample.deltaMs) >= STEADY_MS) trend.set(d.carIndex, sample.deltaMs);
  });
  return trend;
}
