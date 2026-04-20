export const RECORDING_STATES = {
  INACTIVE: 'INACTIVE',
  STARTING: 'STARTING',
  RECORDING: 'RECORDING',
  PAUSED: 'PAUSED',
};

export const DB_CONFIG = {
  NAME: 'AudioRecordingDB',
  VERSION: 5,
  CHUNK_STORE: 'chunks',
  METADATA_STORE: 'metadata',
};

export const RECORDING_CONFIG = {
  TIMESLICE_MS: 5000,
  MIME_TYPE: 'audio/webm;codecs=opus',
};

export const HISTORY_CONFIG = {
  STORAGE_KEY: 'atr_history',
  MAX_ITEMS: 10,
};
