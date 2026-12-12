import { describe, expect, it } from "vitest";
import { requirePermission, requireRole, HttpError } from "@cdl/shared";
import { createTestIdP } from "../../../tests/helpers/auth.js";

describe("JWT authentication (Auth0 access tokens)", async () => {
  const idp = await createTestIdP();

  it("accepts a valid token and maps the role and email claims", async () => {
    const p = await idp.authenticator.authenticate(await idp.bearer({ sub: "auth0|abc", roles: ["staff"], email: "s@tees.ac.uk" }));
    expect(p).toMatchObject({ subject: "auth0|abc", roles: ["staff"], email: "s@tees.ac.uk", isMachine: false });
  });

  it.each([
    ["missing header", undefined],
    ["non-bearer scheme", "Basic abc"],
    ["garbage token", "Bearer not-a-jwt"],
  ])("rejects %s with 401", async (_, header) => {
    await expect(idp.authenticator.authenticate(header)).rejects.toMatchObject({ status: 401 });
  });

  it("rejects an expired token", async () => {
    const t = await idp.bearer({ expiresIn: "-1m" });
    await expect(idp.authenticator.authenticate(t)).rejects.toMatchObject({ status: 401 });
  });

  it("rejects a token issued for another API (audience)", async () => {
    const t = await idp.bearer({ audience: "https://other-api" });
    await expect(idp.authenticator.authenticate(t)).rejects.toMatchObject({ status: 401 });
  });

  it("rejects a token from another issuer", async () => {
    const t = await idp.bearer({ issuer: "https://evil.example/" });
    await expect(idp.authenticator.authenticate(t)).rejects.toMatchObject({ status: 401 });
  });

  it("ignores unknown roles in the claim", async () => {
    const p = await idp.authenticator.authenticate(await idp.bearer({ roles: ["admin", "STUDENT"] }));
    expect(p.roles).toEqual(["student"]);
  });

  it("recognises machine-to-machine tokens and their permissions", async () => {
    const p = await idp.authenticator.authenticate(await idp.bearer({ m2m: true }));
    expect(p.isMachine).toBe(true);
    expect(p.permissions).toContain("inventory:write");
    expect(p.roles).toEqual([]);
  });
});

describe("RBAC guards", () => {
  const student = { subject: "u", roles: ["student" as const], permissions: [], isMachine: false };

  it("requireRole throws 403 when the role is missing", () => {
    expect(() => requireRole(student, "staff")).toThrowError(HttpError);
    try {
      requireRole(student, "staff");
    } catch (e) {
      expect((e as HttpError).status).toBe(403);
    }
  });

  it("requireRole passes when any allowed role is held", () => {
    expect(() => requireRole(student, "student", "staff")).not.toThrow();
  });

  it("requirePermission throws 403 for users without the permission", () => {
    expect(() => requirePermission(student, "inventory:write")).toThrowError(/inventory:write/);
  });
});
