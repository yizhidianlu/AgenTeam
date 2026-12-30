import type { TFunction } from "i18next";
import { FILE_ICON_GLYPHS, type FileIconTone } from "./fileIconGlyphs";
import { resolveFileIconDescriptor } from "./fileIconRegistry";

export function resolveFileTypeLabel(
  name: string,
  { folder, t }: { folder?: boolean; t?: TFunction<"chat"> } = {},
): { tone: FileIconTone; label: string; badge: string } {
  const { iconId } = resolveFileIconDescriptor({ name, nodeKind: folder ? "directory" : "file" });
  const tone = FILE_ICON_GLYPHS[iconId].tone;
  const type = (label: string, badge = label) => ({ tone, label, badge });
  const base = name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1);
  const dot = base.lastIndexOf(".");
  const ext = base.toLowerCase() === ".env" ? "ENV" : dot > 0 ? base.slice(dot + 1).toUpperCase() : "";

  switch (iconId) {
    case "folder":
    case "folder-open":
      return type(t?.("input.folderTypeLabel") ?? "文件夹", "");
    case "pdf": return type("PDF");
    case "word": return type("Word", "W");
    case "spreadsheet":
      return ext === "CSV" || ext === "TSV" ? type(ext) : type("Excel", "X");
    case "presentation": return type("PPT", "P");
    case "markdown": return type("Markdown", "MD");
    case "typescript":
    case "declaration": return type("TypeScript", "TS");
    case "javascript": return type("JavaScript", "JS");
    case "react": return type("React", "TSX");
    case "python": return type("Python", "PY");
    case "rust": return type("Rust", "RS");
    case "json": return type("JSON", "{ }");
    case "archive":
      return type(base.toLowerCase().endsWith(".tar.gz") ? "TAR.GZ" : ext, "ZIP");
    case "binary": return type(ext, ext.length > 3 ? "BIN" : ext);
  }

  if (!ext) return type(t?.("input.fileTypeLabel") ?? "文件", "FILE");
  if (iconId === "text") return type(ext, "TXT");
  if (iconId === "yaml" || iconId === "config") return type(ext, "CFG");
  return type(ext, ext.slice(0, 4));
}
