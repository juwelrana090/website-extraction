import type { Page } from 'playwright';
import type { Redactor } from '../security/redact';
import { FORMS_SCRIPT, runScript } from '../browser/scripts';

export interface FormField {
  name: string; label: string; type: string; role: string; selectorHint: string; required: boolean; placeholder: string;
  disabled: boolean; readOnly: boolean; visible: boolean; defaultValue?: unknown; options?: Array<{ value: string; label: string; selected: boolean }>;
  customSelect?: boolean; helpText?: string; purpose?: string; invalid?: boolean; nativeValidationMessage?: string;
  pattern?: string; min?: string; max?: string; minlength?: string; maxlength?: string;
}

export interface FormInfo {
  name: string; kind: string; selectorHint: string; action: string; method: string; fields: FormField[]; hiddenFieldCount: number;
  buttons: Array<{ label: string; type: string; disabled: boolean }>; visibleValidationMessages: string[]; steps: string[];
  state?: string; observation: 'observed'; notes: string[];
}

/** Documents forms without ever submitting them. */
export async function extractForms(page: Page, r: Redactor, opts: { rootSelector?: string; state?: string } = {}): Promise<FormInfo[]> {
  const forms = await runScript<Array<Omit<FormInfo, 'observation' | 'notes'>>>(page, FORMS_SCRIPT, { rootSelector: opts.rootSelector ?? null });
  return forms.map((f) => {
    const notes: string[] = [];
    if (f.fields.some((x) => x.customSelect)) notes.push('Contains custom (non-native) select/combobox controls; options only visible after opening them – unverified.');
    if (f.hiddenFieldCount) notes.push(`${f.hiddenFieldCount} hidden input(s) present (values not captured).`);
    notes.push('Conditional visibility / dependent fields cannot be proven without submitting or changing values; not exercised.');
    return {
      ...f,
      state: opts.state,
      observation: 'observed' as const,
      notes,
      fields: f.fields.map((x) => ({
        ...x,
        defaultValue: typeof x.defaultValue === 'string'
          ? (r.isSensitiveKey(`${x.name} ${x.label}`) ? r.mask : r.redactString(x.defaultValue))
          : x.defaultValue,
      })),
    };
  });
}
