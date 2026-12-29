import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { SSHHost } from '../src/types';
import type { ServerStatus, StatusRequest } from '../src/types/monitor';
import {
  connectWithCredentials, jumpHostErrorPrefix, LOGIN_HELD_BACK, LOGIN_REJECTED, LOGIN_REQUIRED, serverAddress, withServerText,
} from '../src/utils/credentials';
import { reportOf, ServerDashboard, storedLoginMemory, type LoginMemory } from '../src/utils/dashboard';
import { testLinks } from './helpers/links';
import { startSshServer, testHost } from './helpers/sshTestServer';

vi.mock('electron', () => ({}));
delete process.env.SSH_AUTH_SOCK;

const HELD_BACK = 'Andere Server haben das gemeinsame Passwort abgelehnt.';
const REFUSED = 'Der Server lehnt die Zugangsdaten ab.';
const NEEDS_USER = 'Die Anmeldung braucht dich, zum Beispiel für einen Code.';

/** Host with the login `loginId`, whose data it carries. */
const using = (loginId: string | undefined, id: string, changes: Partial<SSHHost> = {}): SSHHost =>
  ({ id, label: id, hostname: `${id}.test`, port: 22, username: 'anna', authType: 'password', password: 'gemeinsam', createdAt: 1, loginId, ...changes });

const status = (changes: Partial<ServerStatus> = {}): ServerStatus => ({
  user: 'anna', cpuPercent: 10, memoryPercent: 20, hostname: 'x', uptimeSeconds: 1, loadAverage: null, cpuCount: 1,
  memory: null, swap: null, disks: [], processes: [], takenAt: 1, ...changes,
});

const forgetful: LoginMemory = { has: () => false, set: () => {} };

/** An error, or what the server answers instead of the usual. */
type Answer = string | Partial<ServerStatus> | undefined;

/** A dashboard that somebody looks at. `answers`: of the servers, by the id of the host, perhaps depending on what they get. */
function start(hosts: SSHHost[], answers: Record<string, Answer | ((host: SSHHost) => Answer)> = {}, memory = forgetful) {
  const ask = vi.fn(async (host: SSHHost, _request: StatusRequest): Promise<ServerStatus> => {
    const known = answers[host.id];
    const answer = typeof known === 'function' ? known(host) : known;
    if (typeof answer === 'string') throw new Error(answer);
    return status(answer);
  });
  const dashboard = new ServerDashboard({ ask, memory });
  dashboard.setHosts(hosts);
  dashboard.setActive(true);
  return {
    dashboard,
    ask,
    answers,
    reportFor: (id: string) => dashboard.getReports().get(id),
    /** Hosts that were asked since the last call. */
    askedIds: () => ask.mock.calls.splice(0).map(([{ id }]) => id),
  };
}

const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
/** For real servers, on slow machines as well. */
const soon = <T>(check: () => T): Promise<T> => vi.waitFor(check, { timeout: 5000 });
const LONG = 600_000;

describe('the dashboard', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  describe('and a password that was held back', () => {
    it('names the login and leaves the server alone', async () => {
      const { reportFor, askedIds } = start([using('L', 'web')], { web: LOGIN_HELD_BACK });
      await pass(LONG);
      expect(reportFor('web')).toEqual({ state: 'login', problem: HELD_BACK, refusedLoginId: 'L' });
      expect(askedIds()).toEqual(['web']);
    });

    it('names the login of the jump host if it was the one of that', () => {
      const [outer, inner] = [using('L', 'aussen'), using('M', 'innen', { jumpHostId: 'aussen' })];
      const target = using('N', 'ziel', { jumpHostId: 'innen' });
      const hosts = [outer, inner, target];
      const culprit = (message: string) => reportOf(message, target, hosts).refusedLoginId;
      expect(culprit(LOGIN_HELD_BACK)).toBe('N');
      expect(culprit(jumpHostErrorPrefix(inner) + LOGIN_HELD_BACK)).toBe('M');
      expect(culprit(jumpHostErrorPrefix(outer) + LOGIN_HELD_BACK)).toBe('L');
      // A server could say anything.
      expect(reportOf(withServerText(LOGIN_REJECTED, LOGIN_HELD_BACK), target, hosts)).toEqual({ state: 'login', problem: REFUSED });
    });

    it('tries it again when the user has logged in somewhere, but asks nobody else', async () => {
      const hosts = ['ok', 'refused', 'code', 'off', 'held'].map((id) => using('L', id));
      const { dashboard, reportFor, askedIds, answers } = start(
        [...hosts, using(undefined, 'behind', { jumpHostId: 'held' })],
        {
          refused: LOGIN_REJECTED, code: LOGIN_REQUIRED, off: 'Zeitüberschreitung', held: LOGIN_HELD_BACK,
          behind: jumpHostErrorPrefix(using('L', 'held')) + LOGIN_HELD_BACK,
        },
      );
      await pass();
      askedIds();
      answers.held = answers.behind = undefined;
      dashboard.loginReleased();
      await pass();
      expect(askedIds()).toEqual(['held', 'behind']);
      expect([reportFor('held')?.state, reportFor('behind')?.state]).toEqual(['reachable', 'reachable']);
      expect(reportFor('held')?.refusedLoginId).toBeUndefined();
      // Once it is accepted there is nothing left to wait for.
      dashboard.loginReleased();
      await pass();
      expect(askedIds()).toEqual([]);
    });

    it('goes on waiting if it is still held back', async () => {
      const { dashboard, reportFor, askedIds } = start([using('L', 'web')], { web: LOGIN_HELD_BACK });
      await pass();
      for (let login = 0; login < 3; login++) {
        dashboard.loginReleased();
        await pass();
      }
      await pass(LONG);
      expect(askedIds()).toHaveLength(4);
      expect(reportFor('web')).toEqual({ state: 'login', problem: HELD_BACK, refusedLoginId: 'L' });
    });

    it('tries it again as soon as somebody looks, if nobody does when the user logs in', async () => {
      const { dashboard, askedIds } = start([using('L', 'web')], { web: LOGIN_HELD_BACK });
      await pass();
      dashboard.setActive(false);
      dashboard.loginReleased();
      await pass(LONG);
      expect(askedIds()).toHaveLength(1);
      dashboard.setActive(true);
      await pass();
      expect(askedIds()).toEqual(['web']);
    });

    it('tries it again after an answer that is still on its way', async () => {
      const { dashboard, ask, askedIds } = start([using('L', 'web')], { web: LOGIN_HELD_BACK });
      await pass();
      askedIds();
      const answers = [Promise.withResolvers<ServerStatus>(), Promise.withResolvers<ServerStatus>()];
      for (const { promise } of answers) ask.mockReturnValueOnce(promise);
      dashboard.refresh();
      await pass();
      dashboard.loginReleased();
      await pass();
      expect(askedIds()).toEqual(['web']);
      answers[0].reject(new Error(LOGIN_HELD_BACK));
      await pass();
      expect(askedIds()).toEqual(['web']);
    });

    it('asks everybody with the login again once that has another password', async () => {
      const hosts = [using('L', 'tor'), using('L', 'web'), using(undefined, 'behind', { password: 'eigen', jumpHostId: 'tor' }), using('M', 'mail')];
      const { dashboard, ask, reportFor, askedIds, answers } = start(hosts, {
        tor: LOGIN_HELD_BACK, web: LOGIN_HELD_BACK, behind: jumpHostErrorPrefix(hosts[0]) + LOGIN_HELD_BACK, mail: LOGIN_HELD_BACK,
      });
      await pass();
      askedIds();
      answers.tor = answers.web = answers.behind = undefined;
      dashboard.setHosts(hosts.map((host) => (host.loginId === 'L' ? { ...host, password: 'neu' } : host)));
      await pass();
      expect(ask.mock.calls.map(([{ id, password }]) => `${id} ${password}`)).toEqual(['tor neu', 'web neu', 'behind eigen']);
      expect(['tor', 'web', 'behind'].map((id) => reportFor(id)?.state)).toEqual(['reachable', 'reachable', 'reachable']);
      expect(reportFor('mail')).toEqual({ state: 'login', problem: HELD_BACK, refusedLoginId: 'M' });
    });

    it('asks nobody because of a new name, folder or mark', async () => {
      const hosts = [using('L', 'web'), using('L', 'db')];
      const { dashboard, reportFor, askedIds } = start(hosts, { web: LOGIN_HELD_BACK, db: LOGIN_HELD_BACK });
      await pass();
      askedIds();
      dashboard.setHosts([{ ...hosts[0], label: 'Umbenannt', group: 'Kunde' }, { ...hosts[1], favorite: true }]);
      await pass(LONG);
      expect(askedIds()).toEqual([]);
      expect(reportFor('web')?.refusedLoginId).toBe('L');
    });

    it('asks again once the host has another login, although that has the same data', async () => {
      const { dashboard, reportFor, askedIds, answers } = start([using('L', 'web')], { web: LOGIN_HELD_BACK });
      await pass();
      askedIds();
      answers.web = undefined;
      dashboard.setHosts([using('M', 'web')]);
      await pass(LONG);
      expect(reportFor('web')?.refusedLoginId).toBeUndefined();
      expect(askedIds()).not.toEqual([]);
    });

    it('leads to the usual login once the login is deleted, and does not send the refused password by itself', async () => {
      const { dashboard, reportFor, askedIds } = start([using('L', 'web')], { web: LOGIN_HELD_BACK });
      await pass();
      askedIds();
      dashboard.setHosts([using(undefined, 'web')]);
      await pass(LONG);
      expect(reportFor('web')).toEqual({ state: 'login', problem: 'Andere Server haben dieses Passwort abgelehnt.' });
      expect(askedIds()).toEqual([]);
    });
  });

  describe('and a refused password', () => {
    // Without contacting the server, the main process answers with one of these.
    it.each([LOGIN_REQUIRED, LOGIN_HELD_BACK])('still says why after a refresh (%s)', async (later) => {
      const { dashboard, reportFor, answers } = start([using('L', 'web')], { web: LOGIN_REJECTED });
      await pass();
      answers.web = later;
      for (let click = 0; click < 2; click++) {
        dashboard.refresh();
        await pass();
        expect(reportFor('web')).toEqual({ state: 'login', problem: REFUSED });
      }
      // Neither does it forget that when the host is saved for another reason.
      dashboard.setHosts([using('L', 'web', { favorite: true })]);
      dashboard.refresh();
      await pass();
      expect(reportFor('web')).toEqual({ state: 'login', problem: REFUSED });
    });

    it('is not sent again to a server that has refused it itself', async () => {
      const { dashboard, askedIds, answers } = start([using('L', 'web')], { web: LOGIN_REJECTED });
      await pass();
      answers.web = LOGIN_HELD_BACK;
      dashboard.refresh();
      await pass();
      askedIds();
      dashboard.loginReleased();
      await pass(LONG);
      expect(askedIds()).toEqual([]);
    });

    it('does not hide what has come after it', async () => {
      const { dashboard, reportFor, answers } = start([using('L', 'web')], { web: LOGIN_REJECTED });
      await pass();
      const after = async (error: string | undefined) => {
        answers.web = error;
        dashboard.refresh();
        await pass();
        return reportFor('web');
      };
      expect(await after('Zeitüberschreitung')).toEqual({ state: 'unreachable', problem: 'Zeitüberschreitung' });
      expect((await after('Der Host-Schlüssel von web.test:22 hat sich geändert.'))?.state).toBe('key');
      expect((await after(undefined))?.state).toBe('reachable');
      // It is right now, so something else is missing.
      expect(await after(LOGIN_REQUIRED)).toEqual({ state: 'login', problem: NEEDS_USER });
    });

    it('is forgotten with another password of the login, also of that of the jump host', async () => {
      const [tor, ziel] = [using('L', 'tor'), using('M', 'ziel', { jumpHostId: 'tor' })];
      const { dashboard, reportFor, answers } = start([tor, ziel], { tor: LOGIN_REJECTED, ziel: jumpHostErrorPrefix(tor) + LOGIN_REJECTED });
      await pass();
      expect([reportFor('tor')?.problem, reportFor('ziel')?.problem]).toEqual([REFUSED, REFUSED]);
      answers.tor = answers.ziel = LOGIN_REQUIRED;
      dashboard.setHosts([{ ...tor, password: 'neu' }, ziel]);
      await pass();
      expect([reportFor('tor')?.problem, reportFor('ziel')?.problem]).toEqual([NEEDS_USER, NEEDS_USER]);
    });
  });

  describe('and a password that was typed for one server', () => {
    const odd = using('L', 'odd');
    const typed: SSHHost = { ...odd, loginId: undefined, password: 'eigen' };
    const wantsOwn = ({ password }: SSHHost) => (password === 'eigen' ? undefined : LOGIN_REJECTED);

    it('uses it for that alone, until the login has another one', async () => {
      const web = using('L', 'web');
      const { dashboard, ask } = start([odd, web], { odd: wantsOwn });
      await pass();
      const passwords = () => Object.fromEntries(ask.mock.calls.splice(0).map(([{ id, password }]) => [id, password]));
      passwords();
      dashboard.accept(typed, status());
      await pass(15_000);
      expect(passwords()).toEqual({ odd: 'eigen', web: 'gemeinsam' });
      dashboard.setHosts([{ ...odd, favorite: true }, web]);
      await pass(15_000);
      expect(passwords()).toEqual({ odd: 'eigen', web: 'gemeinsam' });
      dashboard.setHosts([odd, web].map((host) => ({ ...host, password: 'neu' })));
      await pass();
      expect(passwords()).toEqual({ odd: 'neu', web: 'neu' });
    });

    it('keeps what was typed for the jump host', async () => {
      const [tor, ziel] = [using('L', 'tor'), using('M', 'ziel', { jumpHostId: 'tor' })];
      const { dashboard, ask } = start([tor, ziel], {
        tor: LOGIN_REJECTED, ziel: (host) => (host.jumpSecrets ? undefined : jumpHostErrorPrefix(tor) + LOGIN_REJECTED),
      });
      await pass();
      const jumpSecrets = { tor: { password: 'getippt', server: serverAddress(tor) } };
      dashboard.accept({ ...ziel, jumpSecrets }, status());
      dashboard.setHosts([tor, { ...ziel, label: 'Umbenannt' }]);
      await pass(15_000);
      expect(ask.mock.lastCall?.[0]).toMatchObject({ id: 'ziel', label: 'Umbenannt', jumpSecrets });
    });

    it('does not take it over if the login is for another account by then', async () => {
      const { dashboard, ask, reportFor } = start([{ ...odd, username: 'root' }], { odd: wantsOwn });
      await pass();
      dashboard.accept(typed, status());
      dashboard.refresh();
      await pass();
      expect(reportFor('odd')?.state).toBe('login');
      expect(ask.mock.lastCall?.[0].password).toBe('gemeinsam');
    });

    it.each<[string, (dashboard: ServerDashboard) => void]>([
      ['has worked', () => {}],
      ['has worked and the host was saved again', (dashboard) => dashboard.setHosts([{ ...odd, favorite: true }])],
    ])('does not make the user type it again after it %s', async (_name, change) => {
      const { dashboard } = start([odd], { odd: wantsOwn });
      await pass();
      dashboard.accept(typed, status());
      change(dashboard);
      const sent: (string | undefined)[] = [];
      const ask = vi.fn(async () => null);
      // As `ServerMonitorPanel` does it, e.g. for the logs of a container.
      await connectWithCredentials(dashboard.hostOf('odd')!, async ({ password }) => {
        sent.push(password);
        if (password !== 'eigen') throw new Error(LOGIN_REJECTED);
        return true;
      }, { getHosts: () => [odd], ask, save: async () => {} });
      expect(sent).toEqual(['eigen']);
      expect(ask).not.toHaveBeenCalled();
    });
  });

  it('remembers per account whose login needs the user, and nothing secret', async () => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value) };
    const [web, db] = [using('L', 'web'), using('L', 'db')];
    start([web, db], { web: { neededUser: true }, db: { neededUser: true } }, storedLoginMemory(storage));
    await pass();
    expect([...values.values()].join()).not.toContain('gemeinsam');

    // After a restart; a refusal says nothing about it.
    const { dashboard, ask } = start([web, db], { web: LOGIN_REJECTED, db: LOGIN_HELD_BACK }, storedLoginMemory(storage));
    const known = () => ask.mock.calls.splice(0).map(([{ id }, { neededUserBefore }]) => [id, neededUserBefore]);
    await pass();
    expect(known()).toEqual([['web', true], ['db', true]]);
    // The login gets another user, who is another account, and then the former one again.
    dashboard.setHosts([web, db].map((host) => ({ ...host, username: 'root' })));
    await pass();
    expect(known()).toEqual([['web', false], ['db', false]]);
    dashboard.setHosts([web, db]);
    await pass();
    expect(known()).toEqual([['web', true], ['db', true]]);
  });
});

describe('the dashboard over real connections', () => {
  /** Servers that want `neu`, for a login with the password `alt`. */
  const startServers = async (count: number) => {
    const servers = await Promise.all(Array.from({ length: count }, async (_, index) => {
      const passwords: string[] = [];
      const { port, stop } = await startSshServer({
        auth: (ctx) => {
          if (ctx.method === 'password') passwords.push(ctx.password);
          if (ctx.method === 'password' && ctx.password === 'neu') ctx.accept();
          else ctx.reject(['password']);
        },
      });
      onTestFinished(stop);
      return { passwords, host: testHost(port, { id: `web${index}`, loginId: 'L', password: 'alt' }) };
    }));
    let hosts = servers.map(({ host }) => host);
    const { links } = testLinks(() => hosts, { onLogin: () => dashboard.loginReleased() });
    const dashboard: ServerDashboard = new ServerDashboard({
      ask: async (host) => {
        (await links.connect(host, { automatic: true })).close();
        return status();
      },
      memory: forgetful,
    });
    onTestFinished(() => {
      dashboard.setActive(false);
      links.closeAll();
    });
    dashboard.setHosts(hosts);
    dashboard.setActive(true);
    return {
      dashboard,
      links,
      hosts,
      /** What every server has got so far. */
      passwords: () => servers.map(({ passwords }) => passwords.join()),
      problems: () => hosts.map(({ id }) => dashboard.getReports().get(id)?.problem),
      changePassword: (password: string) => {
        hosts = hosts.map((host) => ({ ...host, password }));
        dashboard.setHosts(hosts);
      },
      states: () => hosts.map(({ id }) => dashboard.getReports().get(id)?.state),
    };
  };

  it('tries a wrong password of the login twice, and the new one everywhere', async () => {
    const { passwords, problems, states, changePassword } = await startServers(6);
    // Whichever is the fastest.
    await soon(() => expect(problems().sort()).toEqual([HELD_BACK, HELD_BACK, HELD_BACK, HELD_BACK, REFUSED, REFUSED]));
    expect(passwords().sort()).toEqual(['', '', '', '', 'alt', 'alt']);
    changePassword('neu');
    await soon(() => expect(new Set(states())).toEqual(new Set(['reachable'])));
    expect(passwords().sort()).toEqual(['alt,neu', 'alt,neu', 'neu', 'neu', 'neu', 'neu']);
  });

  it('still says that the password was held back after a terminal has got the refusal', async () => {
    const { dashboard, links, hosts, problems } = await startServers(3);
    await soon(() => expect(problems().sort()).toEqual([HELD_BACK, REFUSED, REFUSED]));
    const waiting = problems().indexOf(HELD_BACK);
    await expect(links.connect(hosts[waiting])).rejects.toThrow(LOGIN_REJECTED);
    const asked = vi.fn();
    onTestFinished(dashboard.subscribe(asked));
    dashboard.refresh();
    await soon(() => expect(asked).toHaveBeenCalledTimes(3));
    expect(problems()[waiting]).not.toBe(NEEDS_USER);
  });
});
