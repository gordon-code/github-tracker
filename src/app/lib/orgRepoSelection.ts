import { createSignal, createEffect, createMemo, type Accessor } from "solid-js";
import type { RepoRef } from "../services/api";

export interface OrgRepoSelection {
  selectedOrgs: Accessor<Set<string>>;
  selectedRepos: Accessor<Set<string>>;
  toggleOrg: (org: string) => void;
  toggleRepo: (repoFullName: string) => void;
  buildRepoList: () => RepoRef[];
}

export interface OrgRepoSelectionOptions {
  getOpen: Accessor<boolean>;
  getAvailableRepos: Accessor<RepoRef[]>;
  getInitialOrgs: Accessor<string[]>;
  getInitialRepos: Accessor<string[]>;
}

function currentNames(selected: Set<string>, available: string[]): Set<string> {
  const names = new Map(available.map((name) => [name.toLowerCase(), name]));
  return new Set([...selected].map((name) => names.get(name.toLowerCase()) ?? name));
}

// Deselecting an org clears its member repos from the repo selection Set;
// selecting an org never touches the repo set (OrgRepoCheckboxTree's
// checked-attribute OR handles display without needing individual repo entries).
export function createOrgRepoSelection(opts: OrgRepoSelectionOptions): OrgRepoSelection {
  const [orgs, setSelectedOrgs] = createSignal(new Set(opts.getInitialOrgs()));
  const [repos, setSelectedRepos] = createSignal(new Set(opts.getInitialRepos()));
  // Keep edits when the available list changes, but render and save its current spelling.
  const selectedOrgs = createMemo(() => currentNames(orgs(), opts.getAvailableRepos().map((r) => r.owner)));
  const selectedRepos = createMemo(() => currentNames(repos(), opts.getAvailableRepos().map((r) => r.fullName)));

  createEffect(() => {
    if (!opts.getOpen()) return;
    setSelectedOrgs(new Set(opts.getInitialOrgs()));
    setSelectedRepos(new Set(opts.getInitialRepos()));
  });

  function toggleOrg(org: string) {
    const next = new Set(selectedOrgs());
    const selected = [...next].find((name) => name.toLowerCase() === org.toLowerCase());
    if (selected !== undefined) {
      next.delete(selected);
      const remaining = new Set(selectedRepos());
      for (const r of opts.getAvailableRepos()) {
        if (r.owner.toLowerCase() === org.toLowerCase()) remaining.delete(r.fullName);
      }
      setSelectedRepos(remaining);
    } else {
      next.add(org);
    }
    setSelectedOrgs(next);
  }

  function toggleRepo(repoFullName: string) {
    const next = new Set(selectedRepos());
    if (!next.delete(repoFullName)) next.add(repoFullName);
    setSelectedRepos(next);
  }

  function buildRepoList(): RepoRef[] {
    return opts.getAvailableRepos().filter((r) => selectedRepos().has(r.fullName));
  }

  return { selectedOrgs, selectedRepos, toggleOrg, toggleRepo, buildRepoList };
}
