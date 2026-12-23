/** Plus de jeton valable : il faut que l'utilisateur se reconnecte chez Daikin. */
export class AuthRequiredError extends Error {}

/** Quota atteint. `until` est l'heure (ms epoch) à partir de laquelle on peut réessayer. */
export class RateLimitedError extends Error {
  constructor(readonly until: number) {
    super(`quota Daikin atteint, reprise à ${new Date(until).toLocaleString('fr-FR')}`);
  }
}

/** Réponse HTTP en erreur. */
export class ApiError extends Error {
  constructor(readonly status: number, body: string) {
    super(`HTTP ${status}${body ? ` : ${body.slice(0, 300)}` : ''}`);
  }

  /** 4xx = la commande est refusée, la renvoyer ne changera rien. */
  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 408;
  }
}
