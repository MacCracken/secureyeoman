import { HelpCircle } from 'lucide-react';
import { ErrorNote } from '../common/ErrorNote';
import { PLATFORM_META } from './platformMetadata';

/** The name and the credentials of a platform to connect. */
export function ConnectForm({
  platform,
  formData,
  onFormDataChange,
  onSubmit,
  onCancel,
  isConnecting,
  error,
}: {
  platform: string;
  formData: Record<string, string>;
  onFormDataChange: (data: Record<string, string>) => void;
  onSubmit: () => void;
  onCancel: () => void;
  isConnecting: boolean;
  error: Error | null;
}) {
  const meta = PLATFORM_META[platform];

  return (
    <div className="card overflow-hidden border-primary/60">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3 bg-primary/5 border-b border-primary/20">
        <div className="flex items-center gap-2.5">
          <div className="p-2 rounded-lg bg-primary/10 text-primary">{meta.icon}</div>
          <div>
            <h3 className="font-semibold text-sm">Connect {meta.name}</h3>
            <p className="text-xs text-muted-foreground">{meta.description}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onCancel}
          className="text-muted-foreground hover:text-foreground text-lg leading-none"
          aria-label="Cancel"
        >
          &times;
        </button>
      </div>

      <div className="p-4 space-y-4">
        {/* Setup steps */}
        {meta.setupSteps && (
          <div className="p-3 bg-muted/40 rounded-lg border border-border/60">
            <p className="text-xs font-semibold text-foreground mb-2">Setup Steps</p>
            <ol className="space-y-1.5">
              {meta.setupSteps.map((step, idx) => (
                <li key={idx} className="flex gap-2.5 text-xs text-muted-foreground">
                  <span className="text-primary font-medium shrink-0">{idx + 1}.</span>
                  <span>{step}</span>
                </li>
              ))}
            </ol>
          </div>
        )}

        {/* Fields */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit();
          }}
          className="space-y-3"
        >
          {meta.fields.map((field) => (
            <div key={field.key}>
              <label
                htmlFor={`connect-${field.key}`}
                className="text-sm font-medium text-foreground block mb-1.5"
              >
                {field.label}
              </label>
              <input
                id={`connect-${field.key}`}
                type={field.type}
                autoComplete="off"
                placeholder={field.placeholder}
                value={formData[field.key] || ''}
                onChange={(e) => {
                  onFormDataChange({ ...formData, [field.key]: e.target.value });
                }}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-1 focus:ring-primary"
              />
              {field.helpText && (
                <p className="text-xs text-muted-foreground mt-1.5 flex items-center gap-1.5">
                  <HelpCircle className="w-3.5 h-3.5 shrink-0" />
                  {field.helpText}
                </p>
              )}
            </div>
          ))}

          <ErrorNote error={error} />

          <div className="flex gap-2 pt-1">
            <button
              type="submit"
              disabled={!formData.displayName || isConnecting}
              className="btn btn-primary text-sm px-4 py-2"
            >
              {isConnecting ? 'Connecting\u2026' : 'Connect'}
            </button>
            <button type="button" onClick={onCancel} className="btn btn-ghost text-sm px-4 py-2">
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
