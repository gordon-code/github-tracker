import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import type { RepoRef, RepoEntry } from "../../../src/app/services/api";

// Mock getClient before importing component
const mockRequest = vi.fn().mockResolvedValue({ data: {} });
vi.mock("../../../src/app/services/github", () => ({
  getClient: () => ({ request: mockRequest }),
}));

vi.mock("../../../src/app/stores/auth", () => ({
  user: () => ({ login: "testuser", name: "Test User", avatar_url: "" }),
  token: () => "fake-token",
  onAuthCleared: vi.fn(),
}));

// Mock api module functions
vi.mock("../../../src/app/services/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/app/services/api")>();
  return {
    ...actual,
    fetchOrgs: vi.fn().mockResolvedValue([
      { login: "myorg", avatarUrl: "", type: "org" },
      { login: "otherog", avatarUrl: "", type: "org" },
      { login: "stale-org", avatarUrl: "", type: "org" },
      { login: "active-org", avatarUrl: "", type: "org" },
    ]),
    fetchRepos: vi.fn(),
    discoverUpstreamRepos: vi.fn().mockResolvedValue([]),
  };
});

import * as api from "../../../src/app/services/api";
import RepoSelector from "../../../src/app/components/onboarding/RepoSelector";

const myorgRepos: RepoEntry[] = [
  { owner: "myorg", name: "repo-a", fullName: "myorg/repo-a", pushedAt: "2026-03-20T10:00:00Z" },
  { owner: "myorg", name: "repo-b", fullName: "myorg/repo-b", pushedAt: "2026-03-22T10:00:00Z" },
];

const otherorgRepos: RepoEntry[] = [
  { owner: "otherog", name: "repo-c", fullName: "otherog/repo-c", pushedAt: "2026-03-10T10:00:00Z" },
];

describe("RepoSelector", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it("shows loading while fetching repos", async () => {
    vi.mocked(api.fetchRepos).mockReturnValue(new Promise(() => {}));
    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={vi.fn()} />
    ));
    // Loading indicator should appear
    await waitFor(() => {
      screen.getByText(/Loading repos/i);
    });
  });

  it("renders repos grouped by org", async () => {
    vi.mocked(api.fetchRepos).mockImplementation((_client, org) => {
      if (org === "myorg") return Promise.resolve(myorgRepos);
      return Promise.resolve(otherorgRepos);
    });

    render(() => (
      <RepoSelector selectedOrgs={["myorg", "otherog"]} selected={[]} onChange={vi.fn()} />
    ));

    await waitFor(() => {
      screen.getByText("repo-a");
      screen.getByText("repo-b");
      screen.getByText("repo-c");
    });

    // Org headers shown
    screen.getByText("myorg");
    screen.getByText("otherog");
  });

  it("onChange called when repo toggled", async () => {
    const user = userEvent.setup();
    vi.mocked(api.fetchRepos).mockResolvedValue(myorgRepos);
    const onChange = vi.fn();

    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={onChange} />
    ));

    await waitFor(() => {
      screen.getByText("repo-a");
    });

    const checkboxes = screen.getAllByRole("checkbox");
    const repoACheckbox = checkboxes.find((cb) => {
      const label = cb.closest("label");
      return label?.textContent?.includes("repo-a");
    });

    await user.click(repoACheckbox!);
    expect(onChange).toHaveBeenCalledWith([
      expect.objectContaining({ owner: "myorg", name: "repo-a", fullName: "myorg/repo-a" }),
    ]);
    const result = onChange.mock.calls[0][0] as RepoRef[];
    expect(result[0]).not.toHaveProperty("pushedAt");
  });

  it("filters repos by text input", async () => {
    const user = userEvent.setup();
    vi.mocked(api.fetchRepos).mockResolvedValue(myorgRepos);

    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={vi.fn()} />
    ));

    await waitFor(() => {
      screen.getByText("repo-a");
    });

    const filterInput = screen.getByPlaceholderText(/Filter repos/i);
    await user.type(filterInput, "repo-a");

    await waitFor(() => {
      screen.getByText("repo-a");
      expect(screen.queryByText("repo-b")).toBeNull();
    });
  });

  it("per-org Select All selects all repos in that org", async () => {
    const user = userEvent.setup();
    vi.mocked(api.fetchRepos).mockResolvedValue(myorgRepos);
    const onChange = vi.fn();

    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={onChange} />
    ));

    await waitFor(() => {
      screen.getByText("repo-a");
    });

    // With a single org: [global Select All, per-org Select All] — click the per-org (last) one
    const selectAllBtns = screen.getAllByText("Select All");
    await user.click(selectAllBtns[selectAllBtns.length - 1]);

    expect(onChange).toHaveBeenCalled();
    const result = onChange.mock.calls[0][0] as RepoRef[];
    expect(result.map((r) => r.fullName)).toContain("myorg/repo-a");
    expect(result.map((r) => r.fullName)).toContain("myorg/repo-b");
    for (const r of result) {
      expect(r).not.toHaveProperty("pushedAt");
    }
  });

  it("per-org Deselect All deselects all repos in that org", async () => {
    const user = userEvent.setup();
    vi.mocked(api.fetchRepos).mockResolvedValue(myorgRepos);
    const onChange = vi.fn();

    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={myorgRepos.map((r) => ({ owner: r.owner, name: r.name, fullName: r.fullName }))} onChange={onChange} />
    ));

    await waitFor(() => {
      screen.getByText("repo-a");
    });

    const deselectAllBtns = screen.getAllByText("Deselect All");
    await user.click(deselectAllBtns[deselectAllBtns.length - 1]);

    expect(onChange).toHaveBeenCalled();
    const result = onChange.mock.calls[0][0] as RepoRef[];
    expect(result.map((r) => r.fullName)).not.toContain("myorg/repo-a");
    expect(result.map((r) => r.fullName)).not.toContain("myorg/repo-b");
  });

  it("shows error and retry button on fetch failure", async () => {
    vi.mocked(api.fetchRepos).mockRejectedValue(new Error("Network error"));

    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={vi.fn()} />
    ));

    await waitFor(() => {
      screen.getByText(/Network error/i);
      screen.getByText("Retry");
    });
  });

  it("clicking Retry re-fetches repos for that org", async () => {
    const user = userEvent.setup();
    vi.mocked(api.fetchRepos)
      .mockRejectedValueOnce(new Error("Network error"))
      .mockResolvedValueOnce(myorgRepos);

    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={vi.fn()} />
    ));

    await waitFor(() => {
      screen.getByText("Retry");
    });

    await user.click(screen.getByText("Retry"));

    await waitFor(() => {
      screen.getByText("repo-a");
    });
  });

  it("shows selected repo count", async () => {
    vi.mocked(api.fetchRepos).mockResolvedValue(myorgRepos);

    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={myorgRepos.map((r) => ({ owner: r.owner, name: r.name, fullName: r.fullName }))} onChange={vi.fn()} />
    ));

    await waitFor(() => {
      screen.getByText(/2 repos selected/i);
    });
  });

  it("shows relative time next to each repo", async () => {
    vi.spyOn(Date, "now").mockReturnValue(new Date("2026-03-24T12:00:00Z").getTime());
    vi.mocked(api.fetchRepos).mockResolvedValue(myorgRepos);
    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={vi.fn()} />
    ));
    await waitFor(() => {
      screen.getByText("4 days ago");
      screen.getByText("2 days ago");
    });
  });

  it("shows personal org first, then remaining orgs alphabetically", async () => {
    vi.mocked(api.fetchOrgs).mockResolvedValue([
      { login: "zebra-org", avatarUrl: "", type: "org" },
      { login: "testuser", avatarUrl: "", type: "user" },
      { login: "alpha-org", avatarUrl: "", type: "org" },
    ]);
    vi.mocked(api.fetchRepos).mockImplementation((_client, org) => {
      return Promise.resolve([
        { owner: org, name: "repo", fullName: `${org}/repo`, pushedAt: "2026-03-20T00:00:00Z" },
      ]);
    });
    render(() => (
      <RepoSelector selectedOrgs={["zebra-org", "testuser", "alpha-org"]} selected={[]} onChange={vi.fn()} />
    ));
    await waitFor(() => {
      expect(screen.getAllByText("repo").length).toBe(3);
    });
    const orgHeaders = screen.getAllByText(/^(testuser|alpha-org|zebra-org)$/);
    expect(orgHeaders[0].textContent).toBe("testuser");
    expect(orgHeaders[1].textContent).toBe("alpha-org");
    expect(orgHeaders[2].textContent).toBe("zebra-org");
  });

  it("does not show timestamp for repos with null pushedAt", async () => {
    const reposWithNull: RepoEntry[] = [
      { owner: "myorg", name: "empty-repo", fullName: "myorg/empty-repo", pushedAt: null },
    ];
    vi.mocked(api.fetchRepos).mockResolvedValue(reposWithNull);
    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={vi.fn()} />
    ));
    await waitFor(() => {
      screen.getByText("empty-repo");
    });
    expect(screen.queryByText(/ago|yesterday|just now|last/i)).toBeNull();
  });

  it("global Select All strips pushedAt from onChange payload", async () => {
    const user = userEvent.setup();
    vi.mocked(api.fetchRepos).mockImplementation((_client, org) => {
      if (org === "myorg") return Promise.resolve(myorgRepos);
      return Promise.resolve(otherorgRepos);
    });
    const onChange = vi.fn();
    render(() => (
      <RepoSelector selectedOrgs={["myorg", "otherog"]} selected={[]} onChange={onChange} />
    ));
    await waitFor(() => {
      screen.getByText("repo-a");
      screen.getByText("repo-c");
    });
    // The first "Select All" button is the global one in the header
    const selectAllBtns = screen.getAllByText("Select All");
    await user.click(selectAllBtns[0]);
    expect(onChange).toHaveBeenCalled();
    const result = onChange.mock.calls[0][0] as RepoRef[];
    expect(result.length).toBe(3);
    for (const r of result) {
      expect(r).not.toHaveProperty("pushedAt");
    }
  });

  it("sorts orgs alphabetically regardless of repo activity", async () => {
    vi.mocked(api.fetchOrgs).mockResolvedValue([
      { login: "stale-org", avatarUrl: "", type: "org" },
      { login: "active-org", avatarUrl: "", type: "org" },
    ]);
    const staleRepos: RepoEntry[] = [
      { owner: "stale-org", name: "old-repo", fullName: "stale-org/old-repo", pushedAt: "2025-01-01T00:00:00Z" },
    ];
    const activeRepos: RepoEntry[] = [
      { owner: "active-org", name: "new-repo", fullName: "active-org/new-repo", pushedAt: "2026-03-23T00:00:00Z" },
    ];
    vi.mocked(api.fetchRepos).mockImplementation((_client, org) => {
      if (org === "stale-org") return Promise.resolve(staleRepos);
      return Promise.resolve(activeRepos);
    });
    render(() => (
      <RepoSelector selectedOrgs={["stale-org", "active-org"]} selected={[]} onChange={vi.fn()} />
    ));
    await waitFor(() => {
      screen.getByText("old-repo");
      screen.getByText("new-repo");
    });
    const orgHeaders = screen.getAllByText(/^(active-org|stale-org)$/);
    // Alphabetical: active-org before stale-org, regardless of pushedAt
    expect(orgHeaders[0].textContent).toBe("active-org");
    expect(orgHeaders[1].textContent).toBe("stale-org");
  });

  it("each org group has a scrollable region with aria-label", async () => {
    vi.mocked(api.fetchRepos).mockImplementation((_client, org) => {
      if (org === "myorg") return Promise.resolve(myorgRepos);
      return Promise.resolve(otherorgRepos);
    });
    render(() => (
      <RepoSelector selectedOrgs={["myorg", "otherog"]} selected={[]} onChange={vi.fn()} />
    ));
    await waitFor(() => {
      screen.getByText("repo-a");
      screen.getByText("repo-c");
    });
    screen.getByRole("region", { name: "myorg repositories" });
    screen.getByRole("region", { name: "otherog repositories" });
  });

  it("scroll container has max-h-[300px] and overflow-y-auto classes", async () => {
    vi.mocked(api.fetchRepos).mockResolvedValue(myorgRepos);
    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={vi.fn()} />
    ));
    await waitFor(() => {
      screen.getByText("repo-a");
    });
    const region = screen.getByRole("region", { name: "myorg repositories" });
    const scrollContainer = region.querySelector(".max-h-\\[300px\\]")!;
    expect(scrollContainer).not.toBeNull();
    expect(scrollContainer.classList.contains("overflow-y-auto")).toBe(true);
  });

  it("skips internal fetchOrgs when orgEntries prop is provided", async () => {
    vi.mocked(api.fetchOrgs).mockClear();
    vi.mocked(api.fetchRepos).mockResolvedValue(myorgRepos);
    const preloaded = [
      { login: "myorg", avatarUrl: "", type: "org" as const },
    ];
    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        orgEntries={preloaded}
        selected={[]}
        onChange={vi.fn()}
      />
    ));
    await waitFor(() => {
      screen.getByText("repo-a");
    });
    expect(api.fetchOrgs).not.toHaveBeenCalled();
  });

  it("per-org Select All is disabled when all repos already selected (non-accordion)", async () => {
    vi.mocked(api.fetchRepos).mockResolvedValue(myorgRepos);
    const allSelected: RepoRef[] = myorgRepos.map((r) => ({ owner: r.owner, name: r.name, fullName: r.fullName }));

    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={allSelected} onChange={vi.fn()} />
    ));

    await waitFor(() => {
      screen.getByText("repo-a");
    });

    // Non-accordion: per-org Select All is in the header
    const selectAllBtns = screen.getAllByText("Select All");
    const perOrgSelectAll = selectAllBtns[selectAllBtns.length - 1] as HTMLButtonElement;
    expect(perOrgSelectAll.disabled).toBe(true);
  });

  it("per-org Deselect All is disabled when no repos selected (non-accordion)", async () => {
    vi.mocked(api.fetchRepos).mockResolvedValue(myorgRepos);

    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={vi.fn()} />
    ));

    await waitFor(() => {
      screen.getByText("repo-a");
    });

    // Non-accordion: per-org Deselect All is in the header
    const deselectAllBtns = screen.getAllByText("Deselect All");
    const perOrgDeselectAll = deselectAllBtns[deselectAllBtns.length - 1] as HTMLButtonElement;
    expect(perOrgDeselectAll.disabled).toBe(true);
  });

  it("renders Fork badge and muted repo name styling for fork repos, and normal styling for non-forks", async () => {
    const reposWithFork: RepoEntry[] = [
      { owner: "myorg", name: "source-repo", fullName: "myorg/source-repo", pushedAt: "2026-03-20T10:00:00Z", isFork: false },
      { owner: "myorg", name: "forked-repo", fullName: "myorg/forked-repo", pushedAt: "2026-03-21T10:00:00Z", isFork: true },
      { owner: "myorg", name: "omitted-fork-repo", fullName: "myorg/omitted-fork-repo", pushedAt: "2026-03-22T10:00:00Z" },
    ];
    vi.mocked(api.fetchRepos).mockResolvedValue(reposWithFork);

    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={vi.fn()} />
    ));

    await waitFor(() => {
      screen.getByText("source-repo");
      screen.getByText("forked-repo");
      screen.getByText("omitted-fork-repo");
    });

    const sourceSpan = screen.getByText("source-repo");
    const forkedSpan = screen.getByText("forked-repo");
    const omittedSpan = screen.getByText("omitted-fork-repo");

    expect(sourceSpan.classList.contains("text-base-content")).toBe(true);
    expect(sourceSpan.classList.contains("text-base-content/60")).toBe(false);

    expect(forkedSpan.classList.contains("text-base-content/60")).toBe(true);
    expect(forkedSpan.classList.contains("text-base-content")).toBe(false);

    expect(omittedSpan.classList.contains("text-base-content")).toBe(true);
    expect(omittedSpan.classList.contains("text-base-content/60")).toBe(false);

    const forkBadges = screen.getAllByText("Fork");
    expect(forkBadges).toHaveLength(1);
    expect(forkBadges[0].classList.contains("badge-ghost")).toBe(true);
    expect(forkedSpan.parentElement?.contains(forkBadges[0])).toBe(true);
  });

  it("strips isFork and pushedAt when toggling a fork repo or clicking Select All", async () => {
    const user = userEvent.setup();
    const reposWithFork: RepoEntry[] = [
      { owner: "myorg", name: "forked-repo", fullName: "myorg/forked-repo", pushedAt: "2026-03-21T10:00:00Z", isFork: true },
      { owner: "myorg", name: "source-repo", fullName: "myorg/source-repo", pushedAt: "2026-03-20T10:00:00Z", isFork: false },
    ];
    vi.mocked(api.fetchRepos).mockResolvedValue(reposWithFork);
    const onChange = vi.fn();

    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={onChange} />
    ));

    await waitFor(() => {
      screen.getByText("forked-repo");
    });

    const checkboxes = screen.getAllByRole("checkbox");
    const forkCheckbox = checkboxes.find((cb) =>
      cb.closest("label")?.textContent?.includes("forked-repo")
    );
    await user.click(forkCheckbox!);

    expect(onChange).toHaveBeenCalledTimes(1);
    const toggledResult = onChange.mock.calls[0][0] as RepoRef[];
    expect(toggledResult).toEqual([
      { owner: "myorg", name: "forked-repo", fullName: "myorg/forked-repo" },
    ]);
    expect(toggledResult[0]).not.toHaveProperty("isFork");
    expect(toggledResult[0]).not.toHaveProperty("pushedAt");

    onChange.mockClear();
    const selectAllBtns = screen.getAllByText("Select All");
    await user.click(selectAllBtns[0]);

    expect(onChange).toHaveBeenCalledTimes(1);
    const selectAllResult = onChange.mock.calls[0][0] as RepoRef[];
    expect(selectAllResult).toHaveLength(2);
    for (const r of selectAllResult) {
      expect(r).not.toHaveProperty("isFork");
      expect(r).not.toHaveProperty("pushedAt");
    }
  });

  it("auto-prunes archived/removed selected repos on load and unmonitors pruned monitored repos", async () => {
    vi.mocked(api.fetchRepos).mockResolvedValue(myorgRepos);
    const onChange = vi.fn();
    const onMonitorToggle = vi.fn();
    const archivedRepo: RepoRef = {
      owner: "myorg",
      name: "archived-repo",
      fullName: "myorg/archived-repo",
    };
    const liveRepo: RepoRef = {
      owner: "myorg",
      name: "repo-a",
      fullName: "myorg/repo-a",
    };

    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={[liveRepo, archivedRepo]}
        onChange={onChange}
        monitoredRepos={[archivedRepo]}
        onMonitorToggle={onMonitorToggle}
      />
    ));

    await waitFor(() => {
      screen.getByText("repo-a");
      expect(onChange).toHaveBeenCalledWith([liveRepo]);
    });

    expect(onMonitorToggle).toHaveBeenCalledWith(archivedRepo, false);
  });

  it("does not prune pre-selected repos for a failed org until Retry succeeds", async () => {
    const user = userEvent.setup();
    vi.mocked(api.fetchOrgs).mockResolvedValue([
      { login: "myorg", avatarUrl: "", type: "org" },
      { login: "beta-org", avatarUrl: "", type: "org" },
    ]);
    vi.mocked(api.fetchRepos).mockImplementation((_client, org) => {
      if (org === "myorg") return Promise.resolve(myorgRepos);
      return Promise.reject(new Error("beta-org network failure"));
    });

    const onChange = vi.fn();
    const liveMyorgRepo: RepoRef = { owner: "myorg", name: "repo-a", fullName: "myorg/repo-a" };
    const staleBetaRepo: RepoRef = { owner: "beta-org", name: "archived-beta", fullName: "beta-org/archived-beta" };

    render(() => (
      <RepoSelector
        selectedOrgs={["myorg", "beta-org"]}
        selected={[liveMyorgRepo, staleBetaRepo]}
        onChange={onChange}
      />
    ));

    await waitFor(() => {
      screen.getByText("repo-a");
      screen.getByText(/beta-org network failure/i);
      screen.getByText("Retry");
    });

    // Neither myorg/repo-a (present) nor beta-org/archived-beta (org failed) should be pruned
    expect(onChange).not.toHaveBeenCalled();

    // Now make Retry succeed for beta-org without archived-beta in the returned list
    const betaLiveRepos: RepoEntry[] = [
      { owner: "beta-org", name: "live-beta", fullName: "beta-org/live-beta", pushedAt: "2026-03-20T10:00:00Z" },
    ];
    vi.mocked(api.fetchRepos).mockResolvedValueOnce(betaLiveRepos);

    await user.click(screen.getByText("Retry"));

    await waitFor(() => {
      screen.getByText("live-beta");
      expect(onChange).toHaveBeenCalledWith([liveMyorgRepo]);
    });
  });

  it("does not prune pre-selected repos when an org hits REPO_CAP (1000 repos)", async () => {
    const cappedRepos: RepoEntry[] = Array.from({ length: 1000 }, (_, i) => ({
      owner: "myorg",
      name: `repo-${i}`,
      fullName: `myorg/repo-${i}`,
      pushedAt: "2026-03-20T10:00:00Z",
    }));
    vi.mocked(api.fetchRepos).mockResolvedValue(cappedRepos);

    const onChange = vi.fn();
    const olderSelectedRepo: RepoRef = {
      owner: "myorg",
      name: "older-repo-1001",
      fullName: "myorg/older-repo-1001",
    };

    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={[olderSelectedRepo]}
        onChange={onChange}
      />
    ));

    await waitFor(() => {
      screen.getByText("repo-0");
    });

    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("RepoSelector — upstream discovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.mocked(api.fetchRepos).mockResolvedValue(myorgRepos);
    vi.mocked(api.discoverUpstreamRepos).mockResolvedValue([]);
    mockRequest.mockReset().mockResolvedValue({ data: {} });
  });

  it("does not call discoverUpstreamRepos when showUpstreamDiscovery is false (default)", async () => {
    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={vi.fn()} />
    ));
    await waitFor(() => {
      screen.getByText("repo-a");
    });
    // Verify discoverUpstreamRepos was never called after repos finished loading.
    // waitFor above already ensures the async effect settled (fetchRepos resolved),
    // so no additional delay is needed.
    expect(api.discoverUpstreamRepos).not.toHaveBeenCalled();
  });

  it("does not render Upstream Repositories heading when showUpstreamDiscovery is false", async () => {
    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={vi.fn()} />
    ));
    await waitFor(() => screen.getByText("repo-a"));
    expect(screen.queryByText("Upstream Repositories")).toBeNull();
  });

  it("renders Upstream Repositories heading when showUpstreamDiscovery is true", async () => {
    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={[]}
        onChange={vi.fn()}
        showUpstreamDiscovery={true}
        upstreamRepos={[]}
        onUpstreamChange={vi.fn()}
      />
    ));
    await waitFor(() => {
      screen.getByText("Upstream Repositories");
    });
  });

  it("calls discoverUpstreamRepos after org repos load when showUpstreamDiscovery is true", async () => {
    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={[]}
        onChange={vi.fn()}
        showUpstreamDiscovery={true}
        upstreamRepos={[]}
        onUpstreamChange={vi.fn()}
      />
    ));
    await waitFor(() => {
      expect(api.discoverUpstreamRepos).toHaveBeenCalledOnce();
    });
    expect(api.discoverUpstreamRepos).toHaveBeenCalledWith(
      expect.anything(),
      "testuser",
      expect.any(Set),
      undefined
    );
  });

  it("shows discovered repos as checkboxes", async () => {
    const discovered: RepoRef[] = [
      { owner: "upstream-owner", name: "upstream-repo", fullName: "upstream-owner/upstream-repo" },
    ];
    vi.mocked(api.discoverUpstreamRepos).mockResolvedValue(discovered);

    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={[]}
        onChange={vi.fn()}
        showUpstreamDiscovery={true}
        upstreamRepos={[]}
        onUpstreamChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("upstream-owner/upstream-repo");
    });
  });

  it("selecting a discovered repo calls onUpstreamChange", async () => {
    const user = userEvent.setup();
    const discovered: RepoRef[] = [
      { owner: "upstream-owner", name: "upstream-repo", fullName: "upstream-owner/upstream-repo" },
    ];
    vi.mocked(api.discoverUpstreamRepos).mockResolvedValue(discovered);
    const onUpstreamChange = vi.fn();

    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={[]}
        onChange={vi.fn()}
        showUpstreamDiscovery={true}
        upstreamRepos={[]}
        onUpstreamChange={onUpstreamChange}
      />
    ));

    await waitFor(() => {
      screen.getByText("upstream-owner/upstream-repo");
    });

    const checkboxes = screen.getAllByRole("checkbox");
    const upstreamCheckbox = checkboxes.find((cb) => {
      const label = cb.closest("label");
      return label?.textContent?.includes("upstream-owner/upstream-repo");
    });
    await user.click(upstreamCheckbox!);

    expect(onUpstreamChange).toHaveBeenCalledWith([discovered[0]]);
  });

  it("discovered repos already in selectedRepos are excluded from the excludeSet passed to discoverUpstreamRepos", async () => {
    const selected: RepoRef[] = [
      { owner: "myorg", name: "repo-a", fullName: "myorg/repo-a" },
    ];

    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={selected}
        onChange={vi.fn()}
        showUpstreamDiscovery={true}
        upstreamRepos={[]}
        onUpstreamChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      expect(api.discoverUpstreamRepos).toHaveBeenCalled();
    });

    const excludeSet = vi.mocked(api.discoverUpstreamRepos).mock.calls[0][2];
    expect(excludeSet.has("myorg/repo-a")).toBe(true);
  });

  it("shows workflow runs note text", async () => {
    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={[]}
        onChange={vi.fn()}
        showUpstreamDiscovery={true}
        upstreamRepos={[]}
        onUpstreamChange={vi.fn()}
      />
    ));
    await waitFor(() => {
      screen.getByText(/workflow runs are not/i);
    });
  });

  it("manual entry: stores GitHub's spelling of the repository", async () => {
    mockRequest.mockResolvedValueOnce({ data: { owner: { login: "Some-Owner" }, name: "Some-Repo", full_name: "Some-Owner/Some-Repo" } });
    const user = userEvent.setup();
    const onUpstreamChange = vi.fn();

    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={[]}
        onChange={vi.fn()}
        showUpstreamDiscovery={true}
        upstreamRepos={[]}
        onUpstreamChange={onUpstreamChange}
      />
    ));

    await waitFor(() => {
      screen.getByText("Upstream Repositories");
    });

    const input = screen.getByRole("textbox", { name: /add upstream repo/i });
    await user.type(input, "some-owner/some-repo");
    await user.click(screen.getByRole("button", { name: /^Add$/ }));

    expect(onUpstreamChange).toHaveBeenCalledWith([
      { owner: "Some-Owner", name: "Some-Repo", fullName: "Some-Owner/Some-Repo" },
    ]);
  });

  it("rejects the former name of an already selected repository", async () => {
    const user = userEvent.setup();
    const onUpstreamChange = vi.fn();
    mockRequest.mockResolvedValueOnce({ data: { owner: { login: "Org" }, name: "Current", full_name: "Org/Current" } });
    render(() => (
      <RepoSelector selectedOrgs={["myorg"]} selected={[]} onChange={vi.fn()} showUpstreamDiscovery={true}
        upstreamRepos={[{ owner: "org", name: "current", fullName: "org/current" }]}
        onUpstreamChange={onUpstreamChange} />
    ));
    await user.type(await screen.findByRole("textbox", { name: /add upstream repo/i }), "org/old");
    await user.click(screen.getByRole("button", { name: /^Add$/ }));
    expect(onUpstreamChange).not.toHaveBeenCalled();
    screen.getByText(/already in upstream/i);
  });

  it("manual entry: invalid format (no slash) shows validation error", async () => {
    const user = userEvent.setup();

    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={[]}
        onChange={vi.fn()}
        showUpstreamDiscovery={true}
        upstreamRepos={[]}
        onUpstreamChange={vi.fn()}
      />
    ));

    await waitFor(() => screen.getByText("Upstream Repositories"));

    const input = screen.getByRole("textbox", { name: /add upstream repo/i });
    await user.type(input, "noslash");
    await user.click(screen.getByRole("button", { name: /^Add$/ }));

    screen.getByText(/format must be owner\/repo/i);
  });

  it("manual entry: duplicate from selectedRepos shows duplicate error", async () => {
    const user = userEvent.setup();
    const selected: RepoRef[] = [
      { owner: "myorg", name: "repo-a", fullName: "myorg/repo-a" },
    ];

    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={selected}
        onChange={vi.fn()}
        showUpstreamDiscovery={true}
        upstreamRepos={[]}
        onUpstreamChange={vi.fn()}
      />
    ));

    await waitFor(() => screen.getByText("Upstream Repositories"));

    const input = screen.getByRole("textbox", { name: /add upstream repo/i });
    await user.type(input, "myorg/repo-a");
    await user.click(screen.getByRole("button", { name: /^Add$/ }));

    screen.getByText(/already in your selected/i);
  });

  it("manual entry: duplicate from upstream repos shows duplicate error", async () => {
    const user = userEvent.setup();

    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={[]}
        onChange={vi.fn()}
        showUpstreamDiscovery={true}
        upstreamRepos={[{ owner: "upstream-org", name: "upstream-repo", fullName: "upstream-org/upstream-repo" }]}
        onUpstreamChange={vi.fn()}
      />
    ));

    await waitFor(() => screen.getByText("Upstream Repositories"));

    const input = screen.getByRole("textbox", { name: /add upstream repo/i });
    await user.type(input, "upstream-org/upstream-repo");
    await user.click(screen.getByRole("button", { name: /^Add$/ }));

    screen.getByText(/already in upstream/i);
  });

  it("manual entry: duplicate from discovered repos shows discovered error", async () => {
    const user = userEvent.setup();
    const discovered: RepoRef[] = [
      { owner: "disc-org", name: "disc-repo", fullName: "disc-org/disc-repo" },
    ];
    vi.mocked(api.discoverUpstreamRepos).mockResolvedValue(discovered);

    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={[]}
        onChange={vi.fn()}
        showUpstreamDiscovery={true}
        upstreamRepos={[]}
        onUpstreamChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("disc-org/disc-repo");
    });

    const input = screen.getByRole("textbox", { name: /add upstream repo/i });
    await user.type(input, "disc-org/disc-repo");
    await user.click(screen.getByRole("button", { name: /^Add$/ }));

    screen.getByText(/already discovered/i);
  });

  it("manual entry: shows error when repo does not exist (404)", async () => {
    const user = userEvent.setup();
    mockRequest.mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 }));

    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={[]}
        onChange={vi.fn()}
        showUpstreamDiscovery={true}
        upstreamRepos={[]}
        onUpstreamChange={vi.fn()}
      />
    ));

    await waitFor(() => screen.getByText("Upstream Repositories"));

    const input = screen.getByRole("textbox", { name: /add upstream repo/i });
    await user.type(input, "nonexistent-org/no-repo");
    await user.click(screen.getByRole("button", { name: /^Add$/ }));

    await waitFor(() => {
      screen.getByText(/repository not found/i);
    });
  });

  it("filters out discovered repos owned by selectedOrgs or currentUser.login while keeping external upstream repos", async () => {
    const discovered: RepoRef[] = [
      { owner: "myorg", name: "archived-repo", fullName: "myorg/archived-repo" },
      { owner: "MyOrg", name: "case-variant-repo", fullName: "MyOrg/case-variant-repo" },
      { owner: "testuser", name: "archived-personal", fullName: "testuser/archived-personal" },
      { owner: "external-org", name: "genuine-upstream", fullName: "external-org/genuine-upstream" },
    ];
    vi.mocked(api.discoverUpstreamRepos).mockResolvedValue(discovered);

    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={[]}
        onChange={vi.fn()}
        showUpstreamDiscovery={true}
        upstreamRepos={[]}
        onUpstreamChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("external-org/genuine-upstream");
    });

    expect(screen.queryByText("myorg/archived-repo")).toBeNull();
    expect(screen.queryByText("MyOrg/case-variant-repo")).toBeNull();
    expect(screen.queryByText("testuser/archived-personal")).toBeNull();
  });
});

// ── Monitor toggle (C4) ────────────────────────────────────────────────────────

describe("RepoSelector — monitor toggle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.fetchRepos).mockImplementation((_client, org) => {
      if (org === "myorg") return Promise.resolve(myorgRepos);
      return Promise.resolve([]);
    });
  });

  it("does not render monitor toggle when onMonitorToggle prop is absent", async () => {
    const selected: RepoRef[] = [{ owner: "myorg", name: "repo-a", fullName: "myorg/repo-a" }];
    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={selected}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => screen.getByText("repo-a"));
    expect(screen.queryByLabelText(/monitor all activity/i)).toBeNull();
  });

  it("renders monitor toggle only for selected repos", async () => {
    const selected: RepoRef[] = [{ owner: "myorg", name: "repo-a", fullName: "myorg/repo-a" }];
    // repo-b is not selected
    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={selected}
        onChange={vi.fn()}
        onMonitorToggle={vi.fn()}
      />
    ));

    await waitFor(() => screen.getByText("repo-a"));
    // Toggle for selected repo-a should be present
    screen.getByLabelText("Monitor all activity");
    // Toggle for unselected repo-b should not be present
    expect(screen.queryAllByLabelText(/monitor all activity/i)).toHaveLength(1);
  });

  it("calls onMonitorToggle with repo and monitored=true when repo is not monitored", async () => {
    const onMonitorToggle = vi.fn();
    const selected: RepoRef[] = [{ owner: "myorg", name: "repo-a", fullName: "myorg/repo-a" }];
    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={selected}
        onChange={vi.fn()}
        onMonitorToggle={onMonitorToggle}
        monitoredRepos={[]}
      />
    ));

    await waitFor(() => screen.getByText("repo-a"));
    const btn = screen.getByLabelText("Monitor all activity");
    btn.click();
    expect(onMonitorToggle).toHaveBeenCalledWith(
      { owner: "myorg", name: "repo-a", fullName: "myorg/repo-a" },
      true
    );
  });

  it("calls onMonitorToggle with monitored=false when repo is already monitored", async () => {
    const onMonitorToggle = vi.fn();
    const selected: RepoRef[] = [{ owner: "myorg", name: "repo-a", fullName: "myorg/repo-a" }];
    const monitoredRepos: RepoRef[] = [{ owner: "myorg", name: "repo-a", fullName: "myorg/repo-a" }];
    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={selected}
        onChange={vi.fn()}
        onMonitorToggle={onMonitorToggle}
        monitoredRepos={monitoredRepos}
      />
    ));

    await waitFor(() => screen.getByText("repo-a"));
    const btn = screen.getByLabelText("Stop monitoring all activity");
    btn.click();
    expect(onMonitorToggle).toHaveBeenCalledWith(
      { owner: "myorg", name: "repo-a", fullName: "myorg/repo-a" },
      false
    );
  });

  it("hides monitor toggle for upstream repos even when selected", async () => {
    const selected: RepoRef[] = [{ owner: "myorg", name: "repo-a", fullName: "myorg/repo-a" }];
    const upstreamRepos: RepoRef[] = [{ owner: "myorg", name: "repo-a", fullName: "myorg/repo-a" }];
    render(() => (
      <RepoSelector
        selectedOrgs={["myorg"]}
        selected={selected}
        onChange={vi.fn()}
        onMonitorToggle={vi.fn()}
        upstreamRepos={upstreamRepos}
      />
    ));

    await waitFor(() => screen.getByText("repo-a"));
    // Monitor toggle should not appear for upstream repos
    expect(screen.queryByLabelText(/monitor all activity/i)).toBeNull();
  });
});

// ── Org-grouped accordion (C2) ────────────────────────────────────────────────

describe("RepoSelector — org accordion", () => {
  // 6 org names that trigger accordion mode (threshold is >= 6)
  const sixOrgs = ["alpha-org", "beta-org", "gamma-org", "delta-org", "epsilon-org", "zeta-org"];

  // Minimal OrgEntry list for preloading (skips fetchOrgs network call)
  const sixOrgEntries = sixOrgs.map((login) => ({
    login,
    avatarUrl: "",
    type: "org" as const,
  }));

  // One repo per org
  function makeOrgRepos(org: string): RepoEntry[] {
    return [{ owner: org, name: `${org}-repo`, fullName: `${org}/${org}-repo`, pushedAt: "2026-03-20T10:00:00Z" }];
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.mocked(api.fetchRepos).mockImplementation((_client, org) =>
      Promise.resolve(makeOrgRepos(org))
    );
  });

  it("renders all orgs expanded when fewer than 6 orgs", async () => {
    const fourOrgs = ["alpha-org", "beta-org", "gamma-org", "delta-org"];
    const fourOrgEntries = fourOrgs.map((login) => ({ login, avatarUrl: "", type: "org" as const }));

    render(() => (
      <RepoSelector
        selectedOrgs={fourOrgs}
        orgEntries={fourOrgEntries}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
      screen.getByText("delta-org-repo");
    });

    // No accordion triggers present (no aria-expanded attributes)
    expect(document.querySelectorAll("[aria-expanded]")).toHaveLength(0);
  });

  it("renders all orgs expanded when exactly 5 orgs (boundary below threshold)", async () => {
    const fiveOrgs = ["alpha-org", "beta-org", "gamma-org", "delta-org", "epsilon-org"];
    const fiveOrgEntries = fiveOrgs.map((login) => ({ login, avatarUrl: "", type: "org" as const }));

    render(() => (
      <RepoSelector
        selectedOrgs={fiveOrgs}
        orgEntries={fiveOrgEntries}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
      screen.getByText("epsilon-org-repo");
    });

    // No accordion triggers present — 5 orgs is still below the >= 6 threshold
    expect(document.querySelectorAll("[aria-expanded]")).toHaveLength(0);
  });

  it("renders accordion with first org expanded by default when 6+ orgs", async () => {
    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    // First org is expanded (content visible)
    expect(screen.queryByText("alpha-org-repo")).not.toBeNull();
    // Other orgs' content is not rendered (Kobalte unmounts collapsed panels)
    expect(screen.queryByText("beta-org-repo")).toBeNull();
    // First org trigger has aria-expanded=true
    const alphaBtn = screen.getByRole("button", { name: /alpha-org/ });
    expect(alphaBtn.getAttribute("aria-expanded")).toBe("true");
  });

  it("clicking another org header collapses the first and expands the clicked one", async () => {
    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    const betaBtn = screen.getByRole("button", { name: /beta-org/ });
    fireEvent.click(betaBtn);

    await waitFor(() => {
      expect(betaBtn.getAttribute("aria-expanded")).toBe("true");
      // beta-org content now visible
      screen.getByText("beta-org-repo");
    });

    // alpha-org trigger is now collapsed
    const alphaBtn = screen.getByRole("button", { name: /alpha-org/ });
    expect(alphaBtn.getAttribute("aria-expanded")).toBe("false");
  });

  it("clicking the default-expanded org header is a no-op (null → explicit path)", async () => {
    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    const alphaBtn = screen.getByRole("button", { name: /alpha-org/ });
    fireEvent.click(alphaBtn);

    // alpha-org is still expanded (not collapsible)
    expect(alphaBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByText("alpha-org-repo")).not.toBeNull();
  });

  it("clicking the explicitly-expanded org header a second time is a no-op (re-click path)", async () => {
    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    const betaBtn = screen.getByRole("button", { name: /beta-org/ });
    fireEvent.click(betaBtn);
    expect(betaBtn.getAttribute("aria-expanded")).toBe("true");

    // Re-click beta — still expanded (not collapsible)
    fireEvent.click(betaBtn);
    expect(betaBtn.getAttribute("aria-expanded")).toBe("true");
    screen.getByText("beta-org-repo");
  });

  it("shows repo count badge on org headers in accordion mode", async () => {
    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    // Each org has 1 repo — badge shows "1 repo"
    const badges = screen.getAllByText("1 repo");
    expect(badges.length).toBe(sixOrgs.length);
  });

  it("shows per-org Select All / Deselect All in expanded accordion panel", async () => {
    const onChange = vi.fn();
    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={[]}
        onChange={onChange}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    // The expanded org (alpha-org) has per-org Select All next to the trigger
    const alphaBtn = screen.getByRole("button", { name: /alpha-org/ });
    const headerRow = alphaBtn.closest("[class*='border-b']") ?? alphaBtn.parentElement!.parentElement!;
    const perOrgBtn = Array.from(headerRow.querySelectorAll("button")).find(
      (b) => b.textContent === "Select All" && b !== alphaBtn
    );
    expect(perOrgBtn).not.toBeUndefined();
    fireEvent.click(perOrgBtn!);

    expect(onChange).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ fullName: "alpha-org/alpha-org-repo" })])
    );
    const selectedNames = onChange.mock.calls[0][0].map((r: { fullName: string }) => r.fullName);
    expect(selectedNames).toHaveLength(1);
    expect(selectedNames[0]).toBe("alpha-org/alpha-org-repo");
  });

  it("per-org Select All is disabled when all repos already selected; Deselect All is disabled when none selected", async () => {
    const allSelected: RepoRef[] = sixOrgs.map((org) => ({
      owner: org,
      name: `${org}-repo`,
      fullName: `${org}/${org}-repo`,
    }));

    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={allSelected}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    const alphaBtn = screen.getByRole("button", { name: /alpha-org/ });
    const headerRow = alphaBtn.closest("[class*='border-b']") ?? alphaBtn.parentElement!.parentElement!;
    const actionBtns = Array.from(headerRow.querySelectorAll("button")).filter((b) => b !== alphaBtn);
    const perOrgSelectAll = actionBtns.find((b) => b.textContent === "Select All") as HTMLButtonElement;
    const perOrgDeselectAll = actionBtns.find((b) => b.textContent === "Deselect All") as HTMLButtonElement;

    expect(perOrgSelectAll).not.toBeUndefined();
    expect(perOrgSelectAll.disabled).toBe(true);
    expect(perOrgDeselectAll).not.toBeUndefined();
    expect(perOrgDeselectAll.disabled).toBe(false);
  });

  it("'N selected' badge counts all selected repos in org, not just filtered ones", async () => {
    const user = userEvent.setup();
    const alphaSelected: RepoRef[] = [
      { owner: "alpha-org", name: "alpha-org-repo", fullName: "alpha-org/alpha-org-repo" },
    ];

    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={alphaSelected}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    const alphaBtn = screen.getByRole("button", { name: /alpha-org/ });
    expect(alphaBtn.textContent).toContain("1 selected");

    // Type a filter that does NOT match alpha-org's repo
    const filterInput = screen.getByPlaceholderText(/Filter repos/i);
    await user.type(filterInput, "nonexistent");

    await waitFor(() => {
      expect(alphaBtn.textContent).toContain("0 repos");
    });

    // Badge should still show "1 selected" (unfiltered count)
    expect(alphaBtn.textContent).toContain("1 selected");
  });

  it("per-org Deselect All is disabled when no repos are selected in that org", async () => {
    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    const alphaBtn = screen.getByRole("button", { name: /alpha-org/ });
    const headerRow = alphaBtn.closest("[class*='border-b']") ?? alphaBtn.parentElement!.parentElement!;
    const actionBtns = Array.from(headerRow.querySelectorAll("button")).filter((b) => b !== alphaBtn);
    const perOrgSelectAll = actionBtns.find((b) => b.textContent === "Select All") as HTMLButtonElement;
    const perOrgDeselectAll = actionBtns.find((b) => b.textContent === "Deselect All") as HTMLButtonElement;

    expect(perOrgSelectAll).not.toBeUndefined();
    expect(perOrgSelectAll.disabled).toBe(false);
    expect(perOrgDeselectAll).not.toBeUndefined();
    expect(perOrgDeselectAll.disabled).toBe(true);
  });

  it("per-org Deselect All in accordion panel deselects repos from that org", async () => {
    const preSelected: RepoRef[] = ["alpha-org", "beta-org"].map((org) => ({
      owner: org,
      name: `${org}-repo`,
      fullName: `${org}/${org}-repo`,
    }));
    const onChange = vi.fn();

    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={preSelected}
        onChange={onChange}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    const alphaBtn = screen.getByRole("button", { name: /alpha-org/ });
    const headerRow = alphaBtn.closest("[class*='border-b']") ?? alphaBtn.parentElement!.parentElement!;
    const perOrgDeselectAll = Array.from(headerRow.querySelectorAll("button")).find(
      (b) => b.textContent === "Deselect All"
    ) as HTMLButtonElement;
    expect(perOrgDeselectAll).not.toBeUndefined();
    expect(perOrgDeselectAll.disabled).toBe(false);

    fireEvent.click(perOrgDeselectAll);

    expect(onChange).toHaveBeenCalledOnce();
    const result = onChange.mock.calls[0][0] as RepoRef[];
    expect(result.map((r) => r.fullName)).not.toContain("alpha-org/alpha-org-repo");
    expect(result.map((r) => r.fullName)).toContain("beta-org/beta-org-repo");
  });

  it("global Select All includes repos from collapsed orgs", async () => {
    const onChange = vi.fn();

    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={[]}
        onChange={onChange}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    // Click the global Select All (first button with that text)
    const selectAllBtns = screen.getAllByText("Select All");
    fireEvent.click(selectAllBtns[0]);

    expect(onChange).toHaveBeenCalled();
    const result = onChange.mock.calls[0][0] as RepoRef[];
    // Should include all 6 repos, one per org
    expect(result.length).toBe(6);
    for (const org of sixOrgs) {
      expect(result.map((r) => r.fullName)).toContain(`${org}/${org}-repo`);
    }
  });

  it("global Select All with text filter only includes repos matching the filter (PA-003)", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={[]}
        onChange={onChange}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    // Type a filter that only matches repos in "alpha-org"
    const filterInput = screen.getByPlaceholderText(/Filter repos/i);
    await user.type(filterInput, "alpha-org-repo");

    // Wait for the debounce to fire and the filter to take effect:
    // the badge for "beta-org" should drop to "0 repos" once the filter is active
    await waitFor(() => {
      const betaBtn = screen.getByRole("button", { name: /beta-org/ });
      expect(betaBtn.textContent).toContain("0 repos");
    });

    // Click global Select All — should only include repos visible after filter
    const selectAllBtns = screen.getAllByText("Select All");
    fireEvent.click(selectAllBtns[0]);

    expect(onChange).toHaveBeenCalled();
    const result = onChange.mock.calls[0][0] as RepoRef[];
    // Only alpha-org-repo matches the filter
    expect(result.map((r) => r.fullName)).toContain("alpha-org/alpha-org-repo");
    // Repos from other orgs must NOT be included
    for (const org of sixOrgs.filter((o) => o !== "alpha-org")) {
      expect(result.map((r) => r.fullName)).not.toContain(`${org}/${org}-repo`);
    }
  });

  it("expanded org has aria-expanded=true; collapsed orgs have aria-expanded=false", async () => {
    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    // alpha-org trigger is expanded
    const alphaBtn = screen.getByRole("button", { name: /alpha-org/ });
    expect(alphaBtn.getAttribute("aria-expanded")).toBe("true");

    // All other org triggers are collapsed
    for (const org of sixOrgs.filter((o) => o !== "alpha-org")) {
      const btn = screen.getByRole("button", { name: new RegExp(org) });
      expect(btn.getAttribute("aria-expanded")).toBe("false");
    }
  });

  it("org removal falls back to first remaining org when removed org was expanded", async () => {
    const { createSignal } = await import("solid-js");
    const [selectedOrgs, setSelectedOrgs] = createSignal<string[]>(sixOrgs);
    const [orgEntries, setOrgEntries] = createSignal(sixOrgEntries);

    render(() => (
      <RepoSelector
        selectedOrgs={selectedOrgs()}
        orgEntries={orgEntries()}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    // Expand gamma-org
    const gammaBtn = screen.getByRole("button", { name: /gamma-org/ });
    fireEvent.click(gammaBtn);
    expect(gammaBtn.getAttribute("aria-expanded")).toBe("true");

    // Start with 7 orgs so removing one leaves 6 (still in accordion mode)
    const sevenOrgs = [...sixOrgs, "eta-org"];
    const sevenOrgEntries = sevenOrgs.map((login) => ({ login, avatarUrl: "", type: "org" as const }));
    vi.mocked(api.fetchRepos).mockImplementation((_client, org) =>
      Promise.resolve(makeOrgRepos(org))
    );

    setSelectedOrgs(sevenOrgs);
    setOrgEntries(sevenOrgEntries);

    await waitFor(() => {
      screen.getByText("eta-org-repo");
    });

    const gammaBtnAgain = screen.getByRole("button", { name: /gamma-org/ });
    fireEvent.click(gammaBtnAgain);
    expect(gammaBtnAgain.getAttribute("aria-expanded")).toBe("true");

    // Remove gamma-org (still 6 orgs remain → still accordion)
    const remainingOrgs = sevenOrgs.filter((o) => o !== "gamma-org");
    const remainingEntries = remainingOrgs.map((login) => ({ login, avatarUrl: "", type: "org" as const }));
    setSelectedOrgs(remainingOrgs);
    setOrgEntries(remainingEntries);

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /gamma-org/ })).toBeNull();
    });

    // safeExpandedOrg should fall back to first selectedOrg still present
    const alphaBtn = screen.getByRole("button", { name: /alpha-org/ });
    expect(alphaBtn.getAttribute("aria-expanded")).toBe("true");
  });

  it("transitions back to flat mode when org count drops from 6 to 5", async () => {
    const { createSignal } = await import("solid-js");
    const [selectedOrgs, setSelectedOrgs] = createSignal<string[]>(sixOrgs);
    const [orgEntries, setOrgEntries] = createSignal(sixOrgEntries);

    render(() => (
      <RepoSelector
        selectedOrgs={selectedOrgs()}
        orgEntries={orgEntries()}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    // Verify accordion mode is active (aria-expanded attributes present)
    expect(document.querySelectorAll("[aria-expanded]").length).toBeGreaterThan(0);

    // Remove one org to drop to 5 — below the >= 6 threshold
    const fiveOrgs = sixOrgs.slice(0, 5);
    const fiveOrgEntries = fiveOrgs.map((login) => ({ login, avatarUrl: "", type: "org" as const }));
    setSelectedOrgs(fiveOrgs);
    setOrgEntries(fiveOrgEntries);

    await waitFor(() => {
      // Flat mode: no aria-expanded attributes
      expect(document.querySelectorAll("[aria-expanded]")).toHaveLength(0);
      // All 5 org repos visible
      screen.getByText("alpha-org-repo");
      screen.getByText("epsilon-org-repo");
      expect(screen.queryByText("zeta-org-repo")).toBeNull();
    });

    // Re-add the 6th org — accordion mode should re-activate
    setSelectedOrgs(sixOrgs);
    setOrgEntries(sixOrgEntries);

    await waitFor(() => {
      expect(document.querySelectorAll("[aria-expanded]").length).toBeGreaterThan(0);
    });
  });

  it("shows 'N selected' badge on expanded accordion header when repos are selected", async () => {
    const alphaSelected: RepoRef[] = [
      { owner: "alpha-org", name: "alpha-org-repo", fullName: "alpha-org/alpha-org-repo" },
    ];

    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={alphaSelected}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    const alphaBtn = screen.getByRole("button", { name: /alpha-org/ });
    expect(alphaBtn.textContent).toContain("1 selected");
  });

  it("hides per-org bulk actions and shows loading spinner in accordion header while org loads", async () => {
    let resolveZeta!: (repos: RepoEntry[]) => void;
    const zetaPending = new Promise<RepoEntry[]>((res) => { resolveZeta = res; });

    vi.mocked(api.fetchRepos).mockImplementation((_client, org) => {
      if (org === "zeta-org") return zetaPending;
      return Promise.resolve(makeOrgRepos(org));
    });

    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    // Expand zeta-org to see its header state
    const zetaBtn = screen.getByRole("button", { name: /zeta-org/ });
    fireEvent.click(zetaBtn);

    await waitFor(() => {
      // The spinner should be visible in the trigger button
      expect(zetaBtn.querySelector(".loading-spinner")).not.toBeNull();
    });

    // Per-org bulk actions must NOT appear while loading
    const headerRow = zetaBtn.closest("[class*='border-b']") ?? zetaBtn.parentElement!.parentElement!;
    const actionBtns = Array.from(headerRow.querySelectorAll("button")).filter(
      (b) => b !== zetaBtn && (b.textContent === "Select All" || b.textContent === "Deselect All")
    );
    expect(actionBtns).toHaveLength(0);

    // Resolve zeta — spinner disappears, bulk actions appear
    resolveZeta(makeOrgRepos("zeta-org"));
    await waitFor(() => {
      screen.getByText("zeta-org-repo");
    });
  });

  it("expanding a failed accordion org panel shows Retry button and allows re-fetch", async () => {
    vi.mocked(api.fetchRepos).mockImplementation((_client, org) => {
      if (org === "zeta-org") return Promise.reject(new Error("zeta load failed"));
      return Promise.resolve(makeOrgRepos(org));
    });

    render(() => (
      <RepoSelector
        selectedOrgs={sixOrgs}
        orgEntries={sixOrgEntries}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alpha-org-repo");
    });

    // Expand zeta-org (which failed)
    const zetaBtn = screen.getByRole("button", { name: /zeta-org/ });
    fireEvent.click(zetaBtn);

    // Error message and Retry should be visible
    await waitFor(() => {
      screen.getByText(/zeta load failed/);
      screen.getByText("Retry");
    });

    // Set up the retry to succeed
    vi.mocked(api.fetchRepos).mockImplementation((_client, org) => {
      return Promise.resolve(makeOrgRepos(org));
    });

    fireEvent.click(screen.getByText("Retry"));

    await waitFor(() => {
      screen.getByText("zeta-org-repo");
    });
  });
});

// ── Frozen org order (C5) ─────────────────────────────────────────────────────
// Initial sort order is covered by the existing "shows personal org first" test (line 238).
// S1 and S2 below cover post-sort stability (frozen order unchanged after repo retry and
// checkbox toggle respectively).
// S5 below covers retry stability in accordion mode (aria-expanded preservation after retry).

describe("RepoSelector — frozen org order", () => {
  function makeOrgRepos(org: string): RepoEntry[] {
    return [{ owner: org, name: `${org}-repo`, fullName: `${org}/${org}-repo`, pushedAt: "2026-03-20T10:00:00Z" }];
  }

  // Flat (non-accordion) mode only: org names appear as plain text nodes in headers.
  // In accordion mode, org names are inside button triggers — use getAccordionOrder below.
  function getOrgHeaderOrder(orgNames: string[]): string[] {
    const escaped = orgNames.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const pattern = new RegExp(`^(${escaped.join("|")})$`);
    return screen.getAllByText(pattern).map((el) => el.textContent);
  }

  // Accordion mode: org names are inside button triggers — sort by DOM position.
  function getAccordionOrder(orgNames: string[]): string[] {
    return orgNames
      .map((name) => ({ name, btn: screen.getByRole("button", { name: new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }) }))
      .toSorted((a, b) => {
        const pos = a.btn.compareDocumentPosition(b.btn);
        return pos & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
      })
      .map(({ name }) => name);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  const aliceEntry = { login: "alice", avatarUrl: "", type: "user" as const };
  const acmeEntry = { login: "acme-corp", avatarUrl: "", type: "org" as const };
  const betaEntry = { login: "beta-org", avatarUrl: "", type: "org" as const };
  const deltaEntry = { login: "delta-inc", avatarUrl: "", type: "org" as const };
  const aaaEntry = { login: "aaa-org", avatarUrl: "", type: "org" as const };

  // S1: Org order remains stable after repo retry
  it("org order remains stable after repo retry for a failed org", async () => {
    vi.mocked(api.fetchRepos)
      .mockImplementation((_client, org) => {
        if (org === "beta-org") return Promise.reject(new Error("beta load failed"));
        return Promise.resolve(makeOrgRepos(org));
      });

    render(() => (
      <RepoSelector
        selectedOrgs={["alice", "acme-corp", "beta-org"]}
        orgEntries={[aliceEntry, acmeEntry, betaEntry]}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    // Wait for alice and acme-corp to succeed and beta-org to fail (Retry visible)
    await waitFor(() => {
      screen.getByText("alice-repo");
      screen.getByText("acme-corp-repo");
      screen.getByText("Retry");
    });

    // Verify initial sorted order: alice (user first), acme-corp, beta-org
    const initialOrder = getOrgHeaderOrder(["alice", "acme-corp", "beta-org"]);
    expect(initialOrder).toEqual(["alice", "acme-corp", "beta-org"]);

    // Set up retry to succeed for all
    vi.mocked(api.fetchRepos).mockImplementation((_client, org) =>
      Promise.resolve(makeOrgRepos(org))
    );

    fireEvent.click(screen.getByText("Retry"));

    await waitFor(() => {
      screen.getByText("beta-org-repo");
    });

    // Order must be unchanged after retry
    const orderAfterRetry = getOrgHeaderOrder(["alice", "acme-corp", "beta-org"]);
    expect(orderAfterRetry).toEqual(["alice", "acme-corp", "beta-org"]);
  });

  // S2: Org order remains stable when toggling a repo checkbox
  it("org order remains stable when toggling a repo checkbox", async () => {
    vi.mocked(api.fetchRepos).mockImplementation((_client, org) =>
      Promise.resolve(makeOrgRepos(org))
    );

    render(() => (
      <RepoSelector
        selectedOrgs={["alice", "acme-corp", "beta-org"]}
        orgEntries={[aliceEntry, acmeEntry, betaEntry]}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alice-repo");
      screen.getByText("acme-corp-repo");
      screen.getByText("beta-org-repo");
    });

    // Verify initial order
    const initialOrder = getOrgHeaderOrder(["alice", "acme-corp", "beta-org"]);
    expect(initialOrder).toEqual(["alice", "acme-corp", "beta-org"]);

    // Toggle a checkbox under acme-corp
    const acmeCheckbox = screen.getAllByRole("checkbox").find((cb) => {
      const label = cb.closest("label");
      return label?.textContent?.includes("acme-corp-repo");
    });
    expect(acmeCheckbox).not.toBeUndefined();
    fireEvent.click(acmeCheckbox!);

    // Order must be unchanged after toggle
    const orderAfterToggle = getOrgHeaderOrder(["alice", "acme-corp", "beta-org"]);
    expect(orderAfterToggle).toEqual(["alice", "acme-corp", "beta-org"]);
  });

  // S3: Frozen order invalidated when a new org is added
  it("frozen order is invalidated and re-sorted when a new org is added", async () => {
    const { createSignal } = await import("solid-js");

    vi.mocked(api.fetchRepos).mockImplementation((_client, org) =>
      Promise.resolve(makeOrgRepos(org))
    );

    const [selectedOrgs, setSelectedOrgs] = createSignal<string[]>(["alice", "delta-inc"]);
    const [orgEntries, setOrgEntries] = createSignal([aliceEntry, deltaEntry]);

    render(() => (
      <RepoSelector
        selectedOrgs={selectedOrgs()}
        orgEntries={orgEntries()}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alice-repo");
      screen.getByText("delta-inc-repo");
    });

    // Verify initial frozen order: alice (user first), delta-inc
    const initialOrder = getOrgHeaderOrder(["alice", "delta-inc"]);
    expect(initialOrder).toEqual(["alice", "delta-inc"]);

    // Add acme-corp — this should invalidate the frozen order
    setSelectedOrgs(["alice", "delta-inc", "acme-corp"]);
    setOrgEntries([aliceEntry, deltaEntry, acmeEntry]);

    await waitFor(() => {
      screen.getByText("acme-corp-repo");
    });

    // New order should be re-sorted: alice (user), acme-corp, delta-inc
    const orderAfterAdd = getOrgHeaderOrder(["alice", "acme-corp", "delta-inc"]);
    expect(orderAfterAdd).toEqual(["alice", "acme-corp", "delta-inc"]);
  });

  // S6: New org appears in correct sorted position with 6+ orgs (accordion mode)
  it("new org appears in correct sorted position with 6+ orgs in accordion mode", async () => {
    const { createSignal } = await import("solid-js");

    const startOrgs = ["alice", "acme-corp", "charlie-co", "delta-inc", "echo-labs", "foxtrot-io"];
    const startEntries = startOrgs.map((login) => ({
      login,
      avatarUrl: "",
      type: login === "alice" ? ("user" as const) : ("org" as const),
    }));

    vi.mocked(api.fetchRepos).mockImplementation((_client, org) =>
      Promise.resolve(makeOrgRepos(org))
    );

    const [selectedOrgs, setSelectedOrgs] = createSignal<string[]>(startOrgs);
    const [orgEntries, setOrgEntries] = createSignal(startEntries);

    render(() => (
      <RepoSelector
        selectedOrgs={selectedOrgs()}
        orgEntries={orgEntries()}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    // Wait for accordion mode to render (first org expanded by default)
    await waitFor(() => {
      screen.getByRole("button", { name: /alice/ });
    });

    // Verify initial sorted order via accordion trigger buttons
    const initialOrder = getAccordionOrder(startOrgs);
    expect(initialOrder).toEqual(["alice", "acme-corp", "charlie-co", "delta-inc", "echo-labs", "foxtrot-io"]);

    // Add beta-org (7 total)
    const newOrgs = ["alice", "acme-corp", "beta-org", "charlie-co", "delta-inc", "echo-labs", "foxtrot-io"];
    setSelectedOrgs(newOrgs);
    setOrgEntries([...startEntries, betaEntry]);

    await waitFor(() => {
      screen.getByRole("button", { name: /beta-org/ });
    });

    // Verify new order with beta-org inserted between acme-corp and charlie-co
    expect(getAccordionOrder(newOrgs)).toEqual(["alice", "acme-corp", "beta-org", "charlie-co", "delta-inc", "echo-labs", "foxtrot-io"]);
  });

  // S5: Org order stable with 7 orgs after retry in accordion mode
  it("org order stable with 7 orgs after retry in accordion mode (S5)", async () => {
    const sevenOrgs = ["alice", "acme-corp", "beta-org", "charlie-co", "delta-inc", "echo-labs", "foxtrot-io"];
    const sevenEntries = sevenOrgs.map((login) => ({
      login,
      avatarUrl: "",
      type: login === "alice" ? ("user" as const) : ("org" as const),
    }));

    vi.mocked(api.fetchRepos).mockImplementation((_client, org) => {
      if (org === "echo-labs") return Promise.reject(new Error("echo load failed"));
      return Promise.resolve(makeOrgRepos(org));
    });

    render(() => (
      <RepoSelector
        selectedOrgs={sevenOrgs}
        orgEntries={sevenEntries}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    // Wait for accordion mode to render
    await waitFor(() => {
      screen.getByRole("button", { name: /alice/ });
    });

    // Expand echo-labs to reveal its error state and Retry button
    const echoBtn = screen.getByRole("button", { name: /echo-labs/ });
    fireEvent.click(echoBtn);
    expect(echoBtn.getAttribute("aria-expanded")).toBe("true");

    await waitFor(() => {
      screen.getByText("Retry");
    });

    // Verify initial sorted order via accordion trigger buttons
    const initialOrder = getAccordionOrder(sevenOrgs);
    expect(initialOrder).toEqual(["alice", "acme-corp", "beta-org", "charlie-co", "delta-inc", "echo-labs", "foxtrot-io"]);

    // Set up retry to succeed
    vi.mocked(api.fetchRepos).mockImplementation((_client, org) =>
      Promise.resolve(makeOrgRepos(org))
    );

    fireEvent.click(screen.getByText("Retry"));

    await waitFor(() => {
      screen.getByText("echo-labs-repo");
    });

    // Order must be unchanged after retry
    const orderAfterRetry = getAccordionOrder(sevenOrgs);
    expect(orderAfterRetry).toEqual(["alice", "acme-corp", "beta-org", "charlie-co", "delta-inc", "echo-labs", "foxtrot-io"]);

    // The expanded panel (echo-labs) must remain expanded
    const echoBtnAfter = screen.getByRole("button", { name: /echo-labs/ });
    expect(echoBtnAfter.getAttribute("aria-expanded")).toBe("true");
  });

  // S7: Frozen order invalidated on simultaneous add and remove
  // Uses aaa-org (sorts BEFORE acme-corp alphabetically) to expose the stale-freeze bug:
  // if the freeze is not invalidated, aaa-org would be appended at the end instead
  // of appearing before acme-corp in sorted order.
  it("frozen order is invalidated when orgs are simultaneously added and removed", async () => {
    const { createSignal } = await import("solid-js");

    vi.mocked(api.fetchRepos).mockImplementation((_client, org) =>
      Promise.resolve(makeOrgRepos(org))
    );

    const [selectedOrgs, setSelectedOrgs] = createSignal<string[]>(["alice", "acme-corp", "delta-inc"]);
    const [orgEntries, setOrgEntries] = createSignal([aliceEntry, acmeEntry, deltaEntry]);

    render(() => (
      <RepoSelector
        selectedOrgs={selectedOrgs()}
        orgEntries={orgEntries()}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alice-repo");
      screen.getByText("acme-corp-repo");
      screen.getByText("delta-inc-repo");
    });

    // Verify initial frozen order
    const initialOrder = getOrgHeaderOrder(["alice", "acme-corp", "delta-inc"]);
    expect(initialOrder).toEqual(["alice", "acme-corp", "delta-inc"]);

    // Simultaneously remove delta-inc and add aaa-org (same count, different membership)
    // aaa-org sorts alphabetically BEFORE acme-corp, so correct order is: alice, aaa-org, acme-corp
    // If the stale-freeze bug is present, aaa-org would be appended at end: alice, acme-corp, aaa-org
    setSelectedOrgs(["alice", "acme-corp", "aaa-org"]);
    setOrgEntries([aliceEntry, acmeEntry, aaaEntry]);

    await waitFor(() => {
      screen.getByText("aaa-org-repo");
    });

    // delta-inc should be gone
    expect(screen.queryByText("delta-inc")).toBeNull();

    // New order should be re-sorted: alice (user first), aaa-org, acme-corp (alpha sort)
    const orderAfterSwap = getOrgHeaderOrder(["alice", "aaa-org", "acme-corp"]);
    expect(orderAfterSwap).toEqual(["alice", "aaa-org", "acme-corp"]);
  });

  // QA-012: Pure org-removal invalidates frozen order and re-sorts correctly
  it("removing an org invalidates frozen order and re-sorts correctly", async () => {
    const { createSignal } = await import("solid-js");

    vi.mocked(api.fetchRepos).mockImplementation((_client, org) =>
      Promise.resolve(makeOrgRepos(org))
    );

    const [selectedOrgs, setSelectedOrgs] = createSignal<string[]>(["alice", "acme-corp", "delta-inc"]);
    const [orgEntries, setOrgEntries] = createSignal([aliceEntry, acmeEntry, deltaEntry]);

    render(() => (
      <RepoSelector
        selectedOrgs={selectedOrgs()}
        orgEntries={orgEntries()}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    await waitFor(() => {
      screen.getByText("alice-repo");
      screen.getByText("acme-corp-repo");
      screen.getByText("delta-inc-repo");
    });

    // Verify initial frozen order: alice (user first), acme-corp, delta-inc
    const initialOrder = getOrgHeaderOrder(["alice", "acme-corp", "delta-inc"]);
    expect(initialOrder).toEqual(["alice", "acme-corp", "delta-inc"]);

    // Remove delta-inc (3 orgs → 2 orgs)
    setSelectedOrgs(["alice", "acme-corp"]);
    setOrgEntries([aliceEntry, acmeEntry]);

    await waitFor(() => {
      expect(screen.queryByText("delta-inc")).toBeNull();
    });

    // Verify only 2 orgs remain in correct sorted order
    const orderAfterRemoval = getOrgHeaderOrder(["alice", "acme-corp"]);
    expect(orderAfterRemoval).toEqual(["alice", "acme-corp"]);

    // delta-inc repo content should also be gone from the display
    expect(screen.queryByText("delta-inc-repo")).toBeNull();
  });

  // S8: Adding 2+ orgs simultaneously with staggered loading produces correct final sort
  // Verifies the invalidation→loadedCount guard interaction during trickle-in:
  // after frozenOrder is nulled (key changed), sorting is deferred until all new orgs settle.
  it("adding 2+ orgs simultaneously with staggered loading produces correct final sorted order", async () => {
    const { createSignal } = await import("solid-js");

    let resolveEcho!: (repos: RepoEntry[]) => void;
    let resolveFoxtrot!: (repos: RepoEntry[]) => void;
    const echoPending = new Promise<RepoEntry[]>((res) => { resolveEcho = res; });
    const foxtrotPending = new Promise<RepoEntry[]>((res) => { resolveFoxtrot = res; });

    vi.mocked(api.fetchRepos).mockImplementation((_client, org) => {
      if (org === "echo-labs") return echoPending;
      if (org === "foxtrot-io") return foxtrotPending;
      return Promise.resolve(makeOrgRepos(org));
    });

    const [selectedOrgs, setSelectedOrgs] = createSignal<string[]>(["alice", "acme-corp"]);
    const [orgEntries, setOrgEntries] = createSignal([aliceEntry, acmeEntry]);

    render(() => (
      <RepoSelector
        selectedOrgs={selectedOrgs()}
        orgEntries={orgEntries()}
        selected={[]}
        onChange={vi.fn()}
      />
    ));

    // Wait for initial 2 orgs to load and freeze
    await waitFor(() => {
      screen.getByText("alice-repo");
      screen.getByText("acme-corp-repo");
    });

    const initialOrder = getOrgHeaderOrder(["alice", "acme-corp"]);
    expect(initialOrder).toEqual(["alice", "acme-corp"]);

    // Simultaneously add echo-labs and foxtrot-io (both slow)
    const echoEntry = { login: "echo-labs", avatarUrl: "", type: "org" as const };
    const foxtrotEntry = { login: "foxtrot-io", avatarUrl: "", type: "org" as const };
    setSelectedOrgs(["alice", "acme-corp", "echo-labs", "foxtrot-io"]);
    setOrgEntries([aliceEntry, acmeEntry, echoEntry, foxtrotEntry]);

    // Resolve echo-labs first — foxtrot-io is still loading.
    // loadedCount (3 settled out of 4) < selectedOrgs.length (4),
    // so the loadedCount guard should prevent a premature sort.
    resolveEcho(makeOrgRepos("echo-labs"));
    await waitFor(() => {
      screen.getByText("echo-labs-repo");
    });

    // Now resolve foxtrot-io — all 4 orgs settled, sort should fire and freeze.
    resolveFoxtrot(makeOrgRepos("foxtrot-io"));
    await waitFor(() => {
      screen.getByText("foxtrot-io-repo");
    });

    // Final order: alice (user first), then alphabetical: acme-corp, echo-labs, foxtrot-io
    const finalOrder = getOrgHeaderOrder(["alice", "acme-corp", "echo-labs", "foxtrot-io"]);
    expect(finalOrder).toEqual(["alice", "acme-corp", "echo-labs", "foxtrot-io"]);
  });
});
