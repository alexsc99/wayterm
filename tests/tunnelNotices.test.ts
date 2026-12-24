import { describe, expect, it } from 'vitest';
import type { PortForward, TunnelForwardState, TunnelState } from '../src/types';
import { LOGIN_CANCELLED } from '../src/utils/credentials';
import { describeForward, isExposed, TunnelNotices } from '../src/utils/tunnels';

const forward: PortForward = { id: 'f1', type: 'local', bindPort: 5432, targetHost: 'db.intern', targetPort: 5432 };

describe('describeForward', () => {
  it('uses the notation of ssh and names only unusual bind addresses', () => {
    expect(describeForward({ ...forward, bindAddress: '127.0.0.1' })).toBe('-L 5432 → db.intern:5432');
    expect(describeForward({ ...forward, type: 'remote', bindAddress: '0.0.0.0' })).toBe('-R 0.0.0.0:5432 → db.intern:5432');
    expect(describeForward({ id: 'f2', type: 'dynamic', bindPort: 1080 })).toBe('-D 1080 (SOCKS5)');
  });
});

describe('isExposed', () => {
  it('tells forwards that others can reach from those for the own computer', () => {
    const exposed = (bindAddress?: string) => isExposed({ ...forward, bindAddress });
    expect([undefined, '', '127.0.0.1', '127.0.0.2', 'localhost', '::1', '[::1]'].filter(exposed)).toEqual([]);
    expect(['0.0.0.0', '::', '*', '192.168.1.5', 'mac.local'].every(exposed)).toBe(true);
  });
});

describe('TunnelNotices', () => {
  const tunnel = (status: TunnelState['status'], message?: string, forwards: TunnelForwardState[] = []): TunnelState =>
    ({ hostId: 'h1', label: 'Datenbank', status, message, forwards });
  const withForward = (state: TunnelForwardState['state'], message?: string) => tunnel('active', undefined, [{ forward, state, message }]);

  it('reports a failed forward once per reason, however often it is retried', () => {
    const notices = new TunnelNotices();
    expect(notices.update([withForward('error', 'Port belegt.')])).toEqual([
      { type: 'error', text: 'Weiterleitung fehlgeschlagen (-L 5432 → db.intern:5432): Port belegt.' },
    ]);
    expect(notices.update([withForward('starting')])).toEqual([]);
    expect(notices.update([withForward('error', 'Port belegt.')])).toEqual([]);
    expect(notices.update([withForward('error', 'Abgelehnt.')])).toHaveLength(1);
  });

  it('reports the same reason again after the forward has worked', () => {
    const notices = new TunnelNotices();
    notices.update([withForward('error', 'Port belegt.')]);
    notices.update([withForward('active')]);
    expect(notices.update([withForward('error', 'Port belegt.')])).toHaveLength(1);
  });

  it('reports a tunnel that has worked and needs the user now, but not its own attempts to come back', () => {
    const notices = new TunnelNotices();
    notices.update([tunnel('active')]);
    expect(notices.update([tunnel('retrying', 'Zeitüberschreitung.')])).toEqual([]);
    expect(notices.update([tunnel('login', 'Für die Anmeldung wirst du gebraucht.')])).toEqual([
      { type: 'warning', text: 'Tunnel zu „Datenbank“ unterbrochen. Für die Anmeldung wirst du gebraucht.' },
    ]);
    expect(notices.update([tunnel('connecting')])).toEqual([]);
    expect(notices.update([tunnel('failed', 'Schlüssel abgelehnt.')])).toEqual([]);
  });

  it('says nothing about a login that the user has cancelled', () => {
    const notices = new TunnelNotices();
    notices.update([tunnel('active')]);
    expect(notices.update([tunnel('login', LOGIN_CANCELLED)])).toEqual([]);
  });

  it('leaves a tunnel that has never worked to the one who has started it', () => {
    const notices = new TunnelNotices();
    notices.update([tunnel('connecting')]);
    expect(notices.update([tunnel('failed', 'Schlüssel abgelehnt.')])).toEqual([]);
  });
});
