import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@solidjs/testing-library";
import UserAvatarBadge from "../../../src/app/components/shared/UserAvatarBadge";
import { hoverTooltip, isTooltipOpen } from "../../helpers/tooltip";

describe("UserAvatarBadge", () => {
  it("renders nothing when users array is empty", () => {
    const { container } = render(() => (
      <UserAvatarBadge users={[]} currentUserLogin="me" />
    ));
    expect(container.querySelector("img")).toBeNull();
  });

  it("renders nothing when all users are the current user", () => {
    const { container } = render(() => (
      <UserAvatarBadge
        users={[{ login: "me", avatarUrl: "https://avatars.githubusercontent.com/u/1" }]}
        currentUserLogin="me"
      />
    ));
    expect(container.querySelector("img")).toBeNull();
  });

  it("is case-insensitive when comparing logins to currentUserLogin", () => {
    const { container } = render(() => (
      <UserAvatarBadge
        users={[{ login: "Me", avatarUrl: "https://avatars.githubusercontent.com/u/1" }]}
        currentUserLogin="me"
      />
    ));
    expect(container.querySelector("img")).toBeNull();
  });

  it("renders avatars for tracked users (not the current user)", () => {
    render(() => (
      <UserAvatarBadge
        users={[
          { login: "tracked1", avatarUrl: "https://avatars.githubusercontent.com/u/1" },
          { login: "tracked2", avatarUrl: "https://avatars.githubusercontent.com/u/2" },
        ]}
        currentUserLogin="me"
      />
    ));
    const imgs = screen.getAllByRole("img");
    expect(imgs).toHaveLength(2);
  });

  it("filters out the current user and renders only tracked users", () => {
    render(() => (
      <UserAvatarBadge
        users={[
          { login: "me", avatarUrl: "https://avatars.githubusercontent.com/u/0" },
          { login: "tracked1", avatarUrl: "https://avatars.githubusercontent.com/u/1" },
        ]}
        currentUserLogin="me"
      />
    ));
    const imgs = screen.getAllByRole("img");
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute("alt")).toBe("tracked1");
  });

  it("shows 'Surfaced by' tooltip on hover", () => {
    vi.useFakeTimers();
    const { container } = render(() => (
      <UserAvatarBadge
        users={[{ login: "octocat", avatarUrl: "https://avatars.githubusercontent.com/u/583231" }]}
        currentUserLogin="me"
      />
    ));
    const trigger = container.querySelector("span.inline-flex");
    expect(trigger).not.toBeNull();
    const liveTrigger = hoverTooltip(trigger!);
    vi.advanceTimersByTime(300);
    expect(document.body.textContent).toContain("Surfaced by octocat");
    expect(isTooltipOpen()).toBe(true);
    fireEvent.pointerLeave(liveTrigger);
    vi.advanceTimersByTime(500);
    expect(isTooltipOpen()).toBe(false);
    vi.useRealTimers();
  });

  it("uses sizedAvatarUrl with s=40 and sets loading=lazy and decoding=async on img", () => {
    const avatarUrl = "https://avatars.githubusercontent.com/u/583231";
    render(() => (
      <UserAvatarBadge
        users={[{ login: "octocat", avatarUrl }]}
        currentUserLogin="me"
      />
    ));
    const img = screen.getByRole("img");
    expect(img.getAttribute("src")).toBe("https://avatars.githubusercontent.com/u/583231?s=40");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");
  });

  it("applies negative margin for stacked avatars when multiple users", () => {
    const { container } = render(() => (
      <UserAvatarBadge
        users={[
          { login: "user1", avatarUrl: "https://avatars.githubusercontent.com/u/1" },
          { login: "user2", avatarUrl: "https://avatars.githubusercontent.com/u/2" },
        ]}
        currentUserLogin="me"
      />
    ));
    // Second avatar wrapper should have a negative margin-left style
    const avatarWrappers = container.querySelectorAll(".avatar");
    expect(avatarWrappers.length).toBe(2);
    // First has no negative margin class; second does
    expect(avatarWrappers[1].classList.contains("-ml-1.5")).toBe(true);
  });
});
