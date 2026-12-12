import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type KeyLike } from "jose";
import { createAuthenticator, type AuthConfig, type Authenticator } from "@cdl/shared";

/**
 * A fake "Auth0" for tests: real RS256 keys, real JWT signing and real
 * verification through the production authenticator - only the key source
 * is local instead of Auth0's JWKS endpoint.
 */
export const ISSUER = "https://test-tenant.auth0.local/";
export const AUDIENCE = "https://cdl-api";
export const ROLES_CLAIM = "https://cdl.app/roles";
export const EMAIL_CLAIM = "https://cdl.app/email";

export interface TestIdP {
  authenticator: Authenticator;
  config: AuthConfig;
  token(opts?: {
    sub?: string;
    roles?: string[];
    email?: string;
    audience?: string;
    issuer?: string;
    expiresIn?: string;
    scope?: string;
    m2m?: boolean;
  }): Promise<string>;
  bearer(...args: Parameters<TestIdP["token"]>): Promise<string>;
}

export async function createTestIdP(): Promise<TestIdP> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
  const config: AuthConfig = {
    issuer: ISSUER,
    audience: AUDIENCE,
    rolesClaim: ROLES_CLAIM,
    emailClaim: EMAIL_CLAIM,
    keys: createLocalJWKSet({ keys: [jwk] }),
  };
  const token: TestIdP["token"] = async (o = {}) => sign(privateKey, o);
  return {
    authenticator: createAuthenticator(config),
    config,
    token,
    bearer: async (o) => `Bearer ${await token(o)}`,
  };
}

async function sign(key: KeyLike, o: Parameters<TestIdP["token"]>[0] = {}) {
  const claims: Record<string, unknown> = {};
  if (o.m2m) {
    claims.gty = "client-credentials";
    claims.scope = o.scope ?? "inventory:write";
    claims.permissions = (o.scope ?? "inventory:write").split(" ");
  } else {
    claims[ROLES_CLAIM] = o.roles ?? ["student"];
    claims[EMAIL_CLAIM] = o.email ?? `${o.sub ?? "auth0|student-1"}@example.ac.uk`.replace("auth0|", "");
    if (o.scope) claims.scope = o.scope;
  }
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setSubject(o.m2m ? "loans-service@clients" : (o.sub ?? "auth0|student-1"))
    .setIssuer(o.issuer ?? ISSUER)
    .setAudience(o.audience ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(o.expiresIn ?? "10m")
    .sign(key);
}
