import { useState } from 'react';
import { Mail, Loader2 } from 'lucide-react';
import type { IntegrationInfo } from '../../types';
import { ErrorNote } from '../common/ErrorNote';
import { ConnectForm } from './ConnectForm';
import { IntegrationCard } from './IntegrationCard';
import { configOf } from './platformMetadata';
import { useConnectIntegration } from './useConnectIntegration';

export function EmailTab({
  integrations,
  onStart,
  onStop,
  onDelete,
  isStarting,
  isStopping,
  isDeleting,
  onTest,
  isTesting,
  testResult,
  availablePlatforms,
}: {
  integrations: IntegrationInfo[];
  onStart: (id: string) => void;
  onStop: (id: string) => void;
  onDelete: (id: string) => void;
  isStarting: boolean;
  isStopping: boolean;
  isDeleting: boolean;
  onTest: (id: string) => void;
  isTesting: boolean;
  testResult: { id: string; ok: boolean; message: string } | null;
  availablePlatforms: Set<string>;
}) {
  const [gmailForm, setGmailForm] = useState<Record<string, string> | null>(null);
  const gmail = useConnectIntegration(() => {
    setGmailForm(null);
  });
  const [showImapForm, setShowImapForm] = useState(false);
  const [imapForm, setImapForm] = useState({
    displayName: '',
    imapHost: '',
    imapPort: '993',
    smtpHost: '',
    smtpPort: '465',
    username: '',
    password: '',
    tls: true,
    rejectUnauthorized: true,
    enableRead: true,
    enableSend: false,
    preset: 'custom' as 'protonmail' | 'outlook' | 'yahoo' | 'custom',
  });
  const imap = useConnectIntegration(() => {
    setShowImapForm(false);
    setImapForm((f) => ({ ...f, displayName: '', username: '', password: '' }));
  });

  const connectImap = () => {
    imap.connect({
      platform: 'email',
      displayName: imapForm.displayName,
      config: {
        imapHost: imapForm.imapHost,
        imapPort: parseInt(imapForm.imapPort, 10),
        smtpHost: imapForm.smtpHost,
        smtpPort: parseInt(imapForm.smtpPort, 10),
        username: imapForm.username,
        password: imapForm.password,
        tls: imapForm.tls,
        rejectUnauthorized: imapForm.rejectUnauthorized,
        enableRead: imapForm.enableRead,
        enableSend: imapForm.enableSend,
      },
    });
  };

  const applyPreset = (preset: string) => {
    switch (preset) {
      case 'protonmail':
        setImapForm((f) => ({
          ...f,
          preset: 'protonmail',
          imapHost: '127.0.0.1',
          imapPort: '1143',
          smtpHost: '127.0.0.1',
          smtpPort: '1025',
          tls: false,
          rejectUnauthorized: false,
        }));
        break;
      case 'outlook':
        setImapForm((f) => ({
          ...f,
          preset: 'outlook',
          imapHost: 'outlook.office365.com',
          imapPort: '993',
          smtpHost: 'smtp.office365.com',
          smtpPort: '587',
          tls: true,
          rejectUnauthorized: true,
        }));
        break;
      case 'yahoo':
        setImapForm((f) => ({
          ...f,
          preset: 'yahoo',
          imapHost: 'imap.mail.yahoo.com',
          imapPort: '993',
          smtpHost: 'smtp.mail.yahoo.com',
          smtpPort: '465',
          tls: true,
          rejectUnauthorized: true,
        }));
        break;
      default:
        setImapForm((f) => ({ ...f, preset: 'custom' }));
        break;
    }
  };

  const gmailAvailable = availablePlatforms.has('gmail');

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">
        Connect email accounts for direct email integration. What a personality may do with an
        account, reading only, drafting or sending, is set in its own settings.
      </p>

      {/* Connected email integrations */}
      {integrations.length > 0 && (
        <div className="space-y-3">
          <h3 className="text-sm font-semibold text-foreground">Connected Accounts</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4">
            {integrations.map((integration) => (
              <IntegrationCard
                key={integration.id}
                integration={integration}
                onStart={onStart}
                onStop={onStop}
                onDelete={onDelete}
                isStarting={isStarting}
                isStopping={isStopping}
                isDeleting={isDeleting}
                onTest={onTest}
                isTesting={isTesting}
                testResult={testResult?.id === integration.id ? testResult : null}
              />
            ))}
          </div>
        </div>
      )}

      {gmailForm && (
        <ConnectForm
          platform="gmail"
          formData={gmailForm}
          onFormDataChange={setGmailForm}
          onSubmit={() => {
            gmail.connect({
              platform: 'gmail',
              displayName: gmailForm.displayName,
              config: configOf('gmail', gmailForm),
            });
          }}
          onCancel={() => {
            setGmailForm(null);
            gmail.reset();
          }}
          isConnecting={gmail.isConnecting}
          error={gmail.error}
        />
      )}

      {/* Connect button */}
      {!gmailForm && (
        <div className="space-y-3">
          <h3 className="text-sm font-semibold text-foreground">Add Email Account</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4">
            <div className="card p-4">
              <div className="flex items-start gap-3">
                <div className="p-2 rounded-lg bg-muted/30 text-foreground">
                  <Mail className="w-6 h-6" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between">
                    <h3 className="font-medium text-sm">Gmail</h3>
                    <span className="text-xs px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                      {gmailAvailable ? 'Available' : 'Coming Soon'}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    Connect your Gmail account for email messaging
                  </p>
                  {gmailAvailable && (
                    <button
                      onClick={() => {
                        setGmailForm({});
                      }}
                      className="btn btn-ghost text-xs px-3 py-1.5 mt-3"
                    >
                      Connect Gmail
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* IMAP/SMTP Card */}
            {showImapForm ? (
              <div className="card p-4 border-primary border-2 md:col-span-2">
                <div className="flex items-center gap-2 mb-3">
                  <Mail className="w-5 h-5 text-primary" />
                  <h3 className="font-medium text-sm">Connect Email (IMAP/SMTP)</h3>
                </div>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    connectImap();
                  }}
                  className="space-y-4"
                >
                  <div>
                    <label className="text-xs text-muted block mb-1">Provider Preset</label>
                    <select
                      value={imapForm.preset}
                      onChange={(e) => {
                        applyPreset(e.target.value);
                      }}
                      className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                    >
                      <option value="custom">Custom</option>
                      <option value="protonmail">ProtonMail Bridge (localhost)</option>
                      <option value="outlook">Outlook / Office 365</option>
                      <option value="yahoo">Yahoo Mail</option>
                    </select>
                  </div>

                  <div>
                    <label className="text-xs text-muted block mb-1">Display Name</label>
                    <input
                      type="text"
                      value={imapForm.displayName}
                      onChange={(e) => {
                        setImapForm((f) => ({ ...f, displayName: e.target.value }));
                      }}
                      placeholder="e.g. My ProtonMail"
                      className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="text-xs text-muted block mb-1">IMAP Host</label>
                      <input
                        type="text"
                        value={imapForm.imapHost}
                        onChange={(e) => {
                          setImapForm((f) => ({ ...f, imapHost: e.target.value }));
                        }}
                        placeholder="127.0.0.1"
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      />
                    </div>
                    <div>
                      <label className="text-xs text-muted block mb-1">IMAP Port</label>
                      <input
                        type="text"
                        value={imapForm.imapPort}
                        onChange={(e) => {
                          setImapForm((f) => ({ ...f, imapPort: e.target.value }));
                        }}
                        placeholder="993"
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="text-xs text-muted block mb-1">SMTP Host</label>
                      <input
                        type="text"
                        value={imapForm.smtpHost}
                        onChange={(e) => {
                          setImapForm((f) => ({ ...f, smtpHost: e.target.value }));
                        }}
                        placeholder="127.0.0.1"
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      />
                    </div>
                    <div>
                      <label className="text-xs text-muted block mb-1">SMTP Port</label>
                      <input
                        type="text"
                        value={imapForm.smtpPort}
                        onChange={(e) => {
                          setImapForm((f) => ({ ...f, smtpPort: e.target.value }));
                        }}
                        placeholder="465"
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="text-xs text-muted block mb-1">Username</label>
                      <input
                        type="text"
                        value={imapForm.username}
                        onChange={(e) => {
                          setImapForm((f) => ({ ...f, username: e.target.value }));
                        }}
                        placeholder="user@example.com"
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      />
                    </div>
                    <div>
                      <label className="text-xs text-muted block mb-1">Password</label>
                      <input
                        type="password"
                        value={imapForm.password}
                        onChange={(e) => {
                          setImapForm((f) => ({ ...f, password: e.target.value }));
                        }}
                        placeholder="Password or app password"
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <label className="flex items-center gap-2.5 p-3 rounded-lg bg-muted/30 cursor-pointer hover:bg-muted/50 transition-colors">
                      <div className="flex-1">
                        <span className="text-xs font-medium block">TLS</span>
                        <span className="text-xs text-muted">Use encrypted connection</span>
                      </div>
                      <input
                        type="checkbox"
                        checked={imapForm.tls}
                        onChange={(e) => {
                          setImapForm((f) => ({ ...f, tls: e.target.checked }));
                        }}
                        className="w-4 h-4 rounded-sm accent-primary"
                      />
                    </label>
                    <label className="flex items-center gap-2.5 p-3 rounded-lg bg-muted/30 cursor-pointer hover:bg-muted/50 transition-colors">
                      <div className="flex-1">
                        <span className="text-xs font-medium block">Allow Self-Signed</span>
                        <span className="text-xs text-muted">For ProtonMail Bridge</span>
                      </div>
                      <input
                        type="checkbox"
                        checked={!imapForm.rejectUnauthorized}
                        onChange={(e) => {
                          setImapForm((f) => ({ ...f, rejectUnauthorized: !e.target.checked }));
                        }}
                        className="w-4 h-4 rounded-sm accent-primary"
                      />
                    </label>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <label className="flex items-center gap-2.5 p-3 rounded-lg bg-muted/30 cursor-pointer hover:bg-muted/50 transition-colors">
                      <div className="flex-1">
                        <span className="text-xs font-medium block">Read Emails</span>
                        <span className="text-xs text-muted">Poll via IMAP for new messages</span>
                      </div>
                      <input
                        type="checkbox"
                        checked={imapForm.enableRead}
                        onChange={(e) => {
                          setImapForm((f) => ({ ...f, enableRead: e.target.checked }));
                        }}
                        className="w-4 h-4 rounded-sm accent-primary"
                      />
                    </label>
                    <label className="flex items-center gap-2.5 p-3 rounded-lg bg-muted/30 cursor-pointer hover:bg-muted/50 transition-colors">
                      <div className="flex-1">
                        <span className="text-xs font-medium block">Send Emails</span>
                        <span className="text-xs text-muted">Send via SMTP</span>
                      </div>
                      <input
                        type="checkbox"
                        checked={imapForm.enableSend}
                        onChange={(e) => {
                          setImapForm((f) => ({ ...f, enableSend: e.target.checked }));
                        }}
                        className="w-4 h-4 rounded-sm accent-primary"
                      />
                    </label>
                  </div>

                  <ErrorNote error={imap.error} />

                  <div className="flex gap-2">
                    <button
                      type="submit"
                      disabled={
                        !imapForm.displayName ||
                        !imapForm.imapHost ||
                        !imapForm.username ||
                        !imapForm.password ||
                        imap.isConnecting
                      }
                      className="btn btn-ghost text-xs px-3 py-1.5"
                    >
                      {imap.isConnecting ? (
                        <span className="flex items-center gap-1">
                          <Loader2 className="w-3 h-3 animate-spin" />
                          Connecting...
                        </span>
                      ) : (
                        'Connect'
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowImapForm(false);
                        imap.reset();
                      }}
                      className="btn btn-ghost text-xs px-3 py-1.5"
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              </div>
            ) : (
              <div className="card p-4">
                <div className="flex items-start gap-3">
                  <div className="p-2 rounded-lg bg-muted/30 text-foreground">
                    <Mail className="w-6 h-6" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between">
                      <h3 className="font-medium text-sm">Email (IMAP/SMTP)</h3>
                      <span className="text-xs px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                        {availablePlatforms.has('email') ? 'Available' : 'Coming Soon'}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground mt-1">
                      Connect any IMAP/SMTP provider: ProtonMail Bridge, Outlook, Yahoo, Fastmail
                    </p>
                    {availablePlatforms.has('email') && (
                      <button
                        onClick={() => {
                          setShowImapForm(true);
                        }}
                        className="btn btn-ghost text-xs px-3 py-1.5 mt-3"
                      >
                        Connect
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
