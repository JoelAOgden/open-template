import { expect, test } from "@playwright/test";
import { launcher } from "../../server/launcher";

test("Validate spec saves pending edits, shows gaps by section and opens cited files", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Text", exact: true }).click();
  await page.getByPlaceholder("Write…").last().fill("Export saved reports as CSV.");
  const trigger = page.getByRole("button", { name: "Validate spec", exact: true });
  await trigger.click();

  const dialog = page.getByRole("dialog", { name: "Specification validation" });
  await expect(dialog.getByRole("heading", { name: "Features", level: 3 })).toBeVisible();
  await expect(dialog.getByRole("list", { name: "Validation results" })).toContainText("1 missing");
  await expect(dialog.getByText("Export saved reports as CSV", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Provide a launcher file", { exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Show implemented findings" }).click();
  await expect(dialog.getByText("Provide a launcher file", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Hide implemented findings" }).click();

  const file = launcher().filename;
  await dialog.getByRole("button", { name: file, exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("region", { name: `File ${file}`, exact: true })).toBeVisible();
  await trigger.click();
  await expect(dialog.getByText("Export saved reports as CSV", { exact: true })).toBeVisible();
});
