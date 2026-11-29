/**
 * GET /api/servery            stroje, poslední reporty, varování, pohled zvenku (jen admin)
 * GET /api/servery?summary=1  jen počty varování pro dlaždici na /private
 */
import { json } from '../../_users.js';
import {
  AGENT_VERSION, allAlerts, checkPublic, ensureHsSchema, installCommand, loadHosts, publicAlerts,
} from '../../_homeserver.js';

export async function onRequestGet({ request, env, data }) {
  if (data.user?.role !== 'admin') return json({ error: 'Forbidden' }, 403);
  await ensureHsSchema(env);
  const hosts = await loadHosts(env);

  if (new URL(request.url).searchParams.get('summary')) {
    const alerts = allAlerts(hosts);
    const count = (s) => alerts.filter((a) => a.severity === s).length;
    return json({
      hosts: hosts.length,
      danger: count('danger'),
      warning: count('warning'),
      info: count('info'),
      // jen stroje, které opravdu mlčí; VM, která běží a mlčí jen její agent, je varování
      offline: hosts.filter((h) => h.alerts.some((a) => a.key === 'agent:offline')).map((h) => h.id),
    });
  }

  const pub = await checkPublic();
  return json({
    now: new Date().toISOString(),
    agent_version: AGENT_VERSION,
    hosts: hosts.map((h) => ({ ...h, install: installCommand(h.id) })),
    public: pub,
    alerts: allAlerts(hosts, publicAlerts(pub)),
  });
}
