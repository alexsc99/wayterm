import React from 'react';
import type { SSHHost } from '../../types';
import { HOST_COLOR_CLASSES, hostName } from '../../utils/hostGroups';
import { ProductionBadge } from '../hosts/ProductionBadge';

/** Name of a server with its colour and the mark of a production server. */
export const HostName: React.FC<{ host: SSHHost }> = ({ host }) => (
  <span className="min-w-0 flex items-center gap-1.5" title={`${host.username}@${host.hostname}:${host.port || 22}`}>
    {host.color && <span aria-hidden="true" className={`w-2 h-2 shrink-0 rounded-full ${HOST_COLOR_CLASSES[host.color].dot}`} />}
    <span className="truncate">{hostName(host)}</span>
    {host.isProduction && <ProductionBadge />}
  </span>
);
