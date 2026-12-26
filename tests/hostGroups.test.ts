import { describe, expect, it } from 'vitest';
import type { SSHHost } from '../src/types';
import { HostChanges } from '../src/utils/hostChanges';
import { applyHostEdit, cleanGroupName, findGroup, moveGroup, patchHost, suggestGroups } from '../src/utils/hostEdit';
import { filterChoices, filterHosts } from '../src/utils/hostFilter';
import { forgetMissingGroups, groupHosts, groupNames } from '../src/utils/hostGroups';
import { testHost } from './helpers/sshTestServer';

const host = (label: string, overrides: Partial<SSHHost> = {}): SSHHost => testHost(22, { id: label, label, ...overrides });

const labels = (hosts: readonly SSHHost[]): (string | undefined)[] => hosts.map(({ label }) => label);

describe('groups of the host list', () => {
  it('sorts groups and hosts by name, favourites first and hosts without a group last', () => {
    const groups = groupHosts([
      host('lose'),
      host('web10', { group: 'Web' }),
      host('web2', { group: 'Web' }),
      host('zebra', { group: 'Web', favorite: true }),
      host('db', { group: 'änderbar' }),
      host('nas', { group: 'Büro' }),
    ]);
    expect(groups.map(({ name, hosts }) => [name, ...labels(hosts)])).toEqual([
      ['änderbar', 'db'],
      ['Büro', 'nas'],
      ['Web', 'zebra', 'web2', 'web10'],
      ['', 'lose'],
    ]);
  });

  it('names only real groups and leaves the given list as it is', () => {
    const hosts = [host('b'), host('a'), host('c', { group: 'Web' })];
    expect(groupNames(hosts)).toEqual(['Web']);
    expect(groupNames([])).toEqual([]);
    expect(groupHosts([])).toEqual([]);
    expect(labels(hosts)).toEqual(['b', 'a', 'c']);
  });

  it('forgets closed groups that are gone, also that of the hosts without one', () => {
    const closed = new Set(['Web', 'Alt', '']);
    forgetMissingGroups(closed, [host('a', { group: 'Web' }), host('b')]);
    expect([...closed]).toEqual(['Web', '']);
    forgetMissingGroups(closed, [host('a', { group: 'web' })]);
    expect([...closed]).toEqual([]);
  });
});

describe('names of groups', () => {
  it('finds the group that is meant', () => {
    const groups = ['Web', 'web', 'Büro Süd'];
    expect(findGroup(' web ', groups)).toBe('web');
    expect(findGroup('WEB', groups)).toBe('Web');
    expect(findGroup('büro   süd', groups)).toBe('Büro Süd');
    expect(findGroup('Bu\u0308ro Su\u0308d', groups)).toBe('Büro Süd');
    expect(findGroup('Buro Sud', groups)).toBeUndefined();
    expect(findGroup('  ', groups)).toBeUndefined();
    expect(cleanGroupName('  Kunde \t Müller ')).toBe('Kunde Müller');
  });

  it('suggests all of them until something else is typed', () => {
    const groups = ['Büro', 'Web', 'Webshop'];
    expect(suggestGroups('', groups)).toEqual(groups);
    expect(suggestGroups('web', groups)).toEqual(groups);
    expect(suggestGroups('we', groups)).toEqual(['Web', 'Webshop']);
    expect(suggestGroups('neu', groups)).toEqual([]);
  });
});

describe('changing hosts', () => {
  it('moves the hosts of one group only, with everything they have', () => {
    const web = host('web', { group: 'Web', password: 'geheim', color: 'lime', startupCommand: 'htop' });
    const hosts = [web, host('db', { group: 'web' }), host('lose')];
    expect(moveGroup(hosts, 'Web', 'Shop')).toEqual([{ ...web, group: 'Shop' }]);
    expect(moveGroup(hosts, 'Web', undefined)).toEqual([{ ...web, group: undefined }]);
    expect(moveGroup(hosts, 'Fehlt', 'Shop')).toEqual([]);
    expect(web.group).toBe('Web');
  });

  it('patches one host or none', () => {
    const hosts = [host('a', { favorite: true }), host('b')];
    const toggle = ({ favorite }: SSHHost) => ({ favorite: !favorite });
    expect(patchHost(hosts, 'a', toggle)).toEqual([{ ...hosts[0], favorite: false }]);
    expect(patchHost(hosts, 'gelöscht', toggle)).toEqual([]);
  });

  it('keeps fields without a place in the form and those that were changed meanwhile', () => {
    const opened = host('web', { password: undefined, group: 'Web', portForwards: [], ...{ unknownField: 'bleibt' } });
    const saved = { ...opened, password: 'beim Anmelden gespeichert', favorite: true };
    const edited = { ...opened, password: '', hostname: 'neu.example', group: undefined, portForwards: undefined, color: 'rose' as const };
    expect(applyHostEdit(saved, opened, edited)).toEqual({ ...saved, hostname: 'neu.example', group: undefined, color: 'rose' });
  });

  it('takes over what was removed in the form', () => {
    const opened = host('web', { password: 'alt', isProduction: true, portForwards: [{ id: '1', type: 'dynamic', bindPort: 1080 }] });
    const edited = { ...opened, password: '', isProduction: undefined, portForwards: undefined };
    expect(applyHostEdit(opened, opened, edited)).toEqual(edited);
  });
});

describe('saving changes one after the other', () => {
  const setFavorite = (hosts: readonly SSHHost[]) => patchHost(hosts, 'a', ({ favorite }) => ({ favorite: !favorite }));
  const setGroup = (hosts: readonly SSHHost[]) => patchHost(hosts, 'a', () => ({ group: 'Web' }));

  it('starts from the result of the change before', async () => {
    const changes = new HostChanges([host('a'), host('b')]);
    const written: SSHHost[][] = [];
    const save = async (changed: SSHHost[]) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      written.push(changed);
      return true;
    };
    await Promise.all([changes.apply(setFavorite, save), changes.apply(setGroup, save), changes.apply(setFavorite, save)]);
    expect(written.map(([{ favorite, group }]) => [favorite, group])).toEqual([[true, undefined], [true, 'Web'], [false, 'Web']]);
  });

  it('forgets a change that could not be saved and goes on', async () => {
    const changes = new HostChanges([host('a')]);
    const written: SSHHost[] = [];
    const save = async ([changed]: SSHHost[]) => {
      written.push(changed);
      return true;
    };
    expect(await changes.apply(setFavorite, async () => false)).toBe(false);
    await expect(changes.apply(setFavorite, () => Promise.reject(new Error('kaputt')))).rejects.toThrow('kaputt');
    expect(await changes.apply(setGroup, save)).toBe(true);
    expect(written).toEqual([{ ...host('a'), group: 'Web' }]);
  });

  it('uses the hosts it was told last and does not save without a change', async () => {
    const changes = new HostChanges([host('a')]);
    changes.update([host('b')]);
    const save = () => Promise.reject(new Error('nothing to save'));
    expect(await changes.apply(setFavorite, save)).toBe(true);
  });
});

describe('search and filters', () => {
  const hosts = [
    host('Shop', { hostname: 'shop.example', group: 'Kunde Müller', favorite: true }),
    host('Datenbank', { hostname: '10.0.0.5', port: 2222, username: 'postgres', authType: 'key', isProduction: true }),
  ];

  it.each([
    ['müller', ['Shop']],
    [' SHOP.example ', ['Shop']],
    ['2222', ['Datenbank']],
    ['postgres', ['Datenbank']],
    ['', ['Shop', 'Datenbank']],
    ['gibt es nicht', []],
  ])('finds %j', (query, found) => {
    expect(labels(filterHosts(hosts, 'all', query))).toEqual(found);
  });

  it('combines filter and search', () => {
    expect(labels(filterHosts(hosts, 'favorite', ''))).toEqual(['Shop']);
    expect(labels(filterHosts(hosts, 'production', ''))).toEqual(['Datenbank']);
    expect(filterHosts(hosts, 'production', 'shop')).toEqual([]);
  });

  it('offers favourites and production servers only if there are any', () => {
    const counts = (list: SSHHost[]) => Object.fromEntries(filterChoices(list).map(({ id, count }) => [id, count]));
    expect(counts(hosts)).toEqual({ all: 2, favorite: 1, production: 1, key: 1, password: 1, port22: 1, customPort: 1 });
    expect(counts([host('a')])).toEqual({ all: 1, key: 0, password: 1, port22: 1, customPort: 0 });
  });
});
