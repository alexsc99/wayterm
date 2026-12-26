import { describe, expect, it } from 'vitest';
import {
  commonPermissions,
  hasSpecialBits,
  locksFolder,
  parsePermissionNumber,
  permissionChanges,
  permissionLetters,
  permissionNumber,
  togglePermission,
} from '../src/utils/permissions';

const item = (path: string, permissions: string, more: { isDirectory?: boolean } = {}) => ({
  path,
  permissions,
  isDirectory: false,
  ...more,
});

describe('commonPermissions', () => {
  it('shows the bits of one file', () => {
    expect(commonPermissions([item('a', '640')])).toEqual({ mode: 0o640, mixed: 0 });
    expect(commonPermissions([item('a', '044')])).toEqual({ mode: 0o044, mixed: 0 });
    expect(commonPermissions([item('a', '000')])).toEqual({ mode: 0, mixed: 0 });
  });

  it('separates what differs', () => {
    expect(commonPermissions([item('a', '755'), item('b', '640')])).toEqual({ mode: 0o640, mixed: 0o115 });
    expect(commonPermissions([item('a', '644'), item('b', '644')])).toEqual({ mode: 0o644, mixed: 0 });
  });

  it('leaves setuid, setgid and sticky to the server', () => {
    expect(commonPermissions([item('a', '2755'), item('b', '755')])).toEqual({ mode: 0o755, mixed: 0 });
    expect([item('a', '2755'), item('b', '1777'), item('c', '777')].map(hasSpecialBits)).toEqual([true, true, false]);
    expect(permissionChanges([item('a', '4755')], { mode: 0o700, mixed: 0o055 })).toEqual([{ mode: 0o755, paths: ['a'] }]);
  });
});

describe('checkboxes and number', () => {
  it('turns single bits', () => {
    expect(togglePermission({ mode: 0o644, mixed: 0 }, 0o100)).toEqual({ mode: 0o744, mixed: 0 });
    expect(togglePermission({ mode: 0o744, mixed: 0 }, 0o100)).toEqual({ mode: 0o644, mixed: 0 });
  });

  it('checks a bit that differs, and then goes on as usual', () => {
    const checked = togglePermission({ mode: 0o600, mixed: 0o044 }, 0o040);
    expect(checked).toEqual({ mode: 0o640, mixed: 0o004 });
    expect(togglePermission(checked, 0o040)).toEqual({ mode: 0o600, mixed: 0o004 });
  });

  it('writes the number only if it is certain', () => {
    expect(permissionNumber({ mode: 0o644, mixed: 0 })).toBe('644');
    expect(permissionNumber({ mode: 0o7, mixed: 0 })).toBe('007');
    expect(permissionNumber({ mode: 0o644, mixed: 0o1 })).toBe('');
  });

  it('reads complete numbers only', () => {
    expect(parsePermissionNumber('750')).toBe(0o750);
    expect(parsePermissionNumber(' 0644 ')).toBe(0o644);
    expect(parsePermissionNumber('000')).toBe(0);
    for (const text of ['', '7', '75', '758', '1755', '00644', '-75', '7.5', 'rwx']) expect(parsePermissionNumber(text)).toBeNull();
  });

  it('writes letters', () => {
    expect(permissionLetters({ mode: 0o754, mixed: 0 })).toBe('rwxr-xr--');
    expect(permissionLetters({ mode: 0o600, mixed: 0o044 })).toBe('rw-?--?--');
  });
});

describe('permissionChanges', () => {
  const files = [item('a', '755'), item('b', '640'), item('c', '600')];

  it('gives all files the same mode if everything is decided', () => {
    expect(permissionChanges(files, { mode: 0o644, mixed: 0 })).toEqual([{ mode: 0o644, paths: ['a', 'b', 'c'] }]);
  });

  it('leaves alone what the user has not decided', () => {
    const choice = togglePermission(commonPermissions(files), 0o004);
    expect(permissionChanges(files, choice)).toEqual([
      { mode: 0o755, paths: ['a'] },
      { mode: 0o644, paths: ['b'] },
      { mode: 0o604, paths: ['c'] },
    ]);
  });

});

describe('locksFolder', () => {
  const folder = item('dir', '755', { isDirectory: true });

  it('warns about folders their owner cannot open', () => {
    expect(locksFolder([folder], { mode: 0o644, mixed: 0 })).toBe(true);
    expect(locksFolder([folder], { mode: 0o700, mixed: 0 })).toBe(false);
    expect(locksFolder([item('a', '755')], { mode: 0o644, mixed: 0 })).toBe(false);
  });

  it('looks at the own bits of each folder if they differ', () => {
    const files = [item('a', '644'), folder];
    expect(locksFolder(files, commonPermissions(files))).toBe(false);
    expect(locksFolder([...files, item('locked', '600', { isDirectory: true })], commonPermissions(files))).toBe(true);
  });
});
