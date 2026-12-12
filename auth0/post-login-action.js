/**
 * Auth0 Action - Login flow ("Add roles and email to access token").
 * Paste into Auth0 Dashboard -> Actions -> Library -> Build Custom -> Login / Post Login,
 * deploy it, then drag it into Actions -> Triggers -> post-login.
 *
 * Adds a namespaced role claim (student / staff) used by the backends for RBAC,
 * and the user's email so the Loans service can send notifications.
 * Users with no Auth0 role are treated as students (registered users).
 */
exports.onExecutePostLogin = async (event, api) => {
  const namespace = "https://cdl.app";
  const assigned = (event.authorization && event.authorization.roles) || [];
  const roles = assigned.length > 0 ? assigned.map((r) => r.toLowerCase()) : ["student"];

  api.accessToken.setCustomClaim(`${namespace}/roles`, roles);
  api.idToken.setCustomClaim(`${namespace}/roles`, roles);
  if (event.user.email) {
    api.accessToken.setCustomClaim(`${namespace}/email`, event.user.email);
  }
};
