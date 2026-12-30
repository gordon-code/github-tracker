import { Show } from "solid-js";
import { getEntryTrouble, type EntryTrouble } from "../../../shared/merge-queue";
import { isSafeGitHubUrl } from "../../lib/url";
import { mergeQueueState } from "../../stores/merge-queue";
import { Tooltip } from "./Tooltip";

export interface MergeQueueBadgeProps {
  prId: number;
  compact?: boolean;
}

const TROUBLE_TEXT: Record<EntryTrouble, { badge: string; sentence: string }> = {
  conflict: { badge: "Queue: conflict", sentence: "conflicts with the base branch or a pull request ahead of it" },
  checks_failed: { badge: "Queue: checks failed", sentence: "checks failed" },
  unmergeable: { badge: "Queue: can't merge", sentence: "GitHub can't merge it as it is" },
};

function describeBadge(prId: number) {
  const member = mergeQueueState.members[prId];
  if (!member?.inQueue) return null;
  const queueId = member.queueId;
  const queue =
    queueId !== null && !mergeQueueState.unreadableQueueIds[queueId]
      ? mergeQueueState.queues.find((q) => q.id === queueId)
      : undefined;
  const entry = queue?.entries.find((e) => e.prId === prId) ?? null;
  // A holdover PR missing from a complete fetched queue keeps its badge for one tick
  // without displaying a potentially colliding or outdated position number.
  const missingFromCompleteQueue = Boolean(queue && !entry && queue.totalCount > 0 && queue.totalCount <= queue.entries.length);
  const position = missingFromCompleteQueue ? null : (entry?.position ?? member.position);
  if (!missingFromCompleteQueue && position === null) return null;

  const total = queue && entry && queue.totalCount > 0 ? ` of ${queue.totalCount}` : "";
  const state = entry?.state ?? member.entryState;
  const trouble = state && getEntryTrouble(state, entry);
  const checks = entry?.checks;
  const details = trouble
    ? `, ${TROUBLE_TEXT[trouble].sentence}`
    : checks && checks.total > 0
      ? `, ${checks.finished} of ${checks.total} checks finished`
      : "";
  const url = (entry ? queue?.url : undefined) ?? member.url;
  return {
    compactText: position !== null ? `Q${position}` : "Q",
    text: trouble
      ? TROUBLE_TEXT[trouble].badge
      : position === null
        ? "In queue"
        : total
          ? `Queue ${position}${total}`
          : `Queue #${position}`,
    label: position === null ? `In the merge queue${details}` : `Number ${position}${total} in the merge queue${details}`,
    color: trouble ? "badge-error" : "badge-info badge-outline",
    href: isSafeGitHubUrl(url) ? url : undefined,
  };
}

export default function MergeQueueBadge(props: MergeQueueBadgeProps) {
  return (
    <Show when={describeBadge(props.prId)}>
      {(badge) => {
        const text = () => (props.compact ? badge().compactText : badge().text);
        const badgeClass = () => `badge ${badge().color} font-mono whitespace-nowrap ${props.compact ? "badge-xs" : "badge-sm"}`;
        return (
          <Tooltip content={badge().label} focusable={!badge().href}>
            <Show
              when={badge().href}
              fallback={
                <span data-testid="merge-queue-badge" aria-label={badge().label} class={badgeClass()}>
                  {text()}
                </span>
              }
            >
              {(href) => (
                <a
                  data-testid="merge-queue-badge"
                  href={href()}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={badge().label}
                  class={badgeClass()}
                  onClick={(e) => e.stopPropagation()}
                >
                  {text()}
                </a>
              )}
            </Show>
          </Tooltip>
        );
      }}
    </Show>
  );
}
