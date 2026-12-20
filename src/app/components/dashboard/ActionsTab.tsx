import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js";
import { createStore } from "solid-js/store";
import { config } from "../../stores/config";
import type { WorkflowRun } from "../../services/api";
import { viewState, setViewState, ignoreItem, unignoreItem, toggleExpandedRepo, setAllExpanded, isRepoExpanded, pruneExpandedRepos, pruneLockedRepos, ActionsFiltersSchema } from "../../stores/view";
import { createTabFilterHandlers, mergeActiveFilters } from "../../lib/tabFilters";
import { isRunVisible, isWorkflowRunPending, isWorkflowRunWaiting, matchesActionsConclusionFilter } from "../../lib/filters";
import WorkflowSummaryCard from "./WorkflowSummaryCard";
import IgnoreBadge from "./IgnoreBadge";
import PaginationControls from "../shared/PaginationControls";
import SkeletonRows from "../shared/SkeletonRows";
import { actionsFilterGroups, KNOWN_CONCLUSIONS, KNOWN_EVENTS } from "../shared/filterTypes";
import FilterToolbar from "../shared/FilterToolbar";
import RepoGroupHeader from "../shared/RepoGroupHeader";
import ExpandCollapseButtons from "../shared/ExpandCollapseButtons";
import RepoLockControls from "../shared/RepoLockControls";
import RepoGitHubLink from "../shared/RepoGitHubLink";
import EmptyLockedRepoRow from "../shared/EmptyLockedRepoRow";
import { orderRepoGroups, ensureLockedRepoGroups, computePageLayout, slicePageGroups, groupKeys, indexGroups, arraysShallowEqual } from "../../lib/grouping";
import { createReorderHighlight } from "../../lib/reorderHighlight";
import { createFlashDetection } from "../../lib/flashDetection";

interface ActionsTabProps {
  workflowRuns: WorkflowRun[];
  loading?: boolean;
  hasUpstreamRepos?: boolean;
  configRepoNames?: string[];
  refreshTick?: number;
  hotPollingRunIds?: ReadonlySet<number>;
  customTabId?: string;
  filterPreset?: Record<string, string>;
}

interface WorkflowGroup {
  workflowId: number;
  workflowName: string;
  runs: WorkflowRun[];
}

interface RepoGroup {
  repoFullName: string;
  workflows: WorkflowGroup[];
}

function groupRuns(runs: WorkflowRun[]): RepoGroup[] {
  const repoMap = new Map<string, Map<number, WorkflowGroup>>();

  for (const run of runs) {
    let wfMap = repoMap.get(run.repoFullName);
    if (!wfMap) {
      wfMap = new Map<number, WorkflowGroup>();
      repoMap.set(run.repoFullName, wfMap);
    }

    let wfGroup = wfMap.get(run.workflowId);
    if (!wfGroup) {
      wfGroup = {
        workflowId: run.workflowId,
        workflowName: run.name,
        runs: [],
      };
      wfMap.set(run.workflowId, wfGroup);
    }

    wfGroup.runs.push(run);
  }

  const result: RepoGroup[] = [];
  for (const [repoFullName, wfMap] of repoMap) {
    const workflows = Array.from(wfMap.values());
    // Sort runs within each workflow: most recent first
    for (const wf of workflows) {
      wf.runs.sort((a, b) => (b.createdAt > a.createdAt ? 1 : b.createdAt < a.createdAt ? -1 : 0));
    }
    // Sort workflows within repo: most recent run first
    workflows.sort((a, b) => {
      const aLatest = a.runs[0]?.createdAt ?? "";
      const bLatest = b.runs[0]?.createdAt ?? "";
      return bLatest > aLatest ? 1 : bLatest < aLatest ? -1 : 0;
    });
    result.push({ repoFullName, workflows });
  }

  // Sort repos: most recent activity first
  result.sort((a, b) => {
    const aLatest = a.workflows[0]?.runs[0]?.createdAt ?? "";
    const bLatest = b.workflows[0]?.runs[0]?.createdAt ?? "";
    return bLatest > aLatest ? 1 : bLatest < aLatest ? -1 : 0;
  });

  return result;
}

function sortWorkflowsByStatus(workflows: WorkflowGroup[]): WorkflowGroup[] {
  return workflows.toSorted((a, b) => {
    const priorityOf = (wf: WorkflowGroup): number => {
      const latest = wf.runs[0];
      if (!latest) return 4;
      if (isWorkflowRunWaiting(latest)) return 1;
      if (latest.status === "in_progress") return 2;
      if (isWorkflowRunPending(latest)) return 3;
      if (latest.conclusion === "failure") return 0;
      return 4;
    };
    return priorityOf(a) - priorityOf(b);
  });
}


const ACTIONS_FILTER_DEFAULTS = ActionsFiltersSchema.parse({});

export default function ActionsTab(props: ActionsTabProps) {
  const [page, setPage] = createSignal(0);
  const [expandedWorkflows, setExpandedWorkflows] = createStore<Record<string, boolean>>({});

  const tabKey = () => props.customTabId ?? "actions";

  function toggleWorkflow(key: string) {
    setExpandedWorkflows(key, (v) => !v);
  }

  const activeRepoNames = createMemo(() =>
    props.configRepoNames ?? [...new Set(props.workflowRuns.map((r) => r.repoFullName))]
  );

  const ignoredWorkflowRuns = createMemo(() =>
    viewState.ignoredItems.filter(i => i.type === "workflowRun")
  );

  // Merge chain: schema defaults → preset → stored runtime overrides
  const activeFilters = createMemo(() =>
    mergeActiveFilters(ActionsFiltersSchema, ACTIONS_FILTER_DEFAULTS, props.customTabId, viewState.tabFilters.actions, {
      preset: props.filterPreset,
    })
  );

  const { handleFilterChange, handleResetFilters } = createTabFilterHandlers("actions", () => props.customTabId);

  createEffect(() => {
    const names = activeRepoNames();
    if (names.length === 0) return;
    pruneExpandedRepos(tabKey(), names);
  });

  const { flashingIds: flashingRunIds, peekUpdates } = createFlashDetection({
    getItems: () => props.workflowRuns,
    getHotIds: () => props.hotPollingRunIds,
    isRepoExpanded: (repo) => isRepoExpanded(tabKey(), repo),
    trackKey: (run) => `${run.status}|${run.conclusion}`,
    itemLabel: (run) => run.name,
    itemStatus: (run) => run.conclusion ?? run.status,
  });

  function handleIgnore(run: WorkflowRun) {
    ignoreItem({
      id: run.id,
      type: "workflowRun",
      repo: run.repoFullName,
      title: run.name,
      ignoredAt: Date.now(),
    });
  }

  const filteredRuns = createMemo(() => {
    const ignoredIds = new Set(ignoredWorkflowRuns().map((i) => i.id));
    const globalFilter = props.customTabId ? null : viewState.globalFilter;
    const conclusionFilter = activeFilters().conclusion;
    const eventFilter = activeFilters().event;

    return props.workflowRuns.filter((run) => {
      if (!isRunVisible(run, { ignoredIds, showPrRuns: viewState.showPrRuns, globalFilter })) return false;

      if (!matchesActionsConclusionFilter(run, conclusionFilter, KNOWN_CONCLUSIONS)) {
        return false;
      }

      if (eventFilter !== "all") {
        if (eventFilter === "other") {
          if ((KNOWN_EVENTS as readonly string[]).includes(run.event)) return false;
        } else {
          if (run.event !== eventFilter) return false;
        }
      }

      return true;
    });
  });

  const repoGroups = createMemo(() => {
    const groups = groupRuns(filteredRuns());
    const lockedForTab = viewState.lockedRepos[tabKey()] ?? [];
    const withLocked = ensureLockedRepoGroups(
      groups,
      lockedForTab,
      (name) => ({ repoFullName: name, workflows: [] }),
    );
    return orderRepoGroups(withLocked, lockedForTab);
  });
  const visibleRepoGroups = repoGroups;
  // Pages count workflow cards (what an expanded repo renders), not runs.
  const countWorkflows = (group: RepoGroup) => group.workflows.length;
  const pageLayout = createMemo(() => computePageLayout(visibleRepoGroups(), config.itemsPerPage, countWorkflows));
  const pageCount = createMemo(() => pageLayout().pageCount);
  const pageGroups = createMemo(() =>
    slicePageGroups(visibleRepoGroups(), pageLayout().boundaries, pageCount(), page())
  );
  const totalWorkflows = createMemo(() => visibleRepoGroups().reduce((n, g) => n + countWorkflows(g), 0));
  const repoGroupKeys = createMemo(() => groupKeys(pageGroups()), undefined, { equals: arraysShallowEqual });
  const repoGroupIndex = createMemo(() => indexGroups(pageGroups()));

  createEffect(() => {
    const max = pageCount() - 1;
    if (page() > max) setPage(max);
  });

  // Switching between two custom tabs of this type reuses this instance, so each
  // tab starts on its first page.
  createEffect(on(() => props.customTabId, () => setPage(0), { defer: true }));

  createEffect(() => {
    const names = activeRepoNames();
    if (names.length === 0) return;
    pruneLockedRepos(tabKey(), names);
  });

  const highlightedReposActions = createReorderHighlight(
    () => repoGroups().map(g => g.repoFullName),
    () => viewState.lockedRepos[tabKey()] ?? [],
    () => ignoredWorkflowRuns().length,
    () => JSON.stringify(props.customTabId
      ? (viewState.customTabFilters[props.customTabId] ?? {})
      : viewState.tabFilters.actions),
  );

  return (
    <div class="divide-y divide-base-300">
      {/* Toolbar */}
      <div class="flex items-start px-4 py-2 gap-3 compact:py-0.5 compact:gap-2 border-b border-base-300 bg-base-100">
        <div class="flex flex-wrap items-center min-w-0 flex-1 gap-3 compact:gap-2">
          <label class="flex items-center gap-1.5 text-sm text-base-content/70 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={viewState.showPrRuns}
              onChange={(e) => {
                setViewState("showPrRuns", e.currentTarget.checked);
                setPage(0);
              }}
              class="checkbox checkbox-sm checkbox-primary"
            />
            Show PR runs
          </label>
          <FilterToolbar
            groups={actionsFilterGroups}
            values={activeFilters()}
            onChange={(f, v) => {
              handleFilterChange(f, v);
              setPage(0);
            }}
            onResetAll={() => {
              handleResetFilters();
              setPage(0);
            }}
          />
        </div>
        <div class="shrink-0 flex items-center gap-2 py-0.5">
          <ExpandCollapseButtons
            onExpandAll={() => setAllExpanded(tabKey(), true)}
            onCollapseAll={() => setAllExpanded(tabKey(), false)}
          />
          <IgnoreBadge
            items={ignoredWorkflowRuns()}
            onUnignore={unignoreItem}
          />
        </div>
      </div>

      {/* Loading skeleton — only when no data exists yet */}
      <Show when={props.loading && props.workflowRuns.length === 0}>
        <SkeletonRows label="Loading workflow runs" />
      </Show>

      {/* Repo groups + locked stubs */}
      <Show when={(!props.loading || props.workflowRuns.length > 0) && pageGroups().length > 0}>
        <For each={repoGroupKeys()}>
          {(repoName) => {
            const repoGroup = () => repoGroupIndex().get(repoName) ?? { repoFullName: repoName, workflows: [] };
            const isEmpty = () => repoGroup().workflows.length === 0;
            const isExpanded = () => !isEmpty() && isRepoExpanded(tabKey(), repoGroup().repoFullName);

            const sortedWorkflows = createMemo(() =>
              sortWorkflowsByStatus(repoGroup().workflows)
            );
            const workflowKeys = createMemo(
              () => sortedWorkflows().map((w) => w.workflowId),
              undefined,
              { equals: arraysShallowEqual },
            );
            const workflowIndex = createMemo(
              () => new Map(sortedWorkflows().map((w) => [w.workflowId, w])),
            );

            const workflowCounts = createMemo(() => {
              const wfs = repoGroup().workflows;
              const total = wfs.length;
              let passed = 0;
              let failed = 0;
              let running = 0;
              let waiting = 0;
              let pending = 0;
              for (const wf of wfs) {
                const latest = wf.runs[0];
                if (!latest) continue;
                if (latest.status === "in_progress") running++;
                else if (isWorkflowRunWaiting(latest)) waiting++;
                else if (isWorkflowRunPending(latest)) pending++;
                else if (latest.conclusion === "success") passed++;
                else if (latest.conclusion === "failure") failed++;
              }
              return { total, passed, failed, running, waiting, pending };
            });

            return (
              <Show
                when={!isEmpty()}
                fallback={
                  <EmptyLockedRepoRow repoFullName={repoGroup().repoFullName} section="actions" tabKey={tabKey()} />
                }
              >
                <div class="bg-base-100" data-repo-group={repoGroup().repoFullName}>
                  <RepoGroupHeader
                    repoFullName={repoGroup().repoFullName}
                    isExpanded={isExpanded()}
                    isHighlighted={highlightedReposActions().has(repoGroup().repoFullName)}
                    onToggle={() => toggleExpandedRepo(tabKey(), repoGroup().repoFullName)}
                    trailing={
                      <>
                        <RepoGitHubLink repoFullName={repoGroup().repoFullName} section="actions" />
                        <RepoLockControls repoFullName={repoGroup().repoFullName} tabKey={tabKey()} />
                      </>
                    }
                    collapsedSummary={
                      <span class="ml-auto text-xs font-normal text-base-content/60">
                        {workflowCounts().total} workflow{workflowCounts().total !== 1 ? "s" : ""}
                        <Show when={workflowCounts().passed > 0 || workflowCounts().failed > 0 || workflowCounts().running > 0 || workflowCounts().waiting > 0 || workflowCounts().pending > 0}>
                          {": "}
                          <Show when={workflowCounts().passed > 0}>
                            <span>{workflowCounts().passed} passed</span>
                          </Show>
                          <Show when={workflowCounts().passed > 0 && (workflowCounts().failed > 0 || workflowCounts().running > 0 || workflowCounts().waiting > 0 || workflowCounts().pending > 0)}>
                            {", "}
                          </Show>
                          <Show when={workflowCounts().failed > 0}>
                            <span class="text-error font-medium">{workflowCounts().failed} failed</span>
                          </Show>
                          <Show when={workflowCounts().failed > 0 && (workflowCounts().running > 0 || workflowCounts().waiting > 0 || workflowCounts().pending > 0)}>
                            {", "}
                          </Show>
                          <Show when={workflowCounts().running > 0}>
                            <span>{workflowCounts().running} running</span>
                          </Show>
                          <Show when={workflowCounts().running > 0 && (workflowCounts().waiting > 0 || workflowCounts().pending > 0)}>
                            {", "}
                          </Show>
                          <Show when={workflowCounts().waiting > 0}>
                            <span class="text-amber-500 font-medium">{workflowCounts().waiting} pending action</span>
                          </Show>
                          <Show when={workflowCounts().waiting > 0 && workflowCounts().pending > 0}>
                            {", "}
                          </Show>
                          <Show when={workflowCounts().pending > 0}>
                            <span>{workflowCounts().pending} pending condition</span>
                          </Show>
                        </Show>
                      </span>
                    }
                  />
                  <Show when={!isExpanded() && peekUpdates().get(repoGroup().repoFullName)}>
                    {(peek) => (
                      <div class="animate-flash flex items-center gap-2 text-xs text-base-content/70 px-4 py-1.5 border-b border-base-300 bg-base-100">
                        <span class="loading loading-spinner loading-xs text-primary/60" />
                        <span class="truncate flex-1">{peek().itemLabel}</span>
                        <span class="badge badge-xs badge-primary">{peek().newStatus}</span>
                      </div>
                    )}
                  </Show>

                  {/* Workflow cards grid */}
                  <Show when={isExpanded()}>
                    <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 p-3 cv-auto [--cv-intrinsic-size:100px]">
                      <For each={workflowKeys()}>
                        {(wfId) => {
                          const wfGroup = () =>
                            workflowIndex().get(wfId) ?? { workflowId: wfId, workflowName: "", runs: [] };
                          const wfKey = `${repoGroup().repoFullName}:${wfId}`;
                          const isWfExpanded = () => expandedWorkflows[wfKey] ?? false;

                          return (
                            <div class={isWfExpanded() ? "col-span-full" : ""}>
                              <WorkflowSummaryCard
                                workflowName={wfGroup().workflowName}
                                runs={wfGroup().runs}
                                expanded={isWfExpanded()}
                                onToggle={() => toggleWorkflow(wfKey)}
                                onIgnoreRun={handleIgnore}
                                refreshTick={props.refreshTick}
                                hotPollingRunIds={props.hotPollingRunIds}
                                flashingRunIds={flashingRunIds()}
                              />
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  </Show>
                </div>
              </Show>
            );
          }}
        </For>
      </Show>

      {/* Empty state — shown when no actual items, whether or not locked stubs appear above */}
      <Show when={(!props.loading || props.workflowRuns.length > 0) && filteredRuns().length === 0}>
        <div class="p-8 text-center text-base-content/50">
          <p class="text-sm">No workflow runs found.</p>
        </div>
      </Show>

      <Show when={!props.loading || props.workflowRuns.length > 0}>
        <PaginationControls
          page={page()}
          pageCount={pageCount()}
          totalItems={totalWorkflows()}
          itemLabel="workflow"
          onPrev={() => setPage((p) => Math.max(0, p - 1))}
          onNext={() => setPage((p) => Math.min(pageCount() - 1, p + 1))}
        />
      </Show>

      {/* Upstream repos exclusion note */}
      <Show when={props.hasUpstreamRepos}>
        <p class="text-xs text-base-content/40 text-center py-2">
          Workflow runs are not tracked for upstream repositories.
        </p>
      </Show>
    </div>
  );
}
