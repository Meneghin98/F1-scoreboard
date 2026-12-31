import type {
  BackupInfo, CloudConfigInput, CloudStatus, LineupTournament, RemoteCopy, RemotePC, Player, PlayerProfile, Race, RaceType, RaceWithResults, ResultInput, ScoringRules, SessionRaceInput,
  SessionPlayer, SessionRecord, Settings, SettingsSaved, StandingsResponse, StatsResponse, SystemInfo, Tournament,
  ReplayFrame, ReplayInfo, RotationState, Track, TrackMap, TrackRecords, TrackSetup, UnfinishedDeleted, UpdateStatus,
} from './types';

// Nella scheda che consulta la copia di un altro PC (/remote/<id>/) le API sono
// quelle della copia, in sola lettura: vedi internal/api/remote.go.
export const remoteId = /^\/remote\/([0-9a-f]{6})\//.exec(location.pathname)?.[1] ?? null;
export const apiBase = remoteId ? `/remote/${remoteId}/api` : '/api';

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(`${apiBase}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Errore ${res.status}`);
  return data as T;
}

// Eliminando una gara o un torneo le sue registrazioni passano in "Nessun torneo".
interface Deleted {
  movedRecordings: number;
}

export interface RaceInput {
  track: string;
  type: RaceType;
  date: string;
}

export const api = {
  tracks: () => request<Track[]>('/tracks'),
  allTrackRecords: () => request<Record<number, TrackRecords>>('/tracks/records'), // solo i circuiti con record
  trackRecords: (trackId: number) => request<TrackRecords>(`/tracks/${trackId}/records`),
  trackSetups: () => request<Record<number, TrackSetup>>('/tracks/setups'), // solo i circuiti con un assetto
  trackMaps: () => request<Record<number, TrackMap>>('/tracks/maps'), // piante salvate, per id del circuito
  setExcludedTracks: (tracks: number[]) => request<Track[]>('/tracks/excluded', 'PUT', { tracks }),

  tournaments: () => request<Tournament[]>('/tournaments'),
  createTournament: (name: string, start: boolean, rotation: boolean, rules: ScoringRules) =>
    request<Tournament>('/tournaments', 'POST', { name, start, rotation, ...rules }),
  updateTournament: (id: number, name: string, rotation: boolean, rules: ScoringRules) =>
    request<Tournament>(`/tournaments/${id}`, 'PUT', { name, rotation, ...rules }),
  deleteTournament: (id: number) => request<Deleted>(`/tournaments/${id}`, 'DELETE'),
  startTournament: (id: number) => request<Tournament>(`/tournaments/${id}/start`, 'POST'),
  endTournament: (id: number) => request<Tournament>(`/tournaments/${id}/end`, 'POST'),

  players: () => request<Player[]>('/players'),
  createPlayer: (name: string, team: string) => request<Player>('/players', 'POST', { name, team }),
  updatePlayer: (id: number, name: string, team: string, color: string) =>
    request<Player>(`/players/${id}`, 'PUT', { name, team, color }),
  deletePlayer: (id: number) => request<void>(`/players/${id}`, 'DELETE'),

  // Turnazione dei controller: piloti presenti e prossime coppie del torneo in corso.
  rotation: () => request<RotationState>('/rotation'),
  setPresent: (players: number[]) => request<RotationState>('/rotation/present', 'PUT', { players }),
  drawRotation: () => request<RotationState>('/rotation/draw', 'POST'),
  generatePlan: (races: number) => request<RotationState>('/rotation/plan', 'POST', { races }),
  clearPlan: () => request<RotationState>('/rotation/plan', 'DELETE'),

  races: (tournamentId: number) => request<RaceWithResults[]>(`/tournaments/${tournamentId}/races`),
  createRace: (tournamentId: number, race: RaceInput) => request<Race>(`/tournaments/${tournamentId}/races`, 'POST', race),
  updateRace: (id: number, race: RaceInput) => request<Race>(`/races/${id}`, 'PUT', race),
  deleteRace: (id: number) => request<Deleted>(`/races/${id}`, 'DELETE'),
  saveResults: (raceId: number, results: ResultInput[]) =>
    request<void>(`/races/${raceId}/results`, 'PUT', { results }),
  resyncRace: (raceId: number) => request<void>(`/races/${raceId}/resync`, 'POST'),

  standings: (tournamentId: number) => request<StandingsResponse>(`/tournaments/${tournamentId}/standings`),
  // Statistiche di tutti i tornei o, con tournamentId, di uno solo.
  stats: (tournamentId?: number) =>
    request<StatsResponse>(tournamentId ? `/stats?tournament=${tournamentId}` : '/stats'),
  playerStats: (id: number) => request<PlayerProfile>(`/players/${id}/stats`),

  liveTrack: () => request<TrackMap>('/live/track'),
  // Risponde con il torneo in cui è salvata la sessione, null se non lo è ancora.
  setLineup: (sessionId: number, players: { carIndex: number; playerId: number | null }[], confirm: boolean) =>
    request<{ tournament: LineupTournament | null }>('/live/lineup', 'PUT', { sessionId, players, confirm }),

  sessions: () => request<SessionRecord[]>('/telemetry/sessions'),
  deleteSession: (id: number) => request<void>(`/telemetry/sessions/${id}`, 'DELETE'),
  deleteUnfinished: () => request<UnfinishedDeleted>('/telemetry/sessions/unfinished', 'DELETE'),
  sessionPlayers: (id: number) => request<SessionPlayer[]>(`/telemetry/sessions/${id}/players`),
  setSessionPlayers: (id: number, players: { carIndex: number; playerId: number | null }[]) =>
    request<void>(`/telemetry/sessions/${id}/players`, 'PUT', { players }),
  setSessionRace: (id: number, race: SessionRaceInput) =>
    request<void>(`/telemetry/sessions/${id}/race`, 'PUT', race),

  replay: (sessionId: number) => request<ReplayInfo>(`/telemetry/sessions/${sessionId}/replay`),
  replayFrame: (sessionId: number, ms: number) =>
    request<ReplayFrame>(`/telemetry/sessions/${sessionId}/replay/frame?t=${Math.round(ms)}`),
  replayTrack: (sessionId: number) => request<TrackMap>(`/telemetry/sessions/${sessionId}/replay/track`),

  system: () => request<SystemInfo>('/system'),
  updateStatus: () => request<UpdateStatus>('/update'),
  checkUpdate: () => request<UpdateStatus>('/update/check', 'POST'),
  downloadUpdate: () => request<UpdateStatus>('/update/download', 'POST'),
  installUpdate: () => request<void>('/update/install', 'POST'),
  backups: () => request<BackupInfo[]>('/backups'),
  cloud: () => request<CloudStatus>('/cloud'),
  saveCloudConfig: (config: CloudConfigInput) => request<CloudStatus>('/cloud/config', 'PUT', config),
  uploadCloud: () => request<CloudStatus>('/cloud/upload', 'POST'),
  remotes: () => request<RemotePC[]>('/cloud/remotes'), // altri PC con una copia su Turso
  downloadRemote: (id: string) => request<RemoteCopy>(`/cloud/remotes/${id}/download`, 'POST'),
  source: () => request<RemoteCopy>('/source'), // solo nella scheda di una copia: da dove viene
  settings: () => request<Settings>('/settings'),
  saveSettings: (settings: Settings) => request<SettingsSaved>('/settings', 'PUT', settings),
};

// Indirizzo per scaricare il file di una registrazione.
export const sessionDownloadUrl = (id: number) => `${apiBase}/telemetry/sessions/${id}/download`;

// Indirizzi per scaricare un backup del database fatto al momento, o uno di quelli automatici.
export const backupUrl = '/api/backup';
export const autoBackupUrl = (name: string) => `/api/backups/${encodeURIComponent(name)}`;
