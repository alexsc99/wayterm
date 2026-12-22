import { describe, expect, it } from 'vitest';
import { normalizePosixPath, parentPosixPath, resolvePathInput } from '../src/utils/posixPath';

describe('normalizePosixPath', () => {
  it('collapses dots, double slashes and trailing slashes in absolute paths', () => {
    expect(normalizePosixPath('/opt/')).toBe('/opt');
    expect(normalizePosixPath('//opt//app/./bin')).toBe('/opt/app/bin');
    expect(normalizePosixPath('/home/user/../../opt')).toBe('/opt');
    expect(normalizePosixPath('/..')).toBe('/');
    expect(normalizePosixPath('/')).toBe('/');
  });

  it('leaves relative paths for the server to resolve', () => {
    expect(normalizePosixPath('..')).toBe('..');
    expect(normalizePosixPath('logs/')).toBe('logs');
  });
});

describe('parentPosixPath', () => {
  it('walks an absolute path up to the root', () => {
    expect(parentPosixPath('/home/user')).toBe('/home');
    expect(parentPosixPath('/home')).toBe('/');
    expect(parentPosixPath('/')).toBe('/');
  });

  it('keeps climbing from relative paths instead of returning to the start', () => {
    expect(parentPosixPath('.')).toBe('..');
    expect(parentPosixPath('..')).toBe('../..');
    expect(parentPosixPath('logs/app')).toBe('logs');
    expect(parentPosixPath('logs')).toBe('.');
  });
});

describe('resolvePathInput', () => {
  it('takes absolute input as it is', () => {
    expect(resolvePathInput('/home/user', '/opt')).toBe('/opt');
    expect(resolvePathInput('/home/user', ' /opt/app/ ')).toBe('/opt/app');
  });

  it('joins relative input to the current directory', () => {
    expect(resolvePathInput('/home/user', 'logs')).toBe('/home/user/logs');
    expect(resolvePathInput('/home/user', '../other')).toBe('/home/other');
    expect(resolvePathInput('/', 'opt')).toBe('/opt');
    expect(resolvePathInput('.', 'logs')).toBe('logs');
  });

  it('expands ~ only when the home directory is known', () => {
    expect(resolvePathInput('/opt', '~', '/Users/me')).toBe('/Users/me');
    expect(resolvePathInput('/opt', '~/Downloads', '/Users/me')).toBe('/Users/me/Downloads');
    expect(resolvePathInput('/opt', '~/data')).toBe('~/data');
  });

  it('keeps the current directory for empty input', () => {
    expect(resolvePathInput('/opt', '   ')).toBe('/opt');
  });
});
