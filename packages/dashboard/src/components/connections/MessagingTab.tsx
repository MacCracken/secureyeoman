import { useState } from 'react';
import { Cable, Plus } from 'lucide-react';
import type { IntegrationInfo } from '../../types';
import { PLATFORM_META } from './platformMetadata';
import { IntegrationCard } from './IntegrationCard';
import { ConnectForm } from './ConnectForm';

export function MessagingTab({
  integrations,
  platformsData,
  hasRegisteredPlatforms: _hasRegisteredPlatforms,
  unregisteredPlatforms,
  connectingPlatform,
  formData,
  onConnectPlatform,
  onFormDataChange,
  onCreateIntegration,
  isCreating,
  createError,
  onStart,
  onStop,
  onDelete,
  isStarting,
  isStopping,
  isDeleting,
  onTest,
  isTesting,
  testResult,
}: {
  integrations: IntegrationInfo[];
  platformsData: Set<string>;
  hasRegisteredPlatforms: boolean;
  unregisteredPlatforms: string[];
  connectingPlatform: string | null;
  formData: Record<string, string>;
  onConnectPlatform: (platform: string | null) => void;
  onFormDataChange: (data: Record<string, string>) => void;
  onCreateIntegration: () => void;
  isCreating: boolean;
  createError: Error | null;
  onStart: (id: string) => void;
  onStop: (id: string) => void;
  onDelete: (id: string) => void;
  isStarting: boolean;
  isStopping: boolean;
  isDeleting: boolean;
  onTest: (id: string) => void;
  isTesting: boolean;
  testResult: { id: string; ok: boolean; message: string } | null;
}) {
  const [showAddPicker, setShowAddPicker] = useState(false);

  // Platforms available to add (registered in core, not yet connected, and have metadata)
  const addablePlatforms = unregisteredPlatforms.filter((p) => platformsData.has(p));

  return (
    <div className="space-y-6">
      {/* -- Connect form (inline, replaces picker when a platform is selected) -- */}
      {connectingPlatform && PLATFORM_META[connectingPlatform] && (
        <ConnectForm
          platform={connectingPlatform}
          formData={formData}
          onFormDataChange={onFormDataChange}
          onSubmit={onCreateIntegration}
          onCancel={() => {
            onConnectPlatform(null);
            setShowAddPicker(false);
          }}
          isConnecting={isCreating}
          error={createError}
        />
      )}

      {/* -- Connected integrations grid -- */}
      {integrations.length > 0 ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-medium text-muted">{integrations.length} Connected</h3>
            {addablePlatforms.length > 0 && !connectingPlatform && (
              <button
                onClick={() => {
                  setShowAddPicker(!showAddPicker);
                }}
                className="btn btn-ghost text-xs px-3 py-1.5 flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" />
                Add
              </button>
            )}
          </div>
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
      ) : !connectingPlatform ? (
        <div className="text-center py-12 space-y-3">
          <Cable className="w-10 h-10 text-muted-foreground mx-auto" />
          <p className="text-sm text-muted-foreground">No integrations connected yet</p>
          {addablePlatforms.length > 0 && (
            <button
              onClick={() => {
                setShowAddPicker(true);
              }}
              className="btn btn-ghost text-xs px-4 py-2 inline-flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Integration
            </button>
          )}
        </div>
      ) : null}

      {/* -- Add-integration picker (compact dropdown-style list) -- */}
      {showAddPicker && !connectingPlatform && addablePlatforms.length > 0 && (
        <div className="card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-medium">Choose a platform</h3>
            <button
              onClick={() => {
                setShowAddPicker(false);
              }}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              Cancel
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {addablePlatforms.map((platformId) => {
              const meta = PLATFORM_META[platformId];
              if (!meta) return null;
              return (
                <button
                  key={platformId}
                  onClick={() => {
                    onConnectPlatform(platformId);
                    setShowAddPicker(false);
                  }}
                  className="flex items-center gap-2.5 p-2.5 rounded-md border border-border hover:border-primary hover:bg-primary/5 transition-colors text-left"
                >
                  <div className="p-1.5 rounded-sm bg-surface text-muted shrink-0">{meta.icon}</div>
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">{meta.name}</p>
                    <p className="text-xs text-muted-foreground truncate">{meta.description}</p>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
