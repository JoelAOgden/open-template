import type { Document } from "./model.js";

export const DEFAULT_SECTION_NAMES = ["Features", "Design", "Architecture", "Testing"] as const;

// Slugs are stable in existing projects, so protection needs no data migration.
export function isDefaultSection(section: { slug: string }): boolean {
  return DEFAULT_SECTION_NAMES.some(name => name.toLowerCase() === section.slug);
}

export function documentHasContent(document: Document) {
  return document.nodes.some(node => {
    if (node.title?.trim()) return true;
    if (node.type === "image") return true;
    if (node.type === "list") return node.items.some(item => item.trim());
    if (node.type === "table") return node.rows.some(row => row.some(cell => cell.trim()));
    return !!node.text.trim();
  });
}
