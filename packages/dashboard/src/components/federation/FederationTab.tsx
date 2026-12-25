/**
 * FederationTab — Manage federation peers (Phase 79)
 *
 * Sections:
 *   Peers       — list + add + remove + health-check federation peers
 *   Features    — per-peer feature toggles (knowledge / marketplace / personalities)
 *   Bundles     — import encrypted personality bundles
 *
 * sy-core has no routes to browse a peer's marketplace or to export a bundle.
 */

import { useState, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Globe,
  Plus,
  Trash2,
  RefreshCw,
  CheckCircle,
  XCircle,
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Upload,
  Loader2,
  Package,
  BookOpen,
  Users,
  ShoppingBag,
  Lock,
} from 'lucide-react';
import {
  fetchFederationPeers,
  addFederationPeer,
  removeFederationPeer,
  updateFederationPeerFeatures,
  checkFederationPeerHealth,
  importPersonalityBundle,
} from '../../api/client';
import { ErrorNote } from '../common/ErrorNote';
import type { FederationPeer } from '../../types';

// ─── helpers ──────────────────────────────────────────────────────────

function StatusBadge({ status }: { status: FederationPeer['status'] }) {
  if (status === 'online')
    return (
      <span className="flex items-center gap-1 text-green-400 text-xs">
        <CheckCircle className="w-3.5 h-3.5" /> online
      </span>
    );
  if (status === 'offline')
    return (
      <span className="flex items-center gap-1 text-red-400 text-xs">
        <XCircle className="w-3.5 h-3.5" /> offline
      </span>
    );
  return (
    <span className="flex items-center gap-1 text-muted-foreground text-xs">
      <AlertCircle className="w-3.5 h-3.5" /> unknown
    </span>
  );
}

function ToggleSwitch({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => {
        onChange(!checked);
      }}
      className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-hidden focus:ring-2 focus:ring-primary/50 ${
        checked ? 'bg-primary' : 'bg-muted'
      } ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
          checked ? 'translate-x-4' : 'translate-x-0.5'
        }`}
      />
    </button>
  );
}

// ─── Peer row ─────────────────────────────────────────────────────────

function PeerRow({
  peer,
  onRemove,
  onHealthCheck,
  isCheckingHealth,
  onToggleFeature,
  isTogglingFeature,
  expanded,
  onToggleExpand,
}: {
  peer: FederationPeer;
  onRemove: () => void;
  onHealthCheck: () => void;
  isCheckingHealth: boolean;
  onToggleFeature: (feat: keyof FederationPeer['features'], val: boolean) => void;
  isTogglingFeature: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
}) {
  const lastSeen = peer.lastSeen
    ? new Date(peer.lastSeen).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : 'never';

  return (
    <div className="border border-border rounded-lg overflow-hidden">
      <div className="flex items-center gap-3 p-3 bg-card">
        <button
          onClick={onToggleExpand}
          className="text-muted-foreground hover:text-foreground shrink-0"
          aria-label={expanded ? 'Collapse' : 'Expand'}
        >
          {expanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </button>

        <Globe className="w-4 h-4 text-muted-foreground shrink-0" />

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-medium text-sm truncate">{peer.name}</span>
            <StatusBadge status={peer.status} />
          </div>
          <p className="text-xs text-muted-foreground truncate">{peer.url}</p>
        </div>

        <span className="text-xs text-muted-foreground hidden sm:block shrink-0">
          last seen: {lastSeen}
        </span>

        <div className="flex items-center gap-1 shrink-0">
          <button
            onClick={onHealthCheck}
            disabled={isCheckingHealth}
            title="Check health"
            className="p-1.5 rounded-sm text-muted-foreground hover:text-foreground hover:bg-surface transition-colors disabled:opacity-50"
          >
            {isCheckingHealth ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <RefreshCw className="w-3.5 h-3.5" />
            )}
          </button>
          <button
            onClick={onRemove}
            title="Remove peer"
            className="p-1.5 rounded-sm text-muted-foreground hover:text-red-400 hover:bg-red-400/10 transition-colors"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {expanded && (
        <div className="border-t border-border bg-muted/20 p-3 space-y-3">
          <p className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
            Feature Sharing
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {(
              [
                ['knowledge', 'Knowledge Base', <BookOpen key="k" className="w-3.5 h-3.5" />],
                ['marketplace', 'Marketplace', <ShoppingBag key="m" className="w-3.5 h-3.5" />],
                ['personalities', 'Personalities', <Users key="p" className="w-3.5 h-3.5" />],
              ] as [keyof FederationPeer['features'], string, React.ReactNode][]
            ).map(([feat, label, icon]) => (
              <div key={feat} className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
                  {icon}
                  {label}
                </span>
                {/* The Rust gateway may send `features: null`. */}
                <ToggleSwitch
                  checked={peer.features?.[feat] ?? false}
                  onChange={(v) => {
                    onToggleFeature(feat, v);
                  }}
                  disabled={isTogglingFeature}
                />
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Add peer form ─────────────────────────────────────────────────────

function AddPeerForm({
  onSubmit,
  isAdding,
  onCancel,
}: {
  onSubmit: (data: { url: string; name: string; sharedSecret: string }) => void;
  isAdding: boolean;
  onCancel: () => void;
}) {
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [secret, setSecret] = useState('');

  const valid = url.trim().startsWith('http') && name.trim().length > 0 && secret.trim().length > 0;

  return (
    <div className="border border-primary/30 rounded-lg p-4 bg-primary/5 space-y-3">
      <p className="text-sm font-medium">Add Federation Peer</p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="block text-xs text-muted-foreground mb-1">Peer URL</label>
          <input
            className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/20 focus:border-primary transition-colors"
            placeholder="https://peer.example.com"
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
            }}
          />
        </div>
        <div>
          <label className="block text-xs text-muted-foreground mb-1">Display Name</label>
          <input
            className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/20 focus:border-primary transition-colors"
            placeholder="My Partner Node"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </div>
        <div className="sm:col-span-2">
          <label className="block text-xs text-muted-foreground mb-1">Shared Secret</label>
          <input
            className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm font-mono focus:outline-hidden focus:ring-2 focus:ring-primary/20 focus:border-primary transition-colors"
            type="password"
            placeholder="Pre-shared key agreed with the peer operator"
            value={secret}
            onChange={(e) => {
              setSecret(e.target.value);
            }}
          />
        </div>
      </div>
      <div className="flex gap-2">
        <button
          onClick={() => {
            onSubmit({ url: url.trim(), name: name.trim(), sharedSecret: secret });
          }}
          disabled={!valid || isAdding}
          className="btn btn-sm btn-ghost flex items-center gap-1.5"
        >
          {isAdding ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Plus className="w-3.5 h-3.5" />
          )}
          Add Peer
        </button>
        <button onClick={onCancel} className="btn btn-sm btn-ghost">
          Cancel
        </button>
      </div>
    </div>
  );
}

// ─── Bundle import ─────────────────────────────────────────────────────

const INPUT_CLASS =
  'w-full bg-card border border-border rounded-lg px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/20 focus:border-primary transition-colors';

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      // A data URL: "data:...;base64,<b64>"
      resolve((reader.result as string).split(',')[1] ?? '');
    };
    reader.onerror = () => {
      reject(new Error('Could not read the file'));
    };
    reader.readAsDataURL(file);
  });
}

function ImportBundle() {
  const queryClient = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [nameOverride, setNameOverride] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const importMut = useMutation({
    mutationFn: async (bundle: File) =>
      importPersonalityBundle(
        await readBase64(bundle),
        passphrase,
        nameOverride.trim() || undefined
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['personalities'] });
      setFile(null);
      setPassphrase('');
      setNameOverride('');
      if (fileInputRef.current) fileInputRef.current.value = '';
    },
  });

  return (
    <div className="border border-border rounded-lg p-4 space-y-3 bg-card">
      <div className="flex items-center gap-2">
        <Upload className="w-4 h-4 text-muted-foreground" />
        <span className="font-medium text-sm">Import Personality Bundle</span>
      </div>
      <p className="text-xs text-muted-foreground">
        Decrypt and install a personality bundle received from a federation peer.
      </p>
      <div className="space-y-2">
        <label className="block text-xs text-muted-foreground space-y-1">
          <span>Bundle File</span>
          <input
            ref={fileInputRef}
            type="file"
            accept=".bundle"
            className="block w-full text-xs text-muted-foreground file:mr-3 file:py-1 file:px-2 file:rounded-sm file:border-0 file:text-xs file:bg-primary/10 file:text-primary hover:file:bg-primary/20 cursor-pointer"
            onChange={(e) => {
              setFile(e.target.files?.[0] ?? null);
            }}
          />
        </label>
        <div>
          <label className="block text-xs text-muted-foreground mb-1">
            <span className="flex items-center gap-1">
              <Lock className="w-3 h-3" /> Passphrase
            </span>
          </label>
          <input
            className={INPUT_CLASS}
            type="password"
            placeholder="Passphrase used to encrypt the bundle"
            value={passphrase}
            onChange={(e) => {
              setPassphrase(e.target.value);
            }}
          />
        </div>
        <div>
          <label className="block text-xs text-muted-foreground mb-1">
            Name Override (optional)
          </label>
          <input
            className={INPUT_CLASS}
            placeholder="Rename on import"
            value={nameOverride}
            onChange={(e) => {
              setNameOverride(e.target.value);
            }}
          />
        </div>
      </div>
      <ErrorNote error={importMut.error} />
      {importMut.isSuccess && (
        <p className="text-xs text-green-400 flex items-center gap-1">
          <CheckCircle className="w-3.5 h-3.5" /> Personality imported successfully.
        </p>
      )}
      <button
        onClick={() => {
          if (file) importMut.mutate(file);
        }}
        disabled={importMut.isPending || !file || !passphrase}
        className="btn btn-sm btn-ghost flex items-center gap-1.5"
      >
        {importMut.isPending ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
        ) : (
          <Upload className="w-3.5 h-3.5" />
        )}
        Import Bundle
      </button>
    </div>
  );
}

// ─── Main FederationTab ───────────────────────────────────────────────

type FedSubTab = 'peers' | 'bundles';

export function FederationTab() {
  const queryClient = useQueryClient();
  const [subTab, setSubTab] = useState<FedSubTab>('peers');
  const [showAddForm, setShowAddForm] = useState(false);
  const [expandedPeers, setExpandedPeers] = useState(new Set());
  const [togglingFeatureId, setTogglingFeatureId] = useState<string | null>(null);

  const { data, isLoading, error } = useQuery({
    queryKey: ['federationPeers'],
    queryFn: fetchFederationPeers,
    refetchInterval: 30_000,
  });

  const addMut = useMutation({
    mutationFn: addFederationPeer,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['federationPeers'] });
      setShowAddForm(false);
    },
  });

  const removeMut = useMutation({
    mutationFn: removeFederationPeer,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['federationPeers'] }),
  });

  const featureMut = useMutation({
    mutationFn: ({ id, features }: { id: string; features: Partial<FederationPeer['features']> }) =>
      updateFederationPeerFeatures(id, features),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['federationPeers'] }),
    onSettled: () => {
      setTogglingFeatureId(null);
    },
  });

  const healthMut = useMutation({
    mutationFn: (id: string) => checkFederationPeerHealth(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['federationPeers'] }),
  });

  function toggleExpand(id: string) {
    setExpandedPeers((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const peers = data?.peers ?? [];

  return (
    <div className="space-y-4">
      {/* Sub-tab bar */}
      <div className="flex gap-0.5 border-b border-border mx-0 pb-0">
        {(
          [
            ['peers', 'Peers', <Globe key="g" className="w-3.5 h-3.5" />],
            ['bundles', 'Personality Bundles', <Package key="p" className="w-3.5 h-3.5" />],
          ] as [FedSubTab, string, React.ReactNode][]
        ).map(([id, label, icon]) => (
          <button
            key={id}
            onClick={() => {
              setSubTab(id);
            }}
            className={`flex items-center gap-1.5 px-3 py-2 text-xs sm:text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
              subTab === id
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {icon}
            <span>{label}</span>
          </button>
        ))}
      </div>

      {/* ── Peers ── */}
      {subTab === 'peers' && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold">Federation Peers</h3>
              <p className="text-xs text-muted-foreground mt-0.5">
                Trusted SecureYeoman nodes that share knowledge, skills, and personalities.
              </p>
            </div>
            {!showAddForm && (
              <button
                onClick={() => {
                  setShowAddForm(true);
                }}
                className="btn btn-sm btn-ghost flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Peer
              </button>
            )}
          </div>

          {showAddForm && (
            <AddPeerForm
              onSubmit={addMut.mutate}
              isAdding={addMut.isPending}
              onCancel={() => {
                addMut.reset();
                setShowAddForm(false);
              }}
            />
          )}
          <ErrorNote error={addMut.error} prefix="Could not add the peer" />
          <ErrorNote error={removeMut.error} prefix="Could not remove the peer" />
          <ErrorNote error={featureMut.error} prefix="Could not change what is shared" />
          <ErrorNote error={healthMut.error} prefix="Could not check the peer" />

          {isLoading ? (
            <div className="flex items-center gap-2 text-muted-foreground text-sm py-8">
              <Loader2 className="w-4 h-4 animate-spin" />
              Loading peers…
            </div>
          ) : error ? (
            <div className="p-3 rounded-sm border border-destructive bg-destructive/10 text-destructive text-sm">
              <ErrorNote error={error} prefix="Failed to load peers" />
            </div>
          ) : peers.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-muted-foreground gap-3">
              <Globe className="w-8 h-8 opacity-30" />
              <p className="text-sm">No federation peers configured.</p>
              <button
                onClick={() => {
                  setShowAddForm(true);
                }}
                className="btn btn-sm btn-ghost flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                Add your first peer
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              {peers.map((peer) => (
                <PeerRow
                  key={peer.id}
                  peer={peer}
                  expanded={expandedPeers.has(peer.id)}
                  onToggleExpand={() => {
                    toggleExpand(peer.id);
                  }}
                  onRemove={() => {
                    removeMut.mutate(peer.id);
                  }}
                  onHealthCheck={() => {
                    healthMut.mutate(peer.id);
                  }}
                  isCheckingHealth={healthMut.isPending && healthMut.variables === peer.id}
                  onToggleFeature={(feat, val) => {
                    setTogglingFeatureId(peer.id);
                    featureMut.mutate({ id: peer.id, features: { [feat]: val } });
                  }}
                  isTogglingFeature={togglingFeatureId === peer.id && featureMut.isPending}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── Bundles ── */}
      {subTab === 'bundles' && (
        <div className="space-y-3">
          <div>
            <h3 className="text-sm font-semibold">Personality Bundles</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Install an encrypted personality bundle that another node exported.
            </p>
          </div>
          <ImportBundle />
        </div>
      )}
    </div>
  );
}
