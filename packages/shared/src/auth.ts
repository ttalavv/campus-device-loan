import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import { forbidden, unauthorized } from "./errors.js";

/**
 * JWT (OAuth2 / OIDC access token) validation against Auth0.
 *
 * - Signature is checked against Auth0's JWKS (keys cached by jose).
 * - Issuer and audience are enforced, so tokens for other APIs are rejected.
 * - Roles come from a namespaced custom claim added by an Auth0 Action.
 * - Machine-to-machine (client credentials) tokens carry scopes/permissions instead of roles.
 */
export type Role = "student" | "staff";

export interface Principal {
  subject: string;
  roles: Role[];
  permissions: string[];
  email?: string;
  name?: string;
  isMachine: boolean;
}

export interface AuthConfig {
  issuer: string;
  audience: string;
  rolesClaim: string;
  emailClaim: string;
  /** Override key resolution (tests use a local JWKS). */
  keys?: JWTVerifyGetKey;
}

export interface Authenticator {
  authenticate(authorizationHeader: string | null | undefined): Promise<Principal>;
}

export function authConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const domain = env.AUTH0_DOMAIN;
  const audience = env.AUTH0_AUDIENCE;
  if (!domain || !audience) {
    throw new Error("AUTH0_DOMAIN and AUTH0_AUDIENCE must be configured");
  }
  return {
    issuer: `https://${domain.replace(/^https?:\/\//, "").replace(/\/$/, "")}/`,
    audience,
    rolesClaim: env.AUTH0_ROLES_CLAIM ?? "https://cdl.app/roles",
    emailClaim: env.AUTH0_EMAIL_CLAIM ?? "https://cdl.app/email",
  };
}

export function createAuthenticator(config: AuthConfig): Authenticator {
  const keys = config.keys ?? createRemoteJWKSet(new URL(`${config.issuer}.well-known/jwks.json`));

  return {
    async authenticate(header) {
      if (!header || !header.toLowerCase().startsWith("bearer ")) {
        throw unauthorized("Missing bearer token");
      }
      const token = header.slice(7).trim();
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, keys, {
          issuer: config.issuer,
          audience: config.audience,
          algorithms: ["RS256"],
        }));
      } catch {
        throw unauthorized("Invalid or expired token");
      }
      return toPrincipal(payload, config);
    },
  };
}

export function toPrincipal(payload: JWTPayload, config: Pick<AuthConfig, "rolesClaim" | "emailClaim">): Principal {
  const rawRoles = payload[config.rolesClaim];
  const roles = (Array.isArray(rawRoles) ? rawRoles : [])
    .map((r) => String(r).toLowerCase())
    .filter((r): r is Role => r === "student" || r === "staff");

  const permissions = [
    ...(Array.isArray(payload.permissions) ? (payload.permissions as string[]) : []),
    ...(typeof payload.scope === "string" ? payload.scope.split(" ").filter(Boolean) : []),
  ];

  const isMachine = payload.gty === "client-credentials";
  const email = (payload[config.emailClaim] as string | undefined) ?? (payload.email as string | undefined);

  return {
    subject: String(payload.sub ?? ""),
    roles,
    permissions: [...new Set(permissions)],
    email,
    name: payload.name as string | undefined,
    isMachine,
  };
}

/** RBAC guard: caller must hold at least one of the roles. */
export function requireRole(principal: Principal, ...allowed: Role[]): void {
  if (!principal.roles.some((r) => allowed.includes(r))) {
    throw forbidden(`Requires role: ${allowed.join(" or ")}`);
  }
}

/** Permission guard for service-to-service calls (client credentials). */
export function requirePermission(principal: Principal, permission: string): void {
  if (!principal.permissions.includes(permission)) {
    throw forbidden(`Requires permission: ${permission}`);
  }
}
