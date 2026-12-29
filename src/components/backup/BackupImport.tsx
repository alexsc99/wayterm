import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertTriangle, FileJson } from 'lucide-react';
import type { SavedLogin, SSHHost } from '../../types';
import type { BackupApplyOptions, BackupPreview } from '../../types/backup';
import {
  compareLogins, countHosts, describeSettings, describeWay, differences, findSettingsRisks, hostActions, loginDifferences, planImport, readSettings,
  type AskingHost, type HostAction, type ImportOptions, type ImportPlan, type SettingsRisk,
} from '../../utils/backup';
import { serverAddress } from '../../utils/credentials';
import { hostName } from '../../utils/hostGroups';
import { unambiguousText } from '../../utils/unambiguousText';
import { ProductionBadge } from '../hosts/ProductionBadge';
import { PasswordField } from './PasswordField';
import { SYSTEM_WORDS } from '../../utils/platform';

export interface ImportChoice extends Pick<BackupApplyOptions, 'onConflict' | 'mayUseMyLogins'> {
  password: string;
  withSettings: boolean;
}

interface BackupImportProps {
  preview: BackupPreview;
  /** Hosts and logins that are saved now. */
  hosts: SSHHost[];
  logins: SavedLogin[];
  /** Why the last attempt has failed. */
  error: string | null;
  onBack: () => void;
  onImport: (choice: ImportChoice) => void;
}

const ACTION_NAMES: Readonly<Record<HostAction['kind'], string>> = {
  proxy: `Läuft beim Verbinden auf ${SYSTEM_WORDS.thisComputer}:`,
  startup: 'Wird in jeder neuen Sitzung auf dem Server eingegeben:',
  forward: 'Port-Weiterleitung, startet mit dem ersten Terminal:',
  agent: 'Der Server darf deinen ssh-agent benutzen.',
};

const CONFLICT_CHOICES = [
  { value: 'keep', label: 'Meine behalten' },
  { value: 'replace', label: 'Durch die Fassung der Datei ersetzen' },
] as const;

function describeOrigin({ createdAt, appVersion }: BackupPreview): string {
  const date = createdAt ? `Gesichert am ${new Date(createdAt).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' })}` : 'Datum unbekannt';
  return appVersion ? `${date} mit Wayterm ${appVersion}` : date;
}

interface ListedHost {
  host: SSHHost;
  isNew: boolean;
  detail: string;
}

const HostTitle: React.FC<Pick<ListedHost, 'host' | 'isNew'>> = ({ host, isNew }) => (
  <div className="flex items-center gap-2 min-w-0">
    <span className="min-w-0 truncate font-medium text-zinc-200" title={unambiguousText(hostName(host))}>{unambiguousText(hostName(host))}</span>
    {host.isProduction && <ProductionBadge />}
    <span className={`ml-auto shrink-0 text-[11px] ${isNew ? 'text-emerald-300' : 'text-amber-300'}`}>{isNew ? 'neu' : 'anders'}</span>
  </div>
);

const LIST_CLASSES = 'overflow-y-auto rounded-lg bg-zinc-950 border border-zinc-800 p-2.5 text-xs';

/** The hosts of the file that are new or different. Memoized: there can be thousands, and the dialog has a text field. */
const HostList = React.memo<{ listed: ListedHost[] }>(({ listed }) => (
  <ul tabIndex={0} aria-label="Neue und andere Hosts der Datei" className={`max-h-36 space-y-1.5 ${LIST_CLASSES}`}>
    {listed.map(({ host, isNew, detail }) => (
      <li key={host.id}>
        <HostTitle host={host} isNew={isNew} />
        <p className="truncate text-[11px] text-zinc-500" title={detail}>{detail}</p>
      </li>
    ))}
  </ul>
));

const Warning: React.FC<{ title: React.ReactNode; hint: string; children: React.ReactNode }> = ({ title, hint, children }) => {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 space-y-2">
      <h4 id={headingId} className="flex items-start gap-2 text-xs font-semibold text-amber-300">
        <AlertTriangle className="w-4 h-4 shrink-0" />
        {title}
      </h4>
      <p className="text-xs text-zinc-300">{hint}</p>
      <ul tabIndex={0} aria-labelledby={headingId} className={`max-h-48 space-y-2.5 ${LIST_CLASSES}`}>{children}</ul>
    </section>
  );
};

const FileText: React.FC<{ text: string }> = ({ text }) => (
  <pre className="font-mono text-[11px] text-zinc-200 whitespace-pre-wrap break-all select-text">{unambiguousText(text)}</pre>
);

/** All that these hosts do without being asked, whatever the user chooses for hosts that differ. */
const ActionWarning = React.memo<{ listed: ListedHost[] }>(({ listed }) => {
  const active = listed.filter(({ host }) => hostActions(host).length > 0);
  if (active.length === 0) return null;
  return (
    <Warning
      title={`${countHosts(active.length)} der Datei ${active.length === 1 ? 'bringt' : 'bringen'} Befehle oder Weiterleitungen mit`}
      hint="Sie wirken von selbst, sobald du dich verbindest. Importiere die Datei nur, wenn du sie kennst."
    >
      {active.map(({ host, isNew }) => (
        <li key={host.id} className="space-y-1">
          <HostTitle host={host} isNew={isNew} />
          {hostActions(host).map(({ kind, text }, index) => (
            <div key={index}>
              <p className="text-[11px] text-zinc-500">{ACTION_NAMES[kind]}</p>
              {text && <FileText text={text} />}
            </div>
          ))}
        </li>
      ))}
    </Warning>
  );
});

const SettingsWarning = React.memo<{ risks: SettingsRisk[] }>(({ risks }) => (
  <Warning title="Die Einstellungen der Datei ändern Wichtiges" hint="Übernimm sie nur, wenn du das willst.">
    {risks.map(({ text, detail }, index) => (
      <li key={index}>
        <p className="text-[11px] text-zinc-400 break-words">{unambiguousText(text)}</p>
        {detail && <FileText text={detail} />}
      </li>
    ))}
  </Warning>
));

const AskingList = React.memo<{ asking: AskingHost[]; logins: SavedLogin[] }>(({ asking, logins }) => (
  <ul tabIndex={0} aria-label="Hosts, die meine Zugangsdaten benutzen würden" className={`max-h-28 space-y-1.5 ${LIST_CLASSES}`}>
    {asking.map((entry) => (
      <li key={entry.host.id}>
        <span className="block truncate font-medium text-zinc-200">{unambiguousText(hostName(entry.host))}</span>
        {/* Never cut off: the end may be what the user has to know. */}
        <span className="block break-all text-[11px] text-zinc-400">{unambiguousText(describeWay(entry))}</span>
        <span className="block truncate text-[11px] text-zinc-500">{logins.find(({ id }) => id === entry.host.loginId)?.name}</span>
      </li>
    ))}
  </ul>
));

/** What an import of the chosen file would do, and what the user can decide about it. */
export const BackupImport: React.FC<BackupImportProps> = ({ preview, hosts, logins, error, onBack, onImport }) => {
  const hostsHeadingId = useId();
  const loginsHeadingId = useId();
  const passwordHintId = useId();
  const passwordRef = useRef<HTMLInputElement>(null);
  const [onConflict, setOnConflict] = useState<ImportChoice['onConflict']>('keep');
  const [withSettings, setWithSettings] = useState(true);
  const [password, setPassword] = useState('');
  const [mayUseMyLogins, setMayUseMyLogins] = useState(false);
  const hasPassword = password !== '';

  const planFor = useCallback((choice: Pick<ImportOptions, 'isReplacing' | 'mayUseMyLogins'>): ImportPlan => planImport({
    fileHosts: preview.hosts, fileLogins: preview.logins, savedHosts: hosts, savedLogins: logins, ...choice,
    hasFileSecret: (loginId) => hasPassword && preview.logins.some(({ id, hasSecret }) => id === loginId && hasSecret),
  }), [preview, hosts, logins, hasPassword]);
  const { listed, added, changed, same, duplicates, asking, losingJumpHost } = useMemo(() => {
    const isReplacing = onConflict === 'replace';
    const { added, duplicates, asking, withoutJumpHost } = planFor({ isReplacing, mayUseMyLogins });
    // Hosts differ whatever is chosen: otherwise nobody would see what the import could do with the consent of the user.
    const others = planFor({ isReplacing: true, mayUseMyLogins: true });
    const listed: ListedHost[] = [
      ...added.map((host) => ({ host, isNew: true, detail: unambiguousText(serverAddress(host)) })),
      ...others.changed.map(({ mine, theirs }) => ({
        host: theirs,
        isNew: false,
        detail: `Unterschiede: ${differences(mine, theirs).join(', ')}`,
      })),
    ];
    const losingJumpHost = listed.filter(({ host, isNew }) => (isNew ? withoutJumpHost.has(host) : isReplacing && others.withoutJumpHost.has(host)));
    return { listed, added, changed: others.changed, same: others.same, duplicates, asking, losingJumpHost };
  }, [planFor, onConflict, mayUseMyLogins]);
  const loginComparison = useMemo(() => compareLogins(preview.logins, logins), [preview.logins, logins]);
  const listedLogins = [
    ...loginComparison.added.map((login) => ({ login, isNew: true, detail: `Benutzer ${unambiguousText(login.username)}` })),
    ...loginComparison.changed.map(({ mine, theirs }) => ({
      login: theirs, isNew: false, detail: `Unterschiede: ${loginDifferences(mine, theirs).join(', ')}`,
    })),
  ];
  const conflicts = [
    changed.length > 0 ? 'Hosts' : null, loginComparison.changed.length > 0 ? 'Zugangsdaten' : null,
  ].filter((what) => what !== null).join(' und ');
  const sendsPassword = asking.some(({ host }) =>
    logins.some(({ id, authType, hasSecret }) => id === host.loginId && authType === 'password' && hasSecret));
  const settings = describeSettings(preview.settings);
  const risks = useMemo(() => findSettingsRisks(readSettings(localStorage), preview.settings), [preview.settings]);
  const notes = [
    preview.skipped > 0 &&
      `${preview.skipped} ${preview.skipped === 1 ? 'Eintrag ist' : 'Einträge sind'} unvollständig oder doppelt und ${preview.skipped === 1 ? 'wird' : 'werden'} ausgelassen.`,
    duplicates.length > 0 &&
      `Zu ${duplicates.length === 1 ? 'einem neuen Host' : `${duplicates.length} neuen Hosts`} gibt es hier schon einen Eintrag mit gleicher Adresse und gleichem Benutzer. Er bleibt daneben bestehen.`,
    losingJumpHost.length > 0 &&
      `Der Jump-Host fehlt bei: ${losingJumpHost.map(({ host }) => unambiguousText(hostName(host))).join(', ')}. Nach dem Import verbindet sich Wayterm dort direkt.`,
  ].filter((note) => note !== false);

  // Usually the password is wrong.
  useEffect(() => {
    if (error) passwordRef.current?.focus();
  }, [error]);

  return (
    <form
      className="min-h-0 flex-1 flex flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        onImport({ onConflict, password, withSettings: withSettings && settings.length > 0, mayUseMyLogins });
      }}
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-4">
        <div className="flex items-center gap-2.5">
          <FileJson className="w-5 h-5 shrink-0 text-blue-400" />
          <div className="min-w-0">
            <p className="truncate text-xs font-medium text-zinc-200" title={preview.fileName}>{preview.fileName}</p>
            <p className="text-[11px] text-zinc-500">{describeOrigin(preview)}</p>
          </div>
        </div>

        <ActionWarning listed={listed} />

        <section aria-labelledby={hostsHeadingId} className="space-y-2">
          <h4 id={hostsHeadingId} className="text-xs font-semibold text-zinc-100">Hosts</h4>
          <p className="text-xs text-zinc-300">
            {preview.hosts.length === 0
              ? 'Die Datei enthält keine Hosts.'
              : `${added.length} neu, ${changed.length} anders als hier, ${same.length} gleich`}
          </p>
          {listed.length > 0 && <HostList listed={listed} />}
          {notes.map((note) => (
            <p key={note} className="max-h-24 overflow-y-auto text-[11px] text-amber-300 break-words">{note}</p>
          ))}
        </section>

        {preview.logins.length > 0 && (
          <section aria-labelledby={loginsHeadingId} className="space-y-2">
            <h4 id={loginsHeadingId} className="text-xs font-semibold text-zinc-100">Zugangsdaten</h4>
            <p className="text-xs text-zinc-300">
              {loginComparison.added.length} neu, {loginComparison.changed.length} anders als hier, {loginComparison.same.length} gleich
            </p>
            {listedLogins.length > 0 && (
              <ul tabIndex={0} aria-label="Neue und andere Zugangsdaten der Datei" className={`max-h-28 space-y-1.5 ${LIST_CLASSES}`}>
                {listedLogins.map(({ login, isNew, detail }) => (
                  <li key={login.id}>
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="min-w-0 truncate font-medium text-zinc-200">{unambiguousText(login.name)}</span>
                      <span className={`ml-auto shrink-0 text-[11px] ${isNew ? 'text-emerald-300' : 'text-amber-300'}`}>{isNew ? 'neu' : 'anders'}</span>
                    </div>
                    <p className="truncate text-[11px] text-zinc-500" title={detail}>{detail}</p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {conflicts && (
          <fieldset className="space-y-1.5">
            <legend className="text-xs text-zinc-400 mb-1.5">{conflicts}, die hier anders sind:</legend>
            {CONFLICT_CHOICES.map(({ value, label }) => (
              <label key={value} className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
                <input
                  type="radio"
                  name="backup-conflict"
                  checked={onConflict === value}
                  onChange={() => {
                    setOnConflict(value);
                    // It was for other hosts.
                    setMayUseMyLogins(false);
                  }}
                  className="accent-blue-500"
                />
                {label}
              </label>
            ))}
          </fieldset>
        )}

        {asking.length > 0 && (
          <section className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 space-y-2">
            <label className="flex items-start gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={mayUseMyLogins}
                onChange={(e) => setMayUseMyLogins(e.target.checked)}
                className="mt-0.5 accent-blue-500"
              />
              <span className="space-y-1 text-xs text-zinc-300">
                <span className="block font-semibold text-amber-300">
                  {asking.length === 1 ? 'Dieser Host darf' : `Diese ${asking.length} Hosts dürfen`} meine Zugangsdaten benutzen
                </span>
                {asking.some(({ isReceiver }) => isReceiver) && (
                  <span className="block">
                    {sendsPassword ? 'Dein Passwort geht dann auch an' : 'Wayterm meldet sich damit auch an bei'}{' '}
                    {sendsPassword
                      ? (asking.length === 1 ? 'diese Adresse' : 'diese Adressen')
                      : (asking.length === 1 ? 'dieser Adresse' : 'diesen Adressen')}, auf dem Weg, der dabeisteht. Sonst{' '}
                    {asking.length === 1 ? 'bekommt der Host' : 'bekommen die Hosts'} eigene Daten.
                  </span>
                )}
                {asking.some(({ isBehind }) => isBehind) && (
                  <span className="block">
                    Die Datei ändert einen Jump-Host, über den {sendsPassword ? 'dein Passwort zu den Hosts dahinter geht' : 'du zu den Hosts dahinter kommst'}.
                    Sonst behält er Adresse, Weg und Anmeldung von hier.
                  </span>
                )}
                <span className="block">Kreuze das nur an, wenn du alle Adressen kennst.</span>
              </span>
            </label>
            <AskingList asking={asking} logins={logins} />
          </section>
        )}

        {preview.hasSecrets && (
          <div className="space-y-1.5">
            <PasswordField
              label="Passwort der Sicherung"
              value={password}
              onChange={setPassword}
              describedBy={passwordHintId}
              inputRef={passwordRef}
            />
            <p id={passwordHintId} className="text-[11px] text-zinc-500">
              Damit übernimmst du auch die Passwörter. Wo hier schon eins gespeichert ist, bleibt deins. Lass das Feld leer, um sie wegzulassen.
            </p>
          </div>
        )}

        {settings.length > 0 && (
          <label className="flex items-start gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={withSettings}
              onChange={(e) => setWithSettings(e.target.checked)}
              className="mt-0.5 accent-blue-500"
            />
            <span>
              <span className="block text-xs font-medium text-zinc-300">Einstellungen übernehmen</span>
              <span className="block text-[11px] text-zinc-500">
                {settings.join(', ')}. Ordner, Snippets und Tab-Gruppen kommen zu deinen dazu, gleiche werden ersetzt. Alles andere ersetzt
                deine Einstellungen.
              </span>
            </span>
          </label>
        )}
        {withSettings && risks.length > 0 && <SettingsWarning risks={risks} />}
      </div>

      <div className="shrink-0 px-5 py-3 border-t border-zinc-800 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onBack}
          className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors"
        >
          Zurück
        </button>
        <button
          type="submit"
          className="px-4 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg transition-colors"
        >
          Importieren
        </button>
      </div>
    </form>
  );
};
