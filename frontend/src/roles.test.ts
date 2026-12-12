import { describe, expect, it } from "vitest";
import { rolesFromAccessToken } from "./roles";

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const token = (payload: unknown) => `${b64url({ alg: "RS256" })}.${b64url(payload)}.sig`;
const CLAIM = "https://cdl.app/roles";

describe("rolesFromAccessToken (UI only - backend enforces RBAC)", () => {
  it("reads known roles from the namespaced claim", () => {
    expect(rolesFromAccessToken(token({ [CLAIM]: ["Staff", "student", "admin"] }), CLAIM)).toEqual(["staff", "student"]);
  });
  it("returns no roles for missing/invalid tokens", () => {
    expect(rolesFromAccessToken(undefined, CLAIM)).toEqual([]);
    expect(rolesFromAccessToken("garbage", CLAIM)).toEqual([]);
    expect(rolesFromAccessToken(token({}), CLAIM)).toEqual([]);
  });
});
