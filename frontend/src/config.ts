/** All frontend configuration comes from build-time environment variables (per environment). */
export const config = {
  auth0Domain: import.meta.env.VITE_AUTH0_DOMAIN as string,
  auth0ClientId: import.meta.env.VITE_AUTH0_CLIENT_ID as string,
  auth0Audience: import.meta.env.VITE_AUTH0_AUDIENCE as string,
  rolesClaim: (import.meta.env.VITE_ROLES_CLAIM as string) ?? "https://cdl.app/roles",
  catalogueUrl: import.meta.env.VITE_CATALOGUE_URL as string,
  loansUrl: import.meta.env.VITE_LOANS_URL as string,
  appEnv: (import.meta.env.VITE_APP_ENV as string) ?? "local",
};
