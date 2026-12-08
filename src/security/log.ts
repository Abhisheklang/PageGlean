// Structured security and request logging. One JSON object per line on
// stdout, with a fixed set of fields per event. Values pass through
// JSON.stringify, so a hostile hostname or message cannot break out of
// its field and forge extra log lines. Request bodies, query strings,
// credentials and fetched content are never logged.

export type LogLevel = 'info' | 'warn' | 'error';

export type LogFields = Record<string, string | number | boolean | undefined>;

export function logEvent(level: LogLevel, event: string, fields: LogFields = {}): void {
  const line = { ts: new Date().toISOString(), level, event, ...fields };
  process.stdout.write(`${JSON.stringify(line)}\n`);
}
