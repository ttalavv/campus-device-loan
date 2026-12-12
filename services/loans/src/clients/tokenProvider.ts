/**
 * OAuth2 client-credentials token provider (Auth0 machine-to-machine).
 * The Loans service authenticates to the Catalogue service's internal
 * endpoints with its own identity and the `inventory:write` permission,
 * so a student can never call those endpoints directly.
 * Tokens are cached until shortly before expiry.
 */
export interface TokenProvider {
  getToken(): Promise<string>;
}

export interface ClientCredentialsConfig {
  domain: string;
  clientId: string;
  clientSecret: string;
  audience: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class ClientCredentialsTokenProvider implements TokenProvider {
  private cached: { token: string; expiresAt: number } | null = null;
  private inflight: Promise<string> | null = null;

  constructor(private readonly cfg: ClientCredentialsConfig) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env) {
    const { AUTH0_DOMAIN, AUTH0_M2M_CLIENT_ID, AUTH0_M2M_CLIENT_SECRET, AUTH0_AUDIENCE } = env;
    if (!AUTH0_DOMAIN || !AUTH0_M2M_CLIENT_ID || !AUTH0_M2M_CLIENT_SECRET || !AUTH0_AUDIENCE) {
      throw new Error("AUTH0_DOMAIN, AUTH0_M2M_CLIENT_ID, AUTH0_M2M_CLIENT_SECRET and AUTH0_AUDIENCE must be configured");
    }
    return new ClientCredentialsTokenProvider({
      domain: AUTH0_DOMAIN,
      clientId: AUTH0_M2M_CLIENT_ID,
      clientSecret: AUTH0_M2M_CLIENT_SECRET,
      audience: AUTH0_AUDIENCE,
    });
  }

  async getToken(): Promise<string> {
    const now = (this.cfg.now ?? Date.now)();
    if (this.cached && this.cached.expiresAt - 60_000 > now) return this.cached.token;
    // de-duplicate concurrent refreshes
    this.inflight ??= this.fetchToken().finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async fetchToken(): Promise<string> {
    const domain = this.cfg.domain.replace(/^https?:\/\//, "").replace(/\/$/, "");
    const res = await (this.cfg.fetchImpl ?? fetch)(`https://${domain}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: this.cfg.clientId,
        client_secret: this.cfg.clientSecret,
        audience: this.cfg.audience,
      }),
    });
    if (!res.ok) throw new Error(`Auth0 token request failed (${res.status})`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    this.cached = { token: body.access_token, expiresAt: (this.cfg.now ?? Date.now)() + body.expires_in * 1000 };
    return body.access_token;
  }
}
