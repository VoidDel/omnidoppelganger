import { beforeEach, describe, expect, it } from "vitest";
import {
  type DiffReviewComment,
  formatReviewCommentsQuote,
  loadDiffReviewComments,
  saveDiffReviewComments,
} from "./diffReview";

const sample: DiffReviewComment[] = [
  {
    id: "rc-1",
    path: "src/app.ts",
    stage: "unstaged",
    startLine: 12,
    endLine: 12,
    side: "new",
    hunkHeader: "@@ -10,4 +10,5 @@",
    snippet: "@@ -10,4 +10,5 @@\n+const x = 1;",
    body: "Rename x to retryCount",
    createdAt: 1,
  },
  {
    id: "rc-2",
    path: "src/api.ts",
    stage: "staged",
    startLine: 40,
    endLine: 44,
    side: "new",
    hunkHeader: "@@ -38,6 +38,8 @@",
    snippet: "@@ -38,6 +38,8 @@\n+fetch(url)",
    body: "Handle timeout errors",
    createdAt: 2,
  },
];

beforeEach(() => localStorage.clear());

describe("diffReview store and localized prompt formatting (WS-2)", () => {
  it("persists and isolates comments per session and repo", () => {
    saveDiffReviewComments("sess-a", null, sample);
    expect(loadDiffReviewComments("sess-a", null)).toHaveLength(2);
    expect(loadDiffReviewComments("sess-a", "subrepo")).toHaveLength(0);
    expect(loadDiffReviewComments("sess-b", null)).toHaveLength(0);

    saveDiffReviewComments("sess-a", null, []);
    expect(loadDiffReviewComments("sess-a", null)).toHaveLength(0);
  });

  it("formats structured review quote in English with zero CJK characters", () => {
    const quote = formatReviewCommentsQuote(sample, "en");
    expect(quote).not.toBeNull();
    expect(quote!.content).toContain("src/app.ts");
    expect(quote!.content).toContain("Rename x to retryCount");
    expect(quote!.content).toContain("src/api.ts");
    expect(quote!.content).toContain("40-44");
    expect(quote!.content).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("formats structured review quote in zh-CN", () => {
    const quote = formatReviewCommentsQuote(sample, "zh-CN");
    expect(quote).not.toBeNull();
    expect(quote!.content).toContain("src/app.ts");
    expect(quote!.content).toContain("Rename x to retryCount");
  });
});
