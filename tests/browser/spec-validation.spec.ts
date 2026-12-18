import { expect, test } from "@playwright/test";
import type { ValidationProgress } from "../../shared/spec-validation";

test("Validate spec waits for confirmation and hands the reviewed changes to the fix action", async ({ page }) => {
  let reviews = 0;
  page.on("request", request => {
    if (request.url().endsWith("/api/spec-validation") && request.method() === "POST") reviews++;
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Text", exact: true }).click();
  await page.getByPlaceholder("Write…").last().fill("Export saved reports as CSV.");
  const trigger = page.getByRole("button", { name: "Validate spec", exact: true });
  await trigger.click();

  const dialog = page.getByRole("dialog", { name: "Specification validation" });
  const validate = dialog.getByRole("button", { name: "Validate", exact: true });
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  await expect(dialog.getByText(/read-only review/)).toBeVisible();
  await expect(validate).toBeEnabled();
  expect(reviews).toBe(0);
  await cancel.click();
  await expect(dialog).toHaveCount(0);
  expect(reviews).toBe(0);

  await page.emulateMedia({ reducedMotion: "no-preference" });
  const endpoint = "**/api/spec-validation";
  let progress: ValidationProgress | undefined;
  await page.route(endpoint, route => reviews > 0 && route.request().method() === "GET"
    ? route.fulfill({ json: { status: "running", progress } })
    : route.continue());
  await trigger.click();
  await validate.click();
  await expect(dialog.getByRole("status").filter({ hasText: "Reviewing the specification and project files…" })).toBeVisible();
  const robot = dialog.locator(".workshop-robot");
  await expect(robot).toBeVisible();
  const lensArm = robot.locator(".robot-tool-arm");
  await expect(lensArm).toHaveCSS("animation-name", "validation-lens");
  const bar = dialog.getByRole("progressbar", { name: "Specification review progress" });
  await expect(bar).toHaveCount(0);
  progress = { reviewed: 3, total: 8 };
  await expect(dialog.getByText("3 of 8 documents reviewed · 38%", { exact: true })).toBeVisible();
  await expect(bar).toHaveAttribute("value", "38");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(lensArm).toHaveCSS("animation-name", "none");
  progress = { reviewed: 8, total: 8 };
  await expect(dialog.getByText("Preparing the report…", { exact: true })).toBeVisible();
  await expect(bar).toHaveAttribute("value", "99");
  await page.unroute(endpoint);
  await expect(dialog.getByRole("heading", { name: "Features", level: 3 })).toBeVisible();
  await expect(bar).toHaveAttribute("value", "100");
  await expect(robot).toHaveCount(0);
  expect(reviews).toBe(1);
  await expect(dialog.getByRole("list", { name: "Validation results" })).toContainText("1 missing");
  await expect(dialog.getByText("Export saved reports as CSV", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Add an Export CSV action.", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Implement the project launcher.", { exact: true })).toBeVisible();
  await expect(dialog.getByText("No CSV export was found in the project source.")).toHaveCount(0);

  await page.route("**/api/spec-validation/fix", route => route.fulfill({ json: {} }));
  const fix = page.waitForRequest(request => request.url().endsWith("/api/spec-validation/fix") && request.method() === "POST");
  await dialog.getByRole("button", { name: "Fix findings", exact: true }).click();
  expect((await fix).postDataJSON()).toEqual({ checkedAt: expect.any(String) });
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Pipeline", exact: true })).toHaveAttribute("aria-selected", "true");
  await trigger.click();
  await expect(dialog.getByText("Export saved reports as CSV", { exact: true })).toBeVisible();
  await cancel.click();
  await page.route("**/api/spec-validation", async route => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), stale: true } });
  });
  await trigger.click();
  await expect(dialog.getByText(/changed since this review/)).toBeVisible();
  await expect(validate).toBeEnabled();
  expect(reviews).toBe(1);
});
