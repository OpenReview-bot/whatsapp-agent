import { useState } from 'react';
import type { Persona } from './api';
import type { MerchantStrings } from './strings';

export interface PersonaTabProps {
  t: MerchantStrings;
  persona: Persona;
  status: string | null;
  onSave: (change: Partial<Omit<Persona['profile'], 'lastManualSyncMs'>>) => void;
}

const MAX_POLICY = 2_000;

export function PersonaTab({ t, persona, status, onSave }: PersonaTabProps) {
  const { profile, allowed } = persona;
  const [policies, setPolicies] = useState(profile.policies);
  const dialects: Array<[Persona['profile']['dialect'], string]> = [['saudi', t.dialectSaudi], ['fusha', t.dialectFusha], ['gulf', t.dialectGulf]];
  const fields: Array<[keyof Persona['profile']['policies'], string]> = [['returns', t.policyReturns], ['shipping', t.policyShipping], ['branches', t.policyBranches]];
  return (
    <section className="space-y-4">
      <fieldset className="space-y-2 rounded-xl border bg-white p-4">
        <legend className="font-semibold">{t.tone}</legend>
        {dialects.map(([dialect, label]) => (
          <label key={dialect} className="flex items-center gap-2">
            <input type="radio" name="dialect" checked={profile.dialect === dialect} onChange={() => onSave({ dialect })} />
            {label}
          </label>
        ))}
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={profile.voiceReplies} disabled={!allowed.voiceReplies && !profile.voiceReplies}
            onChange={(event) => onSave({ voiceReplies: event.target.checked })} />
          {t.voiceReplies}
          {!allowed.voiceReplies ? <span className="text-sm text-slate-400">{t.upgradeNeeded}</span> : null}
        </label>
      </fieldset>
      <form className="space-y-3 rounded-xl border bg-white p-4" onSubmit={(event) => { event.preventDefault(); onSave({ policies }); }}>
        <p className="font-semibold">{t.policies}</p>
        {fields.map(([key, label]) => (
          <label key={key} className="block text-sm">
            {label}
            <textarea className="mt-1 block w-full rounded border p-2" rows={3} maxLength={MAX_POLICY} value={policies[key]}
              onChange={(event) => setPolicies({ ...policies, [key]: event.target.value })} />
          </label>
        ))}
        <button type="submit" className="rounded-lg bg-emerald-600 px-4 py-1 text-white">{t.save}</button>
        {status ? <output className="block text-sm">{status}</output> : null}
      </form>
    </section>
  );
}
