import { href } from '../lib/route';
import type { Player, SessionPlayer } from '../lib/types';
import { cx, dnfClass, fieldSmClass, rankClass, Table, Td, Th, Tr } from './ui';

// Giocatori di una registrazione, con il pilota del segnapunti che guidava
// ciascuna auto: si cambia dal menu. Usata dalle pagine Registrazioni e Gare.
export function SessionPlayersTable({ sessionPlayers, players, hasResults, onChange }: {
  sessionPlayers: SessionPlayer[];
  players: Player[]; // piloti del segnapunti
  hasResults: boolean; // la registrazione ha la classifica finale: si mostra la posizione
  onChange: (carIndex: number, playerId: number | null) => void;
}) {
  return (
    <>
      <Table>
        <thead>
          <tr>
            {hasResults && <Th>Pos</Th>}
            <Th>Nel gioco</Th>
            <Th className="text-right">Pilota</Th>
          </tr>
        </thead>
        <tbody>
          {sessionPlayers.map((p) => (
            <Tr key={p.carIndex}>
              {hasResults && <Td className={p.dnf ? dnfClass : rankClass(p.position)}>{positionLabel(p)}</Td>}
              <Td>
                {p.name} <span className="text-sm text-muted">{p.team} #{p.raceNumber}</span>
              </Td>
              <Td className="text-right">
                <select
                  aria-label={`Pilota di ${p.name}`}
                  className={cx(fieldSmClass, 'min-w-40', !p.playerId && 'text-muted')}
                  value={p.playerId ?? ''}
                  onChange={(e) => onChange(p.carIndex, e.target.value ? Number(e.target.value) : null)}
                >
                  <option value="">Nessun pilota</option>
                  {players.map((pl) => <option key={pl.id} value={pl.id}>{pl.name}</option>)}
                </select>
              </Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      {!players.length && (
        <p className="mt-2 text-sm text-muted">
          Per associare i giocatori <a href={href('players')} className="underline hover:text-fg">aggiungi i piloti</a>.
        </p>
      )}
    </>
  );
}

function positionLabel(p: SessionPlayer): string {
  if (p.dnf) return 'DNF';
  return p.position ? String(p.position) : '–';
}

// Messaggio dopo aver cambiato il pilota di una registrazione che dà i risultati di una gara.
export function playerChangedMessage(manualResults: boolean): string {
  return manualResults
    ? 'I risultati della gara sono stati modificati a mano e non cambiano: ripristinali dalla pagina Gare'
    : 'Risultati della gara e classifica aggiornati';
}
