export const RECORDING_STATES = {
  INACTIVE: 'INACTIVE',
  STARTING: 'STARTING',
  RECORDING: 'RECORDING',
  PAUSED: 'PAUSED',
};

export const DB_CONFIG = {
  NAME: 'AudioRecordingDB',
  VERSION: 1,
  CHUNK_STORE: 'chunks',
};

export const RECORDING_CONFIG = {
  TIMESLICE_MS: 5000,
  MIME_TYPE: 'audio/webm;codecs=opus',
};
