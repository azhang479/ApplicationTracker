import { useEffect, useState } from 'react';
import type { Api } from './tailoring';

const endpoint = '/api/gmail/ignored-senders';
type SenderSettings = { addresses: string[] };

export function IgnoredSenders({ api }: { api: Api }) {
  const [value, setValue] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    api<SenderSettings>(endpoint)
      .then(({ addresses }) => {
        if (active) setValue(addresses.join('\n'));
      })
      .catch((e: Error) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [api]);

  return (
    <form
      className="mt-6 border-t pt-5"
      onSubmit={async (event) => {
        event.preventDefault();
        if (value === undefined || saving) return;
        setSaving(true);
        setSaved(false);
        setError('');
        try {
          const { addresses } = await api<SenderSettings>(endpoint, 'PUT', {
            addresses: value
              .split('\n')
              .map((address) => address.trim())
              .filter(Boolean),
          });
          setValue(addresses.join('\n'));
          setSaved(true);
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setSaving(false);
        }
      }}
    >
      <label htmlFor="ignored-senders" className="text-sm font-semibold text-slate-800">
        Ignored senders
      </label>
      <p id="ignored-senders-help" className="text-xs text-slate-500 mt-1">
        Enter one full email address per line. The tracker skips matching senders during sync and
        re-checks. Their messages stay in Gmail.
      </p>
      <textarea
        id="ignored-senders"
        aria-describedby="ignored-senders-help"
        rows={3}
        spellCheck={false}
        placeholder="notifications@us.greenhouse-jobs.com"
        disabled={saving || value === undefined}
        value={value ?? ''}
        onChange={(event) => {
          setValue(event.target.value);
          setSaved(false);
          setError('');
        }}
      />
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button className="secondary-button" disabled={saving || value === undefined}>
          {saving ? 'Saving…' : 'Save ignored senders'}
        </button>
        {saved && (
          <p role="status" className="text-xs text-emerald-700">
            Ignored senders saved.
          </p>
        )}
      </div>
      {error && (
        <p role="alert" className="text-xs text-rose-700 mt-3">
          {error}
        </p>
      )}
    </form>
  );
}
