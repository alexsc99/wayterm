import type { PortForward, TunnelState } from '../types';
import { isLoginCancelled } from './credentials';

/** The forward in the notation of ssh. */
export function describeForward({ type, bindAddress, bindPort, targetHost, targetPort }: PortForward): string {
  const bind = bindAddress && bindAddress !== '127.0.0.1' ? `${bindAddress}:${bindPort}` : String(bindPort);
  if (type === 'dynamic') return `-D ${bind} (SOCKS5)`;
  return `${type === 'local' ? '-L' : '-R'} ${bind} → ${targetHost}:${targetPort}`;
}

export const EXPOSED_FORWARD = 'Für andere Geräte im Netzwerk erreichbar';

/** True if the port is open to more than the computer it is bound on. */
export const isExposed = ({ bindAddress }: PortForward): boolean =>
  !!bindAddress && !/^(127\.|localhost$|\[?::1\]?$)/i.test(bindAddress);

export interface TunnelNotice {
  type: 'error' | 'warning';
  text: string;
}

/** Finds out what the user has to be told about tunnels: failures only, and the same one just once. */
export class TunnelNotices {
  /** Hosts whose tunnel has worked since its last interruption was reported. */
  private working = new Set<string>();
  /** Reported failures of forwards that have not worked since. */
  private reported = new Map<string, string>();

  update(tunnels: TunnelState[]): TunnelNotice[] {
    const notices: TunnelNotice[] = [];
    const working = new Set<string>();
    const reported = new Map<string, string>();
    for (const { hostId, label, status, message = '', forwards } of tunnels) {
      const wasWorking = this.working.has(hostId);
      if (status === 'login' || status === 'failed') {
        if (wasWorking && !isLoginCancelled(message)) {
          notices.push(status === 'login'
            ? { type: 'warning', text: `Tunnel zu „${label}“ unterbrochen. ${message}` }
            : { type: 'error', text: `Tunnel zu „${label}“ unterbrochen: ${message}` });
        }
      } else if (wasWorking || status === 'active') {
        working.add(hostId);
      }
      for (const { forward, state, message: reason = '' } of forwards) {
        const key = `${hostId}:${forward.id}`;
        const former = this.reported.get(key);
        if (state === 'error') {
          if (reason !== former) {
            notices.push({ type: 'error', text: `Weiterleitung fehlgeschlagen (${describeForward(forward)}): ${reason}` });
          }
          reported.set(key, reason);
        } else if (state === 'starting' && former !== undefined) {
          reported.set(key, former);
        }
      }
    }
    this.working = working;
    this.reported = reported;
    return notices;
  }
}
