import React, { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { parseSyncServerUrl } from '../../../../shared/sync/syncServerUrl';
import { useDialog } from '../../../contexts/DialogContext';
import { syncConfigAtom } from '../../../store/atoms/appSettings';

type SwitchResult = {
  success: boolean;
  error?: string;
  requiresOfflinePurgeConfirmation?: boolean;
  pendingDocumentCount?: number;
};

type Status = { kind: 'success' | 'error'; text: string };

/** Settings > Accounts: which server signs you in and carries team and mobile sync. */
export function SyncServerSection() {
  const { confirm } = useDialog();
  const stored = useAtomValue(syncConfigAtom).customServerUrl;
  const [custom, setCustom] = useState(!!stored);
  const [address, setAddress] = useState(stored ?? '');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);

  // Follows a change made in another window.
  useEffect(() => {
    setCustom(!!stored);
    setAddress(stored ?? '');
  }, [stored]);

  const parsed = custom && address.trim() ? parseSyncServerUrl(address) : null;
  const target = custom ? (parsed?.ok ? parsed.origin : null) : undefined;
  const canSave = !busy && target !== null && target !== stored;

  const run = async (action: () => Promise<Status | null>) => {
    setBusy(true);
    setStatus(null);
    try {
      setStatus(await action());
    } catch (error) {
      setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  const handleTest = () => run(async () => {
    const result = await window.electronAPI.invoke('sync:test-custom-server', target) as { success: boolean; error?: string };
    return result.success
      ? { kind: 'success', text: 'The server answered.' }
      : { kind: 'error', text: `Could not reach the server: ${result.error}` };
  });

  const handleSave = () => run(async () => {
    const approved = await confirm({
      title: 'Change sync server?',
      message: `Nimbalyst will use ${target ?? 'the Nimbalyst server'}. All accounts will be signed out, and mobile sync has to be set up again. Your local projects and sessions stay on this computer.`,
      confirmLabel: 'Sign out and change',
      cancelLabel: 'Cancel',
    });
    if (!approved) return null;

    let result = await window.electronAPI.invoke('sync:set-custom-server', target ?? null) as SwitchResult;
    if (result.requiresOfflinePurgeConfirmation) {
      const count = result.pendingDocumentCount ?? 0;
      const purge = await confirm({
        title: 'Delete unsynced offline work?',
        message: `You have unsynced offline edits or attachments in ${count} ${count === 1 ? 'document' : 'documents'}. Changing the server will permanently delete that local work.`,
        confirmLabel: 'Change and delete',
        cancelLabel: 'Cancel',
        destructive: true,
      });
      if (!purge) return null;
      result = await window.electronAPI.invoke('sync:set-custom-server', target ?? null, true) as SwitchResult;
    }
    return result.success
      ? { kind: 'success', text: 'Server changed. Restart Nimbalyst to close team documents still open from the previous server.' }
      : { kind: 'error', text: result.error ?? 'The server was not changed.' };
  });

  const choose = (next: boolean) => {
    setCustom(next);
    setStatus(null);
  };

  return (
    <div className="sync-server-section provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)] last:border-b-0 last:mb-0 last:pb-0" data-testid="sync-server-section">
      <h4 className="provider-panel-section-title text-[15px] font-semibold mb-1 text-[var(--nim-text)]">Sync server</h4>
      <p className="m-0 mb-3 text-[13px] leading-relaxed text-[var(--nim-text-muted)]">
        The server used for sign-in, teams and mobile sync.
      </p>
      <div className="flex flex-col gap-1.5 text-[13px] text-[var(--nim-text)]">
        <label className="flex cursor-pointer items-center gap-2">
          <input type="radio" name="sync-server" checked={!custom} disabled={busy} onChange={() => choose(false)} />
          Nimbalyst
        </label>
        <label className="flex cursor-pointer items-center gap-2">
          <input type="radio" name="sync-server" checked={custom} disabled={busy} onChange={() => choose(true)} />
          Custom server
        </label>
      </div>
      {custom && (
        <div className="sync-server-address mt-3 flex gap-2">
          <input
            type="text"
            aria-label="Server address"
            value={address}
            disabled={busy}
            spellCheck={false}
            placeholder="https://sync.example.com"
            onChange={(event) => {
              setAddress(event.target.value);
              setStatus(null);
            }}
            className="min-w-0 flex-1 rounded-md border border-[var(--nim-border)] bg-[var(--nim-bg)] px-3 py-1.5 text-[13px] text-[var(--nim-text)]"
          />
          <button
            type="button"
            onClick={handleTest}
            disabled={busy || !target}
            className="rounded-md border border-[var(--nim-border)] bg-transparent px-3 py-1.5 text-[13px] text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            Test
          </button>
        </div>
      )}
      {parsed && !parsed.ok && (
        <p className="m-0 mt-2 text-xs text-[var(--nim-error)]" role="alert">{parsed.error}</p>
      )}
      {parsed?.ok && parsed.insecure && (
        <p className="sync-server-insecure m-0 mt-2 text-xs text-[var(--nim-warning)]">
          http:// is not encrypted: anyone on this network can read your sign-in and team data.
        </p>
      )}
      {canSave && (
        <button
          type="button"
          onClick={handleSave}
          className="mt-3 rounded-md border-none bg-[var(--nim-primary)] px-3 py-1.5 text-[13px] font-medium text-[var(--nim-on-primary)]"
        >
          Save
        </button>
      )}
      {status && (
        <p
          className={`m-0 mt-2 select-text text-xs ${status.kind === 'error' ? 'text-[var(--nim-error)]' : 'text-[var(--nim-text-muted)]'}`}
          role="status"
        >
          {status.text}
        </p>
      )}
    </div>
  );
}
