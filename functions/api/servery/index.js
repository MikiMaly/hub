/**
 * GET /api/servery            stroje, poslední reporty, varování, pohled zvenku (jen admin)
 * GET /api/servery?summary=1  jen počty varování pro dlaždici na /private
 *
 * Ztlumená varování (hs_acks) jsou v seznamu s polem `muted` a do počtů se nepočítají.
 */
import { json } from '../../_users.js';
import {
  AGENT_VERSION, allAlerts, allMeta, applyAcks, checkPublic, ensureHsSchema, hostTrend, installCommand,
  loadAcks, loadHosts, migrationStatus, publicAlerts,
} from '../../_homeserver.js';

export async function onRequestGet({ request, env, data }) {
  if (data.user?.role !== 'admin') return json({ error: 'Forbidden' }, 403);
  await ensureHsSchema(env);
  const [hosts, acks] = await Promise.all([loadHosts(env), loadAcks(env)]);

  if (new URL(request.url).searchParams.get('summary')) {
    applyAcks(acks, hosts);
    const alerts = allAlerts(hosts).filter((a) => !a.muted);
    const count = (s) => alerts.filter((a) => a.severity === s).length;
    return json({
      hosts: hosts.length,
      danger: count('danger'),
      warning: count('warning'),
      info: count('info'),
      // jen stroje, které opravdu mlčí; VM, která běží a mlčí jen její agent, je varování
      offline: hosts.filter((h) => h.alerts.some((a) => a.key === 'agent:offline' && !a.muted)).map((h) => h.id),
    });
  }

  const [pub, meta] = await Promise.all([checkPublic(), allMeta(env)]);
  const pubAlerts = publicAlerts(pub);
  applyAcks(acks, hosts, pubAlerts);

  // Přesunuté služby (štítek „z piserveru" u služby na novém stroji).
  const moved = meta.get('moved') || {};
  const notifyTest = meta.get('notify_test');
  let testState = null;
  if (notifyTest?.id) {
    const row = await env.DB.prepare(`SELECT notified FROM hs_events WHERE id = ?`).bind(notifyTest.id).first();
    testState = { ...notifyTest, notified: row?.notified ?? null };
  }

  return json({
    now: new Date(Date.now()).toISOString(),
    agent_version: AGENT_VERSION,
    hosts: hosts.map((h) => ({
      ...h,
      install: installCommand(h.id),
      trend: hostTrend(h.report, meta.get(`trend:${h.id}`)),
      moved_in: Object.fromEntries(Object.entries(moved).filter(([, m]) => m.to === h.id).map(([k, m]) => [k, m.from])),
    })),
    public: pub,
    alerts: allAlerts(hosts, pubAlerts),
    acks,
    migration: migrationStatus(hosts),
    notify: { cron: meta.get('cron') || null, test: testState },
  });
}
