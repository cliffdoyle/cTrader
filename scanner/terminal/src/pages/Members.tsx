import { useEffect, useState } from "react";
import { KeyRound, Plus, UserCheck, UserX } from "lucide-react";
import { api } from "../api";
import type { User } from "../types";
import { Page } from "./Soon";

const day = (s: string | null) => (s ? new Date(s).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "—");

export function Members({ me }: { me: User }) {
  const [users, setUsers] = useState<User[]>([]);
  const [form, setForm] = useState({ login: "", name: "", password: "", plan: "free", expires: "" });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const load = () => api.get<{ users: User[] }>("/admin/users").then((r) => setUsers(r.users)).catch((e) => setMsg({ ok: false, text: e.message }));
  useEffect(() => {
    load();
  }, []);
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post("/admin/users", {
        login: form.login, name: form.name, password: form.password, plan: form.plan,
        expires_at: form.expires ? new Date(form.expires + "T23:59:59Z").toISOString() : null,
      });
      setMsg({ ok: true, text: `${form.login} added — send them the login and temporary password.` });
      setForm({ login: "", name: "", password: "", plan: "free", expires: "" });
      load();
    } catch (e2) {
      setMsg({ ok: false, text: (e2 as Error).message });
    }
  };
  const patch = async (u: User, body: Record<string, unknown>, note: string) => {
    try {
      await api.patch(`/admin/users/${u.id}`, body);
      setMsg({ ok: true, text: note });
      load();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };
  const genPw = () => {
    const a = new Uint32Array(3);
    crypto.getRandomValues(a);
    return Array.from(a, (v) => v.toString(36)).join("").slice(0, 14);
  };
  return (
    <Page crumb="Admin" title="Members" intro="Invite traders, set their plan and membership end date. Payments can be connected later.">
      <div className="cards two">
        <form className="card" onSubmit={add}>
          <h3><Plus size={16} /> Add member</h3>
          <div className="field-row">
            <label className="field"><span>Username or email</span><input value={form.login} onChange={(e) => setForm({ ...form, login: e.target.value })} /></label>
            <label className="field"><span>Name</span><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          </div>
          <div className="field-row">
            <label className="field">
              <span>Temporary password</span>
              <div className="input-group">
                <input value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
                <button type="button" className="ghost-btn" onClick={() => setForm({ ...form, password: genPw() })}><KeyRound size={13} /> Generate</button>
              </div>
            </label>
          </div>
          <div className="field-row">
            <label className="field">
              <span>Plan</span>
              <select value={form.plan} onChange={(e) => setForm({ ...form, plan: e.target.value })}>
                <option value="free">Free</option><option value="trial">Trial</option><option value="pro">Pro</option>
              </select>
            </label>
            <label className="field"><span>Membership ends (optional)</span><input type="date" value={form.expires} onChange={(e) => setForm({ ...form, expires: e.target.value })} /></label>
          </div>
          <button className="primary-btn" disabled={!form.login || form.password.length < 8}>Add member</button>
          {msg && <div className={msg.ok ? "ok-note" : "size-warn"}>{msg.text}</div>}
        </form>
        <div className="card">
          <h3>Plans</h3>
          <p className="muted small">
            Free / Trial / Pro are labels for now. When subscriptions are switched on (M-Pesa via Paystack, or Stripe), paying members get Pro and
            their end date moves forward automatically. A member whose end date has passed cannot sign in.
          </p>
        </div>
      </div>
      <div className="card table-card">
        <table className="table">
          <thead><tr><th>User</th><th>Role</th><th>Plan</th><th>Ends</th><th>Last sign-in</th><th>Status</th><th /></tr></thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id}>
                <td><b>{u.name}</b><div className="muted small">{u.login}</div></td>
                <td>{u.role}</td>
                <td><span className={`plan ${u.plan}`}>{u.plan}</span></td>
                <td>{day(u.expires_at)}</td>
                <td>{day(u.last_login)}</td>
                <td><span className={`status ${u.status}`}>{u.status}</span></td>
                <td className="actions">
                  <button className="ghost-btn" onClick={() => {
                    const pw = genPw();
                    patch(u, { password: pw }, `New password for ${u.login}: ${pw}`);
                  }}><KeyRound size={13} /> Reset</button>
                  {u.id !== me.id && (u.status === "active"
                    ? <button className="ghost-btn danger" onClick={() => patch(u, { status: "disabled" }, `${u.login} disabled`)}><UserX size={13} /> Disable</button>
                    : <button className="ghost-btn" onClick={() => patch(u, { status: "active" }, `${u.login} enabled`)}><UserCheck size={13} /> Enable</button>)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Page>
  );
}
