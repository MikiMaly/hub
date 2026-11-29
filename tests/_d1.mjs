// D1 shim nad node:sqlite pro testy Pages Functions a Workeru:
// prepare / bind / first / all / run / batch (batch v transakci jako D1).
import { DatabaseSync } from 'node:sqlite';

export function makeD1() {
  const sqlite = new DatabaseSync(':memory:');
  const stmt = (sql, args = []) => ({
    sql,
    bind: (...a) => stmt(sql, a),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
    run: async () => {
      const r = sqlite.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });
  const DB = {
    prepare: (sql) => stmt(sql),
    batch: async (list) => {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of list) out.push(await s.run());
        sqlite.exec('COMMIT');
        return out;
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
    },
  };
  return { sqlite, DB };
}

// Řízený čas: Date.now() vrací NOW, posouvá se ručně (rate limit, hodinové vzorky…).
export function makeClock(startMs) {
  const real = Date.now;
  const clock = {
    now: startMs,
    advance(ms) {
      clock.now += ms;
      return clock.now;
    },
    restore() {
      Date.now = real;
    },
  };
  Date.now = () => clock.now;
  return clock;
}

// Odpovědi veřejných adres bez sítě: všechno v pořádku, nebo podle `fail`.
export function fakePublicFetch(fail = new Set()) {
  return async (url) => {
    const u = String(url);
    const name = new URL(u).hostname;
    if (fail.has(name)) return new Response('error code: 1033', { status: 530 });
    if (u.endsWith('/status.php')) return new Response('{"installed":true,"maintenance":false}', { status: 200 });
    if (u.endsWith('/healthcheck')) return new Response('true', { status: 200 });
    return new Response('ok', { status: 200 });
  };
}

export const req = (url, init = {}) => new Request('https://mmaly.cz' + url, init);
export const body = async (r) => ({ status: r.status, json: await r.json().catch(() => null) });
