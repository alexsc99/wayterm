import { app, BrowserWindow, dialog, type MessageBoxOptions } from 'electron';
import { createHash, randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { HOST_KEY_UNCONFIRMED } from '../../src/utils/credentials';

interface KnownHostKey {
  hostname: string;
  port: number;
  fingerprint: string;
  algorithm: string;
}

interface Question {
  /** Null if the key is trusted now, otherwise the reason for refusing it. */
  answer: Promise<string | null>;
  /** Tell whether the connections waiting for the answer still exist. */
  waiting: (() => boolean)[];
}

/** Lets a fingerprint wrap anywhere: macOS hyphenates long words, and the hyphen looks like a part of the fingerprint. */
const wrappable = (fingerprint: string): string => [...fingerprint].join('\u200B');

/** Shared trust database for terminal SSH and file transfers. */
export class HostKeyVerifier {
  /** Connections that meet the same key at the same address share one question. */
  private questions = new Map<string, Question>();
  /** Questions follow one another, so no other dialog gets between the two steps for a changed key. */
  private lastQuestion: Promise<unknown> = Promise.resolve();

  constructor(private readonly getWindow: () => BrowserWindow | null) {}

  private readKeys(): KnownHostKey[] {
    const file = path.join(app.getPath('userData'), 'known-host-keys.json');
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const keys: unknown = JSON.parse(raw);
    if (!Array.isArray(keys) || !keys.every((key) => key && typeof key.hostname === 'string' &&
      Number.isInteger(key.port) && typeof key.fingerprint === 'string' && typeof key.algorithm === 'string')) {
      throw new Error('Die Host-Key-Datenbank ist beschädigt.');
    }
    return keys as KnownHostKey[];
  }

  private saveKeys(keys: KnownHostKey[]): void {
    const file = path.join(app.getPath('userData'), 'known-host-keys.json');
    const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(keys, null, 2), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally {
      try { fs.unlinkSync(temporary); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  private findKey(hostname: string, port: number): KnownHostKey | undefined {
    return this.readKeys().find((entry) => entry.hostname === hostname && entry.port === port);
  }

  /** Type of the key stored for this host, so the server can be asked for exactly that one. */
  knownKeyType(hostname: string, port: number): string | undefined {
    try {
      return this.findKey(hostname.trim().toLowerCase(), port)?.algorithm;
    } catch {
      // verify() reports an unreadable database.
      return undefined;
    }
  }

  /**
   * Null if the key is trusted, otherwise the reason for refusing the connection.
   * `automatic`: the user has not asked for this connection, so they are not asked about its key.
   */
  async verify(hostname: string, port: number, key: Buffer, isActive: () => boolean, automatic = false): Promise<string | null> {
    const normalizedHost = hostname.trim().toLowerCase();
    const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
    const length = key.length >= 4 ? key.readUInt32BE(0) : 0;
    const algorithm = length > 0 && length <= key.length - 4 ? key.subarray(4, 4 + length).toString('ascii') : 'unbekannt';
    try {
      // Before any check of the connection: servers also present their key when they renew the session keys later on.
      const known = this.findKey(normalizedHost, port);
      if (known?.fingerprint === fingerprint) return null;
      if (automatic) return known ? `Der Host-Schlüssel von ${hostname}:${port} hat sich geändert. ${HOST_KEY_UNCONFIRMED}` : HOST_KEY_UNCONFIRMED;
      const error = await this.askOnce(`${hostname}:${port}`, { hostname: normalizedHost, port, fingerprint, algorithm }, isActive);
      return error ?? (isActive() ? null : 'Verbindungsaufbau abgebrochen.');
    } catch (error) {
      return `Host-Schlüsselprüfung fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private askOnce(address: string, offered: KnownHostKey, isActive: () => boolean): Promise<string | null> {
    const id = JSON.stringify([offered.hostname, offered.port, offered.fingerprint]);
    let question = this.questions.get(id);
    if (!question) {
      const waiting: Question['waiting'] = [];
      const answer = this.lastQuestion
        .then(() => this.ask(address, offered, () => waiting.some((isWaiting) => isWaiting())))
        .finally(() => this.questions.delete(id));
      this.lastQuestion = answer.catch(() => {});
      question = { answer, waiting };
      this.questions.set(id, question);
    }
    question.waiting.push(isActive);
    return question.answer;
  }

  private async ask(address: string, offered: KnownHostKey, isActive: () => boolean): Promise<string | null> {
    if (!isActive()) return 'Verbindungsaufbau abgebrochen.';
    const known = this.findKey(offered.hostname, offered.port);
    if (known?.fingerprint === offered.fingerprint) return null;
    const refusal = known
      ? `Der Host-Schlüssel von ${address} hat sich geändert. Die Verbindung wurde aus Sicherheitsgründen abgelehnt. Erwartet: ${known.fingerprint}; erhalten: ${offered.fingerprint}.`
      : 'Host-Schlüssel wurde nicht bestätigt.';
    const window = this.getWindow();
    if (!window || window.isDestroyed()) return known ? refusal : 'Host-Schlüssel kann ohne Fenster nicht bestätigt werden.';
    const accepted = known
      ? await this.confirmReplacement(window, address, known, offered)
      : await this.confirm(window, 'Vertrauen und verbinden', {
        type: 'warning', title: 'Unbekannter Host-Schlüssel', message: `Verbindung zu ${address} bestätigen?`,
        detail: `Schlüsseltyp: ${offered.algorithm}\nFingerabdruck: ${wrappable(offered.fingerprint)}\n\nVergleiche den Fingerabdruck über einen vertrauenswürdigen unabhängigen Kanal. Nur bei Übereinstimmung dauerhaft vertrauen.`,
      });
    if (!accepted) return refusal;
    // The answer is about the key, so it counts even if the server has hung up during a long comparison.
    // Re-read before writing: only the entry the user has seen may be replaced.
    const keys = this.readKeys();
    const current = keys.find((entry) => entry.hostname === offered.hostname && entry.port === offered.port);
    if (current?.fingerprint === offered.fingerprint) return null;
    if (current?.fingerprint !== known?.fingerprint) return 'Der Host-Schlüssel hat sich während der Bestätigung geändert.';
    this.saveKeys(current ? keys.map((entry) => (entry === current ? offered : entry)) : [...keys, offered]);
    return null;
  }

  /** Replacing a key takes two decisions, because a changed key may be an attack. */
  private async confirmReplacement(window: BrowserWindow, address: string, known: KnownHostKey, offered: KnownHostKey): Promise<boolean> {
    const formerType = known.algorithm === offered.algorithm ? '' : ` (bisher ${known.algorithm})`;
    return await this.confirm(window, 'Neuen Schlüssel übernehmen …', {
      type: 'error', title: 'Host-Schlüssel geändert', message: `Warnung: Host-Schlüssel von ${address} geändert`,
      detail: [
        `Schlüsseltyp: ${offered.algorithm}${formerType}`,
        `Bisheriger Fingerabdruck:\n${wrappable(known.fingerprint)}`,
        `Neuer Fingerabdruck:\n${wrappable(offered.fingerprint)}`,
        'Das kann ein Angriff sein: Jemand könnte sich als dieser Server ausgeben, um Passwörter und Daten abzufangen. Es kann auch daran liegen, dass der Server neu installiert wurde.',
        'Vergleiche den neuen Fingerabdruck über einen vertrauenswürdigen unabhängigen Kanal. Nur bei Übereinstimmung übernehmen.',
      ].join('\n\n'),
    }) && await this.confirm(window, 'Schlüssel ersetzen', {
      type: 'warning', title: 'Host-Schlüssel ersetzen', message: `Gespeicherten Host-Schlüssel von ${address} ersetzen?`,
      detail: [
        `Neuer Fingerabdruck:\n${wrappable(offered.fingerprint)}`,
        'Für diese Adresse gilt danach dauerhaft der neue Schlüssel. Bestätige das nur, wenn du seinen Fingerabdruck unabhängig geprüft hast.',
      ].join('\n\n'),
    });
  }

  /** Asks a question that Return and Esc never accept. If its window goes away, the answer is no: all later questions wait for it. */
  private async confirm(window: BrowserWindow, accept: string, options: Pick<MessageBoxOptions, 'type' | 'title' | 'message' | 'detail'>): Promise<boolean> {
    let onClosed = (): void => {};
    const closed = new Promise<false>((resolve) => {
      onClosed = () => resolve(false);
      window.once('closed', onClosed);
    });
    const answered = dialog.showMessageBox(window, { ...options, buttons: ['Ablehnen', accept], defaultId: 0, cancelId: 0, noLink: true })
      .then(({ response }) => response === 1);
    try {
      return await Promise.race([answered, closed]) && !window.isDestroyed();
    } finally {
      window.removeListener('closed', onClosed);
    }
  }
}
