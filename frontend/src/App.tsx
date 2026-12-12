import { useAuth0 } from "@auth0/auth0-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, type Loan, type ModelAvailability, type PublicModel, type Subscription } from "./api";
import { config } from "./config";
import { formatDate, rolesFromAccessToken, type Role } from "./roles";

type View = "devices" | "loans" | "staff";

export function App() {
  const { isAuthenticated, isLoading, loginWithRedirect, logout, user, getAccessTokenSilently } = useAuth0();
  const [roles, setRoles] = useState<Role[]>([]);
  const [view, setView] = useState<View>("devices");
  const token = useCallback(async (): Promise<string> => (await getAccessTokenSilently()) as string, [getAccessTokenSilently]);

  useEffect(() => {
    if (!isAuthenticated) return setRoles([]);
    token()
      .then((t) => setRoles(rolesFromAccessToken(t, config.rolesClaim)))
      .catch(() => setRoles([]));
  }, [isAuthenticated, token]);

  const isStaff = roles.includes("staff");
  const isStudent = roles.includes("student");

  return (
    <div className="app">
      <header>
        <h1>Campus Device Loans</h1>
        {config.appEnv !== "production" && <span className="env">{config.appEnv}</span>}
        <nav>
          <button className={view === "devices" ? "active" : ""} onClick={() => setView("devices")}>Devices</button>
          {isStudent && <button className={view === "loans" ? "active" : ""} onClick={() => setView("loans")}>My loans</button>}
          {isStaff && <button className={view === "staff" ? "active" : ""} onClick={() => setView("staff")}>Staff desk</button>}
        </nav>
        <div className="user">
          {isLoading ? null : isAuthenticated ? (
            <>
              <span>{user?.email} {roles.length > 0 && <em>({roles.join(", ")})</em>}</span>
              <button onClick={() => logout({ logoutParams: { returnTo: window.location.origin } })}>Sign out</button>
            </>
          ) : (
            <button className="primary" onClick={() => loginWithRedirect()}>Sign in</button>
          )}
        </div>
      </header>
      <main>
        {view === "devices" && <Devices signedIn={isAuthenticated} isStudent={isStudent} token={token} />}
        {view === "loans" && isStudent && <MyLoans token={token} />}
        {view === "staff" && isStaff && <StaffDesk token={token} />}
      </main>
    </div>
  );
}

function useMessage() {
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const fail = (e: unknown) =>
    setMsg({ kind: "error", text: e instanceof ApiError ? `${e.message}${e.status ? ` (HTTP ${e.status})` : ""}` : String(e) });
  const Banner = () => (msg ? <div className={`banner ${msg.kind}`}>{msg.text}</div> : null);
  return { setMsg, fail, Banner };
}

function Devices({ signedIn, isStudent, token }: { signedIn: boolean; isStudent: boolean; token: () => Promise<string> }) {
  const [models, setModels] = useState<(PublicModel & Partial<ModelAvailability>)[]>([]);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const { setMsg, fail, Banner } = useMessage();

  const load = useCallback(async () => {
    try {
      if (signedIn) {
        const r = await api.availability(token);
        setModels(r.items);
        setStale(r.stale);
      } else {
        setModels((await api.listDevices()).items);
      }
    } catch (e) {
      fail(e);
    }
  }, [signedIn, token]);

  useEffect(() => void load(), [load]);

  const reserve = async (m: PublicModel) => {
    setBusy(m.id);
    try {
      const loan = await api.reserve(token, m.id);
      setMsg({ kind: "ok", text: `Reserved ${m.brand} ${m.model} (device ${loan.assetTag}). Return by ${formatDate(loan.dueDate)}.` });
      await load();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  };

  const subscribe = async (m: PublicModel) => {
    try {
      await api.subscribe(token, m.id);
      setMsg({ kind: "ok", text: `We'll email you when a ${m.brand} ${m.model} becomes available.` });
    } catch (e) {
      fail(e);
    }
  };

  const categories = useMemo(() => [...new Set(models.map((m) => m.category))].sort(), [models]);

  return (
    <section>
      <h2>Devices</h2>
      {!signedIn && <p className="hint">Sign in to see availability and reserve a device.</p>}
      {stale && <div className="banner warn">Availability may be out of date - showing the last known data.</div>}
      <Banner />
      {categories.map((cat) => (
        <div key={cat}>
          <h3 className="category">{cat}</h3>
          <table>
            <thead>
              <tr>
                <th>Brand</th>
                <th>Model</th>
                {signedIn && <th>Available</th>}
                {isStudent && <th></th>}
              </tr>
            </thead>
            <tbody>
              {models.filter((m) => m.category === cat).map((m) => (
                <tr key={m.id}>
                  <td>{m.brand}</td>
                  <td>{m.model}</td>
                  {signedIn && <td>{m.availableDevices} / {m.totalDevices}</td>}
                  {isStudent && (
                    <td className="actions">
                      {(m.availableDevices ?? 0) > 0 ? (
                        <button className="primary" disabled={busy === m.id} onClick={() => reserve(m)}>
                          {busy === m.id ? "Reserving..." : "Reserve"}
                        </button>
                      ) : (
                        <button onClick={() => subscribe(m)}>Notify me</button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </section>
  );
}

function MyLoans({ token }: { token: () => Promise<string> }) {
  const [loans, setLoans] = useState<Loan[]>([]);
  const [subs, setSubs] = useState<Subscription[]>([]);
  const { fail, Banner } = useMessage();

  useEffect(() => {
    Promise.all([api.myLoans(token), api.mySubscriptions(token)])
      .then(([l, s]) => {
        setLoans(l.items);
        setSubs(s.items);
      })
      .catch(fail);
  }, [token]);

  return (
    <section>
      <h2>My loans</h2>
      <Banner />
      <LoanTable loans={loans} />
      <h2>My availability alerts</h2>
      <table>
        <thead><tr><th>Model</th><th>Status</th><th>Requested</th></tr></thead>
        <tbody>
          {subs.map((s) => (
            <tr key={s.id}><td>{s.modelId}</td><td>{s.active ? "Waiting" : `Notified ${formatDate(s.notifiedAt)}`}</td><td>{formatDate(s.createdAt)}</td></tr>
          ))}
          {subs.length === 0 && <tr><td colSpan={3} className="hint">No alerts.</td></tr>}
        </tbody>
      </table>
    </section>
  );
}

function StaffDesk({ token }: { token: () => Promise<string> }) {
  const [status, setStatus] = useState<string>("reserved");
  const [loans, setLoans] = useState<Loan[]>([]);
  const { setMsg, fail, Banner } = useMessage();

  const load = useCallback(() => api.allLoans(token, status || undefined).then((r) => setLoans(r.items)).catch(fail), [token, status]);
  useEffect(() => void load(), [load]);

  const act = async (fn: () => Promise<unknown>, text: string) => {
    try {
      await fn();
      setMsg({ kind: "ok", text });
      await load();
    } catch (e) {
      fail(e);
    }
  };

  return (
    <section>
      <h2>Staff desk</h2>
      <label>
        Show{" "}
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="reserved">Reserved (awaiting collection)</option>
          <option value="collected">Collected (on loan)</option>
          <option value="returned">Returned</option>
          <option value="">All</option>
        </select>
      </label>
      <Banner />
      <LoanTable
        loans={loans}
        showUser
        action={(l) =>
          l.status === "reserved" ? (
            <button className="primary" onClick={() => act(() => api.collect(token, l.id), `Loan ${l.assetTag} marked collected.`)}>Mark collected</button>
          ) : l.status === "collected" ? (
            <button className="primary" onClick={() => act(() => api.returnLoan(token, l.id), `Loan ${l.assetTag} marked returned.`)}>Mark returned</button>
          ) : null
        }
      />
    </section>
  );
}

function LoanTable({ loans, showUser, action }: { loans: Loan[]; showUser?: boolean; action?: (l: Loan) => React.ReactNode }) {
  return (
    <table>
      <thead>
        <tr>
          {showUser && <th>Student</th>}
          <th>Model</th>
          <th>Device</th>
          <th>Status</th>
          <th>Reserved</th>
          <th>Due back</th>
          <th>Collected</th>
          <th>Returned</th>
          {action && <th></th>}
        </tr>
      </thead>
      <tbody>
        {loans.map((l) => (
          <tr key={l.id}>
            {showUser && <td>{l.userEmail ?? l.userId}</td>}
            <td>{l.modelId}</td>
            <td>{l.assetTag}</td>
            <td><span className={`status ${l.status}`}>{l.status}</span></td>
            <td>{formatDate(l.reservedAt)}</td>
            <td>{formatDate(l.dueDate)}</td>
            <td>{formatDate(l.collectedAt)}</td>
            <td>{formatDate(l.returnedAt)}</td>
            {action && <td className="actions">{action(l)}</td>}
          </tr>
        ))}
        {loans.length === 0 && (
          <tr><td colSpan={9} className="hint">No loans.</td></tr>
        )}
      </tbody>
    </table>
  );
}
