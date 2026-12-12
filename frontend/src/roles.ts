export type Role = "student" | "staff";

/**
 * Read the role claim from an access token so the UI can show the right
 * screens. This is for display only - the backend enforces RBAC itself.
 */
export function rolesFromAccessToken(token: string | undefined, claim: string): Role[] {
  if (!token) return [];
  const parts = token.split(".");
  if (parts.length !== 3) return [];
  try {
    const json = atob(parts[1].replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(parts[1].length / 4) * 4, "="));
    const payload = JSON.parse(json) as Record<string, unknown>;
    const roles = payload[claim];
    return Array.isArray(roles)
      ? roles.map((r) => String(r).toLowerCase()).filter((r): r is Role => r === "student" || r === "staff")
      : [];
  } catch {
    return [];
  }
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  return new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
}
