/** Sous-ensemble du logger Homebridge, pour que la couche API se teste sans lui. */
export interface Log {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug(message: string): void;
}

export function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  // fetch() ne dit que « fetch failed » : la vraie raison est dans `cause`.
  const cause = err.cause instanceof Error ? ` (${err.cause.message || err.cause.name})` : '';
  return `${err.message}${cause}`;
}
