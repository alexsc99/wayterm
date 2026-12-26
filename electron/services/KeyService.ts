import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { utils } from 'ssh2';
import { SSHKeyFile } from '../../src/types';

/** The passphrase goes through stdin, because other programs can read the arguments of a process. */
function runKeygen(args: string[], passphrase: string): Promise<void> {
  const child = spawn('ssh-keygen', args, {
    // Detached it has no terminal to ask in, and it must not start a program for that either.
    detached: true,
    env: { ...process.env, SSH_ASKPASS_REQUIRE: 'never' },
    stdio: ['pipe', 'ignore', 'pipe']
  });
  let messages = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => { messages += text; });
  // It may end without reading, then the exit code says so.
  child.stdin.on('error', () => {});
  child.stdin.end(`${passphrase}\n${passphrase}\n`);
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      const reason = messages.replace(/^.*passphrase again: /s, '').trim();
      if (code === 0) resolve();
      else reject(new Error(reason || `ssh-keygen wurde beendet (${code ?? signal})`));
    });
  });
}

/**
 * On Windows `ssh-keygen` reads the passphrase from the console only, and it may not be installed. So the key comes
 * from ssh2, in the same format.
 */
async function writeKeyPair(type: 'ed25519' | 'rsa', comment: string, passphrase: string, keyPath: string): Promise<void> {
  const protection = passphrase ? { passphrase, cipher: 'aes256-cbc', rounds: 24 } : {};
  const pair = await new Promise<{ private: string; public: string }>((resolve, reject) => {
    const done = (error: Error | null, keys: { private: string; public: string }) => (error ? reject(error) : resolve(keys));
    if (type === 'rsa') utils.generateKeyPair('rsa', { bits: 4096, comment, ...protection }, done);
    else utils.generateKeyPair('ed25519', { comment, ...protection }, done);
  });
  fs.writeFileSync(keyPath, `${pair.private.trimEnd()}\n`, { mode: 0o600 });
  fs.writeFileSync(`${keyPath}.pub`, `${pair.public.trimEnd()}\n`);
}

/** Whether the key file opens with this passphrase and, unless it is empty, not without it. */
function isProtectedBy(keyPath: string, passphrase: string): boolean {
  const content = fs.readFileSync(keyPath);
  const isOpen = !(utils.parseKey(content) instanceof Error);
  return passphrase ? !isOpen && !(utils.parseKey(content, passphrase) instanceof Error) : isOpen;
}

export class KeyService {
  private static getSshDir(): string {
    const sshDir = path.join(os.homedir(), '.ssh');
    if (!fs.existsSync(sshDir)) {
      try {
        fs.mkdirSync(sshDir, { mode: 0o700, recursive: true });
      } catch (e) {
        console.error('Failed to create ~/.ssh directory:', e);
      }
    }
    return sshDir;
  }

  public static getSshDirPath(): string {
    return this.getSshDir();
  }

  public static listKeys(): SSHKeyFile[] {
    let sshDir: string;
    try {
      sshDir = this.getSshDir();
      if (!fs.existsSync(sshDir)) return [];
    } catch (err) {
      console.warn('Failed to access ~/.ssh directory:', err);
      return [];
    }

    try {
      let files: string[];
      try {
        files = fs.readdirSync(sshDir);
      } catch (err) {
        console.warn('Failed to read ~/.ssh directory (permission denied or inaccessible):', err);
        return [];
      }

      const keys: SSHKeyFile[] = [];

      // Look for candidate key files (exclude config, known_hosts, authorized_keys, *.pub, etc.)
      const NON_KEY_FILES: Record<string, true> = {
        config: true,
        known_hosts: true,
        'known_hosts.old': true,
        authorized_keys: true,
        authorized_keys2: true,
        '.DS_Store': true
      };

      for (const file of files) {
        if (file.endsWith('.pub') || NON_KEY_FILES[file] || file.startsWith('.')) continue;

        const filePath = path.join(sshDir, file);
        try {
          let stat: fs.Stats;
          try {
            stat = fs.statSync(filePath);
          } catch (e) {
            // EACCES or broken symlink
            continue;
          }

          if (!stat.isFile() || stat.size > 512 * 1024) continue;

          let content = '';
          try {
            content = fs.readFileSync(filePath, { encoding: 'utf-8', flag: 'r' });
          } catch (e) {
            // EACCES or unreadable file
            continue;
          }

          const trimmedContent = content.trimStart();
          const head = trimmedContent.slice(0, 512);
          const isPpk =
            trimmedContent.startsWith('PuTTY-User-Key-File-2:') ||
            trimmedContent.startsWith('PuTTY-User-Key-File-3:');
          const isOpenSSHKey = head.includes('-----BEGIN OPENSSH PRIVATE KEY-----');
          const isPemPrivateKey =
            head.includes('-----BEGIN') &&
            (head.includes('PRIVATE KEY-----') || isOpenSSHKey);

          if (!isPemPrivateKey && !isPpk) continue;

          let isEncrypted = false;
          if (isPpk) {
            const encMatch = trimmedContent.match(/^Encryption:\s*([^\r\n]+)/im);
            const encVal = encMatch ? encMatch[1].trim().toLowerCase() : 'none';
            isEncrypted = encVal.length > 0 && encVal !== 'none';
          } else if (isOpenSSHKey) {
            const beginMarker = '-----BEGIN OPENSSH PRIVATE KEY-----';
            const endMarker = '-----END OPENSSH PRIVATE KEY-----';
            const startIdx = trimmedContent.indexOf(beginMarker);
            if (startIdx !== -1) {
              const bodyStart = startIdx + beginMarker.length;
              const endIdx = trimmedContent.indexOf(endMarker, bodyStart);
              const b64Body = (
                endIdx !== -1
                  ? trimmedContent.slice(bodyStart, endIdx)
                  : trimmedContent.slice(bodyStart)
              ).replace(/[\r\n\s]+/g, '');
              const decoded = Buffer.from(b64Body, 'base64');
              const magic = 'openssh-key-v1\0';
              if (
                decoded.length >= magic.length + 4 &&
                decoded.subarray(0, magic.length).toString('ascii') === magic
              ) {
                const cipherLen = decoded.readUInt32BE(magic.length);
                const cipherStart = magic.length + 4;
                if (cipherLen > 0 && cipherLen <= 128 && decoded.length >= cipherStart + cipherLen) {
                  const ciphername = decoded
                    .subarray(cipherStart, cipherStart + cipherLen)
                    .toString('ascii')
                    .trim()
                    .toLowerCase();
                  isEncrypted = ciphername !== 'none';
                }
              }
            }
          } else {
            isEncrypted = head.includes('ENCRYPTED');
          }

          const pubPath = filePath + '.pub';
          let hasPub = false;
          try {
            hasPub = fs.existsSync(pubPath);
          } catch {
            hasPub = false;
          }

          let publicKey: string | undefined = undefined;
          let fingerprint: string | undefined = undefined;

          if (hasPub) {
            try {
              publicKey = fs.readFileSync(pubPath, 'utf-8').trim();
              const parts = publicKey.split(/\s+/);
              if (parts.length >= 2 && parts[1]) {
                const keyBuffer = Buffer.from(parts[1], 'base64');
                if (keyBuffer.length > 0) {
                  const hash = crypto.createHash('sha256').update(keyBuffer).digest('base64').replace(/=+$/, '');
                  fingerprint = `SHA256:${hash}`;
                }
              }
            } catch (e) {
              console.warn(`Could not read or parse public key for ${file}:`, e);
            }
          }

          let keyType = 'other';
          if (isPpk) {
            keyType = 'ppk';
          } else {
            const lowerFile = file.toLowerCase();
            const upperHead = (head + ' ' + (publicKey || '')).toUpperCase();
            if (lowerFile.includes('ed25519') || upperHead.includes('ED25519')) keyType = 'ed25519';
            else if (lowerFile.includes('rsa') || upperHead.includes('RSA')) keyType = 'rsa';
            else if (lowerFile.includes('ecdsa') || upperHead.includes('ECDSA')) keyType = 'ecdsa';
          }

          keys.push({
            name: file,
            path: filePath,
            publicKeyPath: hasPub ? pubPath : undefined,
            type: keyType,
            hasPublic: hasPub,
            publicKey,
            fingerprint,
            isEncrypted
          });
        } catch (e) {
          // Ignore read errors for inaccessible files
          console.warn(`Skipping inaccessible or invalid key file ${file}:`, e);
        }
      }

      return keys;
    } catch (err) {
      console.error('Failed to read ~/.ssh keys:', err);
      return [];
    }
  }

  public static async generateKey(options: {
    name: string;
    type: 'ed25519' | 'rsa';
    comment?: string;
    passphrase?: string;
  }): Promise<SSHKeyFile> {
    const sshDir = this.getSshDir();
    const safeName = options.name.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
    const keyPath = path.join(sshDir, safeName);
    const pubPath = `${keyPath}.pub`;

    const existing = [keyPath, pubPath].find((candidate) => fs.existsSync(candidate));
    if (existing) {
      throw new Error(`Eine Schlüsseldatei mit dem Namen "${path.basename(existing)}" existiert bereits in ~/.ssh!`);
    }

    const comment = options.comment?.trim() || `${options.name}@wayterm`;
    const passphrase = options.passphrase || '';

    // Generate via native ssh-keygen on macOS with argument array to prevent shell injection
    const args: string[] = [];
    if (options.type === 'ed25519') {
      args.push('-t', 'ed25519');
    } else {
      args.push('-t', 'rsa', '-b', '4096');
    }
    args.push('-C', comment);

    // Without a proper answer ssh-keygen makes a key without a passphrase and still reports success. And if the file
    // exists, it takes the passphrase as the answer to whether it may overwrite it. So it works in a folder of its own,
    // which the system tidies up if the app ends in the meantime.
    const draftDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-'));
    try {
      const draftPath = path.join(draftDir, 'key');
      if (process.platform === 'win32') await writeKeyPair(options.type, comment, passphrase, draftPath);
      else await runKeygen([...args, '-f', draftPath], passphrase);
      if (!isProtectedBy(draftPath, passphrase)) {
        throw new Error('Der Schlüssel hat die Passphrase nicht richtig übernommen, vielleicht ist sie zu lang. Es wurde kein Schlüssel angelegt.');
      }
      let isPlaced = false;
      try {
        fs.copyFileSync(draftPath, keyPath, fs.constants.COPYFILE_EXCL);
        isPlaced = true;
        fs.copyFileSync(`${draftPath}.pub`, pubPath, fs.constants.COPYFILE_EXCL);
      } catch (error) {
        // Half a key would only block the name.
        if (isPlaced) fs.rmSync(keyPath);
        const [reason] = (error as Error).message.split(', copyfile');
        throw new Error(`Der Schlüssel lässt sich nicht in ~/.ssh speichern (${reason}).`);
      }
    } finally {
      fs.rmSync(draftDir, { recursive: true, force: true });
    }

    // Ensure strict permissions
    try {
      fs.chmodSync(keyPath, 0o600);
      if (fs.existsSync(pubPath)) {
        fs.chmodSync(pubPath, 0o644);
      }
    } catch (e) {}

    let pubContent: string | undefined = undefined;
    try {
      if (fs.existsSync(pubPath)) {
        pubContent = fs.readFileSync(pubPath, 'utf-8').trim();
      }
    } catch (e) {
      console.warn(`Could not read generated public key at ${pubPath}:`, e);
    }

    let fingerprint: string | undefined = undefined;
    if (pubContent) {
      try {
        const parts = pubContent.split(/\s+/);
        if (parts.length >= 2 && parts[1]) {
          const keyBuffer = Buffer.from(parts[1], 'base64');
          if (keyBuffer.length > 0) {
            const hash = crypto.createHash('sha256').update(keyBuffer).digest('base64').replace(/=+$/, '');
            fingerprint = `SHA256:${hash}`;
          }
        }
      } catch (e) {
        console.warn(`Could not calculate fingerprint for ${pubPath}:`, e);
      }
    }

    return {
      name: safeName,
      path: keyPath,
      publicKeyPath: pubPath,
      type: options.type,
      hasPublic: !!pubContent,
      publicKey: pubContent,
      fingerprint,
      isEncrypted: passphrase.length > 0
    };
  }

  public static deleteKey(keyPath: string): boolean {
    if (!keyPath || typeof keyPath !== 'string') {
      throw new Error('Ungültiger Pfad!');
    }

    const sshDir = path.resolve(this.getSshDir());
    const resolved = path.resolve(keyPath);

    // Prevent deleting ~/.ssh directory itself
    if (resolved === sshDir) {
      throw new Error('Ungültiger Pfad: ~/.ssh Verzeichnis kann nicht gelöscht werden!');
    }

    // Security check: ensure path is strictly inside ~/.ssh
    const relative = path.relative(sshDir, resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Ungültiger Pfad außerhalb von ~/.ssh!');
    }

    // Prevent deleting protected SSH files
    const baseName = path.basename(resolved);
    const PROTECTED_FILES: Record<string, true> = {
      config: true,
      known_hosts: true,
      'known_hosts.old': true,
      authorized_keys: true,
      authorized_keys2: true
    };
    if (PROTECTED_FILES[baseName]) {
      throw new Error(`Geschützte Datei "${baseName}" kann nicht gelöscht werden!`);
    }

    try {
      if (fs.existsSync(resolved)) {
        const stat = fs.lstatSync(resolved);
        if (stat.isDirectory()) {
          throw new Error('Verzeichnisse können nicht gelöscht werden!');
        }
        fs.unlinkSync(resolved);
      }
    } catch (e) {
      console.error(`Failed to delete key file ${resolved}:`, e);
      throw e;
    }

    // When deleting a private key (not a .pub file), also delete its .pub companion if present
    if (!resolved.endsWith('.pub')) {
      const pubPath = `${resolved}.pub`;
      if (fs.existsSync(pubPath)) {
        try {
          const pubStat = fs.lstatSync(pubPath);
          if (!pubStat.isDirectory()) {
            fs.unlinkSync(pubPath);
          }
        } catch (e) {
          console.warn(`Could not delete associated public key ${pubPath}:`, e);
        }
      }
    }

    return true;
  }
}
