import { describe, expect, it, vi } from 'vitest';
import type { SavedLogin, SSHHost } from '../src/types';
import type { SecretRequest } from '../src/utils/credentials';
import { pickDialog, SecretRequests } from '../src/utils/loginDialogs';

describe('pickDialog', () => {
  const asking = (key: string) => ({ key, needsAnswer: true });
  const waiting = (key: string) => ({ key, needsAnswer: false });

  it('does not put another dialog in front of the one that is being filled in', () => {
    expect(pickDialog('b', [asking('a'), asking('b'), asking('c')])?.key).toBe('b');
  });

  it('prefers a dialog that needs an answer to one that waits for the server', () => {
    expect(pickDialog('a', [waiting('a'), asking('b')])?.key).toBe('b');
    expect(pickDialog('b', [waiting('a'), waiting('b')])?.key).toBe('b');
  });

  it('goes on with the next one when the shown one is gone', () => {
    expect(pickDialog('a', [asking('b'), asking('c')])?.key).toBe('b');
    expect(pickDialog('a', [])).toBeUndefined();
  });
});

describe('SecretRequests', () => {
  const host: SSHHost = { id: 'a', label: 'A', hostname: 'a.example', port: 22, username: 'anna', authType: 'password', createdAt: 0 };
  const passwordOf = (changes: Partial<SSHHost> = {}): SecretRequest => {
    const changed = { ...host, ...changes };
    return { host: changed, target: changed, kind: 'password', rejected: false };
  };
  const create = () => {
    const open = vi.fn<(open: { id: number; request: SecretRequest }[]) => void>();
    return { requests: new SecretRequests(open), shown: () => open.mock.lastCall?.[0] ?? [] };
  };

  it('asks once for a password that several connections need', async () => {
    const { requests, shown } = create();
    const answers = [requests.ask(passwordOf()), requests.ask(passwordOf())];
    expect(shown()).toHaveLength(1);
    requests.answer(shown()[0].id, { secret: 'geheim', save: false });
    expect(await Promise.all(answers)).toEqual([{ secret: 'geheim', save: false }, { secret: 'geheim', save: false }]);
    expect(shown()).toEqual([]);
  });

  it('asks separately if the secret is for another account, server or key', () => {
    const { requests, shown } = create();
    void requests.ask(passwordOf());
    void requests.ask(passwordOf({ username: 'root' }));
    void requests.ask(passwordOf({ hostname: 'b.example' }));
    void requests.ask({ ...passwordOf(), kind: 'passphrase' });
    expect(shown()).toHaveLength(4);
  });

  it('keeps the question until the last connection that needs it is gone', async () => {
    const { requests, shown } = create();
    const tabs = [new AbortController(), new AbortController()];
    const answers = tabs.map(({ signal }) => requests.ask(passwordOf(), signal));
    tabs[0].abort();
    expect(await answers[0]).toBeNull();
    expect(shown()).toHaveLength(1);
    tabs[1].abort();
    expect(await answers[1]).toBeNull();
    expect(shown()).toEqual([]);
    // The server has refused the password just after the tab was closed.
    expect(await requests.ask(passwordOf(), tabs[1].signal)).toBeNull();
    expect(shown()).toEqual([]);
  });

  describe('about a login that hosts share', () => {
    const login: SavedLogin = { id: 'L', name: 'Web', username: 'anna', authType: 'password', hasSecret: true, createdAt: 0 };
    const about = (id: string, changes: Partial<SecretRequest> = {}): SecretRequest =>
      ({ ...passwordOf({ id, hostname: `${id}.example`, loginId: 'L', password: 'alt' }), login, storedSecret: 'alt', ...changes });
    const saved = (id: string, changes: Partial<SSHHost> = {}): SSHHost => ({ ...about(id).host, ...changes });
    const ids = (questions: { request: SecretRequest }[]): string[] => questions.map(({ request }) => request.host.id);

    it('wait while an answer for one of them is being tried, however many connections do that', async () => {
      const { requests, shown } = create();
      const answers = [requests.ask(about('a')), requests.ask(about('b')), requests.ask(passwordOf({ id: 'c', hostname: 'c.example' }))];
      requests.answer(shown()[0].id, { secret: 'neu', save: false });
      const releases = [requests.hold('L'), requests.hold('L')];
      expect(ids(shown())).toEqual(['c']);
      releases[0]();
      expect(ids(shown())).toEqual(['c']);
      releases[1]();
      expect(ids(shown())).toEqual(['b', 'c']);
      expect(await answers[0]).toEqual({ secret: 'neu', save: false });
    });

    it('do not wait for a server that takes long to judge the answer', () => {
      vi.useFakeTimers();
      const { requests, shown } = create();
      void requests.ask(about('b'));
      const releases = [requests.hold('L'), requests.hold('L')];
      releases[0]();
      releases[0]();
      vi.advanceTimersByTime(7999);
      expect(ids(shown())).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(ids(shown())).toEqual(['b']);
      // It has been released already, and this must not end what somebody else holds.
      requests.hold('L');
      releases[1]();
      expect(ids(shown())).toEqual([]);
      vi.useRealTimers();
    });

    it('come first if the user has mistyped something', () => {
      const { requests, shown } = create();
      void requests.ask(about('a'));
      void requests.ask(about('b', { isRepeated: true }));
      expect(ids(shown())).toEqual(['b', 'a']);
    });

    it('are answered by what was saved, but not by anything else that is', async () => {
      const { requests, shown } = create();
      const answer = requests.ask(about('a'));
      requests.hostsChanged([saved('a', { favorite: true }), saved('b', { password: 'neu' })]);
      requests.hostsChanged([saved('a', { password: 'neu', loginId: 'M' })]);
      requests.hostsChanged([saved('a', { password: undefined })]);
      expect(ids(shown())).toEqual(['a']);
      requests.hostsChanged([saved('a', { password: 'neu' })]);
      expect(await answer).toBe('stored');
    });

    it('are answered if a password was held back and is right after all', async () => {
      const { requests, shown } = create();
      const answers = [requests.ask(about('a', { isHeldBack: true })), requests.ask(about('b')), requests.ask(about('c', { isHeldBack: true }))];
      requests.hostsChanged([saved('a'), saved('b')], 'M');
      expect(ids(shown())).toEqual(['a', 'b', 'c']);
      requests.hostsChanged([saved('a'), saved('b')], 'L');
      expect(await answers[0]).toBe('stored');
      requests.loginReleased();
      expect(await answers[2]).toBe('stored');
      expect(ids(shown())).toEqual(['b']);
    });

    it('stay as they are once the user has begun to type', async () => {
      const { requests, shown } = create();
      const answer = requests.ask(about('a', { isHeldBack: true }));
      requests.touch(shown()[0].id);
      requests.loginReleased();
      requests.hostsChanged([saved('a', { password: 'neu' })], 'L');
      expect(ids(shown())).toEqual(['a']);
      requests.answer(shown()[0].id, { secret: 'getippt', save: 'login' });
      expect(await answer).toEqual({ secret: 'getippt', save: 'login' });
    });
  });
});
