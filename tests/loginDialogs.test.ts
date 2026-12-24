import { describe, expect, it, vi } from 'vitest';
import type { SSHHost } from '../src/types';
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
});
