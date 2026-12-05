import { useSyncExternalStore } from 'react';
import type { LiveSnapshot } from './types';
import { apiBase } from './api';

// Stato della telemetria in tempo reale (Server-Sent Events). La connessione è
// una sola per tutta la pagina, condivisa da tutti i componenti che usano
// useLive: si apre col primo e si chiude quando non ne resta nessuno.

// Secondi di storico di acceleratore e freno tenuti per il grafico.
export const PEDAL_WINDOW_MS = 20_000;

// Un campione di acceleratore e freno (0..1) del controller indicato all'istante t (ms, Date.now()).
export interface PedalSample {
  t: number;
  controller: number;
  throttle: number;
  brake: number;
}

let snapshot: LiveSnapshot | null = null;
let pedals: PedalSample[] = [];
let source: EventSource | null = null;
const listeners = new Set<() => void>();

function update(next: LiveSnapshot | null) {
  // Lo storico riparte da zero quando cambia la sessione o si perde la connessione.
  if (!next?.players.length || next.session?.uid !== snapshot?.session?.uid) pedals = [];
  if (next?.players.length) {
    const now = Date.now();
    pedals = [
      ...pedals.filter((p) => p.t >= now - PEDAL_WINDOW_MS),
      ...next.players.map((car) => ({ t: now, controller: car.controller, throttle: car.throttle, brake: car.brake })),
    ];
  }
  snapshot = next;
  for (const l of listeners) l();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!source) {
    source = new EventSource(`${apiBase}/live/stream`);
    source.onmessage = (e) => update(JSON.parse(e.data));
    // EventSource si riconnette da solo quando il server torna disponibile.
    source.onerror = () => update(null);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      source?.close();
      source = null;
      snapshot = null;
      pedals = [];
    }
  };
}

// Restituisce null finché non arriva il primo aggiornamento o se il server non è raggiungibile.
export function useLive(): LiveSnapshot | null {
  return useSyncExternalStore(subscribe, () => snapshot);
}

// Versione dei dati salvati sul server: cambia a ogni modifica (anche quando
// una gara viene salvata dalla telemetria). undefined finché non è nota.
// Usa la stessa connessione di useLive, ma il componente si aggiorna solo
// quando cambia la versione, non a ogni stato live.
export function useDataVersion(): number | undefined {
  return useSyncExternalStore(subscribe, () => snapshot?.dataVersion);
}

// Acceleratore e freno dei giocatori negli ultimi PEDAL_WINDOW_MS, dal più vecchio.
export function usePedalHistory(): PedalSample[] {
  return useSyncExternalStore(subscribe, () => pedals);
}
