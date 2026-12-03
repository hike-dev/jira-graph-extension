// The extension's own log: View → Output → "Jira Graph" (level set with "Developer: Set Log Level…").
// Local only; nothing is sent anywhere. Never log tokens, headers, request bodies, JQL or issue content.

export interface Log {
  trace(message: string): void;
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string | Error): void;
}

const silent: Log = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

/** Set once at activation; stays silent in unit tests and the demo bundle. */
export let log: Log = silent;

export function setLog(l: Log) {
  log = l;
}
