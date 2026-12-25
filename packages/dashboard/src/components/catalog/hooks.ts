/**
 * Shared hooks for catalog install/uninstall, personality initialization, and community sync.
 * Extracted from CommunityTab + MarketplaceTab to eliminate duplication.
 */

import { useState, useRef, useEffect } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  installCommunityPersonality,
  installMarketplaceSkill,
  uninstallMarketplaceSkill,
  syncCommunitySkills,
} from '../../api/client';
import type { CatalogSkill, Personality } from '../../types';

interface SyncResult {
  added: number;
  updated: number;
  skipped: number;
  removed: number;
  errors: string[];
  workflowsAdded?: number;
  workflowsUpdated?: number;
  swarmsAdded?: number;
  swarmsUpdated?: number;
  themesAdded?: number;
  themesUpdated?: number;
  personalitiesAdded?: number;
  personalitiesUpdated?: number;
}

export type { SyncResult };

/** A personality of the community repository, stored in the catalog as `personality:{directory}`. */
export function isCommunityPersonality(skill: CatalogSkill): boolean {
  return skill.source === 'community' && skill.category.startsWith('personality');
}

/** Whether a personality came from the community: the server puts the origin in its description. */
export function isFromCommunity(personality: Personality): boolean {
  return (personality.description ?? '').startsWith('[community:');
}

interface CatalogAction {
  skill: CatalogSkill;
  personalityId?: string;
}

/**
 * Wraps install + uninstall mutations with loading state tracking per item.
 * `invalidateKeys` controls which query keys are invalidated on success.
 */
export function useCatalogInstall(invalidateKeys: string[][]) {
  const queryClient = useQueryClient();

  const invalidate = () => {
    for (const key of invalidateKeys) {
      void queryClient.invalidateQueries({ queryKey: key });
    }
  };

  const installMut = useMutation({
    // The general route would make a skill of a community personality.
    mutationFn: ({ skill, personalityId }: CatalogAction): Promise<unknown> =>
      isCommunityPersonality(skill)
        ? installCommunityPersonality(skill.id)
        : installMarketplaceSkill(skill.id, personalityId),
    onSuccess: invalidate,
  });

  const uninstallMut = useMutation({
    mutationFn: ({ skill, personalityId }: CatalogAction) =>
      uninstallMarketplaceSkill(skill.id, personalityId),
    onSuccess: invalidate,
  });

  return {
    install: (skill: CatalogSkill, personalityId?: string) => {
      uninstallMut.reset();
      installMut.mutate({ skill, personalityId });
    },
    uninstall: (skill: CatalogSkill, personalityId?: string) => {
      installMut.reset();
      uninstallMut.mutate({ skill, personalityId });
    },
    isInstalling: (id: string) => installMut.isPending && installMut.variables.skill.id === id,
    isUninstalling: (id: string) =>
      uninstallMut.isPending && uninstallMut.variables.skill.id === id,
    error: installMut.error ?? uninstallMut.error,
    invalidate,
  };
}

/**
 * Pre-selects the active personality on first load.
 * Returns [selectedId, setSelectedId].
 */
export function usePersonalityInit(
  personalities: Personality[]
): [string, React.Dispatch<React.SetStateAction<string>>] {
  const [selectedPersonalityId, setSelectedPersonalityId] = useState('');
  const initialized = useRef(false);
  const activePersonality = personalities.find((p) => p.isActive);

  useEffect(() => {
    if (activePersonality && !initialized.current) {
      initialized.current = true;
      setSelectedPersonalityId(activePersonality.id);
    }
  }, [activePersonality]);

  return [selectedPersonalityId, setSelectedPersonalityId];
}

/**
 * Wraps community sync mutation + result state + dismiss logic.
 */
export function useCommunitySync(onSuccess?: () => void) {
  const [syncResult, setSyncResult] = useState<SyncResult | null>(null);

  const syncMut = useMutation({
    mutationFn: syncCommunitySkills,
    onSuccess: (result) => {
      setSyncResult(result);
      onSuccess?.();
    },
  });

  const triggerSync = () => {
    setSyncResult(null);
    syncMut.mutate();
  };

  return {
    syncResult,
    setSyncResult,
    syncMut,
    triggerSync,
    dismissSync: () => {
      setSyncResult(null);
    },
  };
}
